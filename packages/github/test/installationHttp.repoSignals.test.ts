import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { InstallationTokenCache, type AccessTokenRequester } from "../src/installationToken.js";
import { createInstallationHttp, InstallationHttpError, repoSignalsAllowed } from "../src/installationHttp.js";
import { ghError, type GhReply, type GhRequest } from "./helpers/strictGithub.js";
import { httpsRoundTrip, startStrictGithubServer, type LocalTlsServer } from "./helpers/localTlsServer.js";

/**
 * D#291 PI-6b: the `repo_signals` installation HTTP kind. Its token holds `contents: read`, so the exact path list is the security boundary, and only the read-only App may open it.
 * Served over Node's real TLS connect path against the strict GitHub server (User-Agent required, bearer credentials, JSON error bodies).
 *
 * Not faked faithfully: that GitHub narrows a token to the permissions named at mint time (the `greedy` requester plays a GitHub that ignored them).
 */
const TARGET = { repoId: "11111111-1111-4111-8111-111111111111", owner: "acme", name: "widgets" };
const BASE = "/repos/acme/widgets";

let appKeyPem: string;
beforeAll(() => {
  appKeyPem = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey as unknown as string;
});
const json = (status: number, body: unknown): GhReply => ({ status, headers: { "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(body) });
let server: LocalTlsServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function setup(appKind = "team_readonly", logs: Array<{ path: string; message: string | null }> = []) {
  server = await startStrictGithubServer((req: GhRequest) => {
    if (req.method === "DELETE" && req.path === "/installation/token") return { status: 204, headers: {}, body: "" };
    if (req.method === "GET" && req.path.endsWith("/contents/go.mod")) return json(404, { message: "Not Found: repo text LEAKMARK" });
    if (req.method === "GET" && req.path.startsWith(BASE)) return json(200, { ok: true });
    return ghError(404, "Not Found");
  });
  const s = server;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const r = await httpsRoundTrip(
      {
        host: "api.github.com", port: s.port, path: url.pathname + url.search, method: init?.method ?? "GET", headers: init?.headers as Record<string, string>, ca: s.ca, servername: "api.github.com",
        lookup: ((_h: string, o: { all?: boolean }, cb: (...a: unknown[]) => void) => (o?.all ? cb(null, [{ address: "127.0.0.1", family: 4 }]) : cb(null, "127.0.0.1", 4))) as never,
      },
      init?.body as string | undefined,
    );
    return new Response(r.status === 204 ? null : r.body, { status: r.status, headers: r.headers });
  }) as typeof fetch;
  const kinds: string[] = [];
  const minted: Array<Parameters<AccessTokenRequester>[0]> = [];
  const requester: AccessTokenRequester = async (p) => {
    minted.push(p);
    return { token: "ghs_signals1", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), permissions: ({ metadata: "read", ...p.permissions }) as Record<string, string>, repositories: p.repositories ?? [] };
  };
  const open = createInstallationHttp({
    resolveInstallation: async () => ({ installationId: 42, appKind }),
    appCredentials: (k: unknown) => (kinds.push(String(k)), { appId: "12345", privateKeyPem: appKeyPem, webhookSecret: "unused" }),
    requester,
    cache: new InstallationTokenCache(),
    fetchImpl,
    log: (e) => logs.push({ path: e.path, message: e.message }),
  });
  return { open, minted, kinds, seen: () => s.seen.map((r) => `${r.method} ${r.path}${r.query ? `?${r.query}` : ""}`), server: s };
}

describe("repo_signals installation HTTP kind", () => {
  it("opens only for the read-only App, mints for the one repository on the read-only App, and sends every allowed read GET with no query", async () => {
    const t = await setup();
    const http = await t.open("repo_signals", TARGET);
    expect(t.minted).toHaveLength(1);
    expect(t.minted[0]).toMatchObject({ repositories: ["widgets"] });
    expect(t.kinds).toEqual(["team_readonly"]);
    expect(Object.keys(t.minted[0]!.permissions).sort()).toEqual(["contents", "issues", "metadata"]);
    const reads = ["languages", "contents", "contents/package.json", "contents/pyproject.toml", "contents/go.mod", "contents/Cargo.toml", "contents/README.md", "contents/readme.rst", "contents/README"];
    for (const r of reads) expect((await http.request({ method: "GET", path: `${BASE}/${r}` })).status).toBe(r === "contents/go.mod" ? 404 : 200);
    expect(t.server.seen.every((r) => r.headers["user-agent"] === "fulcrumaxe-cloud" && r.headers.authorization === "Bearer ghs_signals1" && !r.query)).toBe(true);
    expect(t.seen()).toEqual(reads.map((r) => `GET ${BASE}/${r}`));
  });

  it.each(["team", "sitekit", "", "TEAM_READONLY"])("refuses an installation of kind %j before a token is minted or a request is sent", async (kind) => {
    const t = await setup(kind);
    await expect(t.open("repo_signals", TARGET)).rejects.toThrow("installation_not_readonly");
    expect(t.minted).toEqual([]);
    expect(t.seen()).toEqual([]);
  });

  it.each<[string, string, string, Record<string, string | number> | undefined, unknown?]>([
    ["the repository itself", "GET", BASE, undefined],
    ["another file", "GET", `${BASE}/contents/.env`, undefined],
    ["a manifest in a directory", "GET", `${BASE}/contents/sub/package.json`, undefined],
    ["a README with a suffix", "GET", `${BASE}/contents/README.md.bak`, undefined],
    ["the contents listing with a trailing slash", "GET", `${BASE}/contents/`, undefined],
    ["the contents listing with a ref", "GET", `${BASE}/contents`, { ref: "secret-branch" }],
    ["languages with a query", "GET", `${BASE}/languages`, { x: 1 }],
    ["a long README-like name", "GET", `${BASE}/contents/README${".".repeat(64)}`, undefined],
    ["encoded traversal", "GET", `${BASE}/contents/%2e%2e/package.json`, undefined],
    ["POST of a file", "POST", `${BASE}/contents/package.json`, undefined, {}],
    ["DELETE of a file", "DELETE", `${BASE}/contents/package.json`, undefined],
    ["a GET with a body", "GET", `${BASE}/languages`, undefined, {}],
    ["GraphQL", "POST", "/graphql", undefined, { query: "{ viewer { login } }" }],
  ])("refuses %s before a request is sent", async (_name, method, path, query, body) => {
    const t = await setup();
    for (const allowGraphql of [false, true]) {
      const http = await t.open("repo_signals", { ...TARGET, allowGraphql });
      await expect(http.request({ method: method as "GET", path, ...(query ? { query } : {}), ...(body !== undefined ? { body } : {}) })).rejects.toBeInstanceOf(InstallationHttpError);
    }
    expect(t.seen()).toEqual([]);
  });

  it("repoSignalsAllowed answers GET alone, on its own, whatever the later method checks do", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD", "get"]) expect(repoSignalsAllowed(method, `${BASE}/languages`, undefined, undefined, `${BASE}/`), method).toBe(false);
    expect(repoSignalsAllowed("GET", `${BASE}/languages`, undefined, undefined, `${BASE}/`)).toBe(true);
  });

  it("repoSignalsAllowed allows every path the signal reader sends, including a lower-case readme", () => {
    for (const r of ["languages", "contents", "contents/package.json", "contents/pyproject.toml", "contents/go.mod", "contents/Cargo.toml", "contents/README.md", "contents/readme"]) expect(repoSignalsAllowed("GET", `${BASE}/${r}`, undefined, undefined, `${BASE}/`), r).toBe(true);
  });

  it("repoSignalsAllowed is linear on a 64 KiB path", () => {
    const t0 = performance.now();
    for (const tail of ["a".repeat(65_536), `README${"a".repeat(65_530)}`, `README.${"m".repeat(65_530)}`]) expect(repoSignalsAllowed("GET", `${BASE}/contents/${tail}`, undefined, undefined, `${BASE}/`)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(50);
  });

  it("the log line never carries GitHub's message, even for an error status, and the repository is masked", async () => {
    const logs: Array<{ path: string; message: string | null }> = [];
    const t = await setup("team_readonly", logs);
    const http = await t.open("repo_signals", TARGET);
    expect((await http.request({ method: "GET", path: `${BASE}/contents/go.mod` })).status).toBe(404);
    expect(logs).toEqual([{ path: "/repos/:o/:r/contents/go.mod", message: null }]);
  });
});
