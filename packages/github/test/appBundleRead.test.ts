import https from "node:https";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { BUNDLE_LIMITS, validateBundle } from "@fx/app-manifest";
import { InstallationTokenCache, type AccessTokenRequester } from "../src/installationToken.js";
import { createInstallationHttp } from "../src/installationHttp.js";
import { createRepoTreeSource, type RepoTree, type RepoTreeEntry } from "../src/repoTreeSource.js";
import { readAppBundleAtCommit, type AppBundleReadResult } from "../src/appBundleRead.js";
import { ghError, FETCH_DEFAULT_USER_AGENT, type GhReply, type GhRequest } from "./helpers/strictGithub.js";
import { startStrictGithubServer, type LocalTlsServer } from "./helpers/localTlsServer.js";

/**
 * D#473 FA-10a: an app folder read at an exact commit. The contract half goes through Node's real HTTPS path to a strict GitHub fake (real TLS,
 * hostname checked, the User-Agent Node's fetch sends). It cannot fake GitHub's rate limits or its exact tree cut. The mutation half removes each
 * refusal from a copy of the source and shows the same input is then no longer refused.
 */
const TARGET = { repoId: "11111111-1111-4111-8111-111111111111", owner: "acme", name: "widgets" };
const COMMIT = "1".repeat(40);
const sha = (n: number) => n.toString(16).padStart(40, "0");
let privateKeyPem: string;
beforeAll(() => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  privateKeyPem = privateKey as unknown as string;
});
const ok = (body: unknown): GhReply => ({ status: 200, headers: { "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(body) });
let server: LocalTlsServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function setup(route: (req: GhRequest) => GhReply) {
  const srv = await startStrictGithubServer(route);
  server = srv;
  const minted: Array<Parameters<AccessTokenRequester>[0]> = [];
  const requester: AccessTokenRequester = async (p) => {
    minted.push(p);
    return { token: "ghs_faketoken", expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
  };
  /** `fetch` over real TLS to the fake. Node's fetch adds `user-agent: node`, so this does too. */
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname !== "api.github.com") throw new Error(`unexpected target ${url.origin}`);
    const headers: Record<string, string> = { "user-agent": FETCH_DEFAULT_USER_AGENT };
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    return await new Promise<Response>((resolve, reject) => {
      const req = https.request(
        {
          host: "api.github.com",
          port: srv.port,
          method: init?.method ?? "GET",
          path: `${url.pathname}${url.search}`,
          headers,
          ca: srv.ca,
          servername: "api.github.com",
          lookup: ((_h: string, o: { all?: boolean }, cb: (...a: unknown[]) => void) => (o?.all ? cb(null, [{ address: "127.0.0.1", family: 4 }]) : cb(null, "127.0.0.1", 4))) as never,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 0 })));
        },
      );
      req.on("error", reject);
      req.end();
    });
  }) as typeof fetch;
  const open = createInstallationHttp({
    resolveInstallation: async () => ({ installationId: 9, appKind: "team" }),
    appCredentials: () => ({ appId: "app-1", privateKeyPem, webhookSecret: "unused" }),
    requester,
    cache: new InstallationTokenCache(),
    fetchImpl,
  });
  const http = await open("repo_map", TARGET);
  return { http, source: createRepoTreeSource(http, TARGET), srv, minted };
}

const MANIFEST = { manifest_version: 1, name: "Demo", version: "1.0.0", entry: "index.html", scopes: ["engine:timeline:read"] };
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0x80]);
const f = (path: string, id: number, size: number, mode = "100644"): RepoTreeEntry => ({ path, type: "blob", sha: sha(id), size, mode });
const t = (path: string): RepoTreeEntry => ({ path, type: "tree", sha: sha(900), mode: "040000" });
const BLOBS: Record<string, Uint8Array> = {
  [sha(1)]: new TextEncoder().encode(JSON.stringify(MANIFEST)),
  [sha(2)]: new TextEncoder().encode("<html></html>"),
  [sha(3)]: PNG,
};
const goodEntries = (): RepoTreeEntry[] => [t("apps"), t("apps/demo"), f("apps/demo/manifest.json", 1, BLOBS[sha(1)]!.length), f("apps/demo/index.html", 2, 13), f("apps/demo/img/logo.png", 3, PNG.length), f("README.md", 2, 13)];

/** An in-memory source that honours the same size cap as the real one, for the mutation half. */
const BIG = new Uint8Array(BUNDLE_LIMITS.fileBytes);
const memory = (entries: RepoTreeEntry[], truncated = false, dropped = 0) => ({
  treeChecked: async (): Promise<RepoTree & { dropped: number }> => ({ truncated, entries, dropped }),
  blobBytes: async (s: string, max: number) => {
    const b = s === sha(7) ? BIG : (BLOBS[s] ?? new Uint8Array(1));
    return b.length > max ? null : b;
  },
});

describe("readAppBundleAtCommit over real TLS (FA-10.5)", () => {
  const routes = (entries: RepoTreeEntry[], truncated = false) => (req: GhRequest): GhReply => {
    if (req.path === `/repos/acme/widgets/git/trees/${COMMIT}`) return ok({ sha: COMMIT, truncated, tree: entries });
    const m = /\/git\/blobs\/([0-9a-f]{40})$/.exec(req.path);
    const b = m ? BLOBS[m[1]!] : undefined;
    if (b) return ok({ encoding: "base64", size: b.length, content: Buffer.from(b).toString("base64").replace(/(.{60})/g, "$1\n") });
    return ghError(404, "Not Found");
  };

  it("reads the folder at the commit, keeps png bytes exact, sends the real User-Agent over TLS, and feeds validateBundle", async () => {
    const { source, srv, minted } = await setup(routes(goodEntries()));
    const r = await readAppBundleAtCommit(source, COMMIT, "apps/demo");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.files.map((x) => x.path)).toEqual(["img/logo.png", "index.html"]);
    expect(Array.from(r.files[0]!.bytes)).toEqual(Array.from(PNG));
    expect(validateBundle(r.manifest, r.files).ok).toBe(true);
    expect(minted[0]).toMatchObject({ repositories: ["widgets"], permissions: { metadata: "read", contents: "read" } });
    const calls = srv.seen.filter((s) => !s.path.startsWith("/app/"));
    // One tree and the three bundle files; nothing outside the folder (README) and nothing by path.
    expect(calls.map((c) => c.path)).toEqual([`/repos/acme/widgets/git/trees/${COMMIT}`, `/repos/acme/widgets/git/blobs/${sha(1)}`, `/repos/acme/widgets/git/blobs/${sha(3)}`, `/repos/acme/widgets/git/blobs/${sha(2)}`]);
    for (const c of calls) {
      expect(c.headers["user-agent"]).toBe(FETCH_DEFAULT_USER_AGENT);
      expect(c.servername).toBe("api.github.com");
    }
  });

  it("refuses a symlink, a submodule and a truncated tree from what GitHub sends", async () => {
    const link = await setup(routes([...goodEntries(), f("apps/demo/evil", 4, 3, "120000")]));
    expect(await readAppBundleAtCommit(link.source, COMMIT, "apps/demo")).toMatchObject({ ok: false, code: "symlink_entry" });
    await server?.close();
    const sub = await setup(routes([...goodEntries(), { path: "apps/demo/vendor", type: "commit", sha: sha(5), mode: "160000" }]));
    expect(await readAppBundleAtCommit(sub.source, COMMIT, "apps/demo")).toMatchObject({ ok: false, code: "submodule_entry" });
    await server?.close();
    const cut = await setup(routes(goodEntries(), true));
    expect(await readAppBundleAtCommit(cut.source, COMMIT, "apps/demo")).toMatchObject({ ok: false, code: "tree_truncated" });
  });
});

describe("repoTreeSource.blobBytes and treeChecked", () => {
  it("checks the encoded length against the declared size, answers a copy, and counts the entries it could not parse", async () => {
    const b64 = Buffer.from(PNG).toString("base64");
    const reply = (content: string) => ok({ encoding: "base64", size: PNG.length, content });
    const { source } = await setup((req) => {
      if (req.path.endsWith(`/git/trees/${COMMIT}`)) return ok({ truncated: false, tree: [{ path: "a", type: "blob", sha: sha(1) }, { path: "x", type: "weird", sha: sha(1) }, 5] });
      if (req.path.endsWith(sha(3))) return reply(b64);
      if (req.path.endsWith(sha(4))) return reply(b64 + b64 + b64); // far more encoded text than the declared size
      return ghError(404, "x");
    });
    const got = (await source.blobBytes(sha(3), 100))!;
    expect(Array.from(got)).toEqual(Array.from(PNG));
    expect(got.buffer.byteLength).toBe(PNG.length); // its own buffer, not a window on Node's shared pool
    expect(await source.blobBytes(sha(4), 100)).toBeNull();
    expect(await source.treeChecked(COMMIT)).toMatchObject({ dropped: 2, entries: [{ path: "a" }] });
    expect((await source.tree(COMMIT))!.entries).toHaveLength(1);
  });
});

describe("repoTreeSource: mode and raw bytes", () => {
  it("keeps a six-digit octal mode, drops anything else, and reads raw bytes only when the size matches", async () => {
    const entries = [
      { path: "a", type: "blob", sha: sha(1), mode: "120000" },
      { path: "b", type: "blob", sha: sha(1), mode: "zz" },
    ];
    const { source } = await setup((req) => {
      if (req.path.endsWith(`/git/trees/${COMMIT}`)) return ok({ truncated: false, tree: entries });
      if (req.path.endsWith(sha(3))) return ok({ encoding: "base64", size: PNG.length, content: Buffer.from(PNG).toString("base64") });
      if (req.path.endsWith(sha(2))) return ok({ encoding: "base64", size: 99, content: Buffer.from(PNG).toString("base64") });
      return ghError(404, "x");
    });
    expect((await source.tree(COMMIT))!.entries).toEqual([
      { path: "a", type: "blob", sha: sha(1), mode: "120000" },
      { path: "b", type: "blob", sha: sha(1) },
    ]);
    expect(Array.from((await source.blobBytes(sha(3), 100))!)).toEqual(Array.from(PNG));
    expect(await source.blobBytes(sha(3), PNG.length - 1)).toBeNull();
    expect(await source.blobBytes(sha(2), 1000)).toBeNull(); // claimed 99 bytes, sent 8
  });
});

describe("readAppBundleAtCommit refusals and their mutations", () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => f(`apps/demo/f${i}.txt`, 2, 13));
  const cases: { name: string; code: string; path: string; entries: RepoTreeEntry[]; truncated?: boolean; dropped?: number; remove: string; replace?: string }[] = [
    { name: "path escape", code: "path_escape", path: "apps/../secrets", entries: goodEntries(), remove: 'if (!appPathIsSafe(appPath)) return fail("path_escape", "the app path is not a plain relative folder path");' },
    { name: "truncated tree", code: "tree_truncated", path: "apps/demo", entries: goodEntries(), truncated: true, remove: 'if (tree.truncated) return fail("tree_truncated", "the repository listing was cut by GitHub");' },
    { name: "symlink", code: "symlink_entry", path: "apps/demo", entries: [...goodEntries(), f("apps/demo/l", 4, 3, "120000")], remove: 'if (e.mode === "120000") return fail("symlink_entry", "the app folder holds or sits under a symlink");' },
    { name: "symlink above the folder", code: "symlink_entry", path: "apps/demo", entries: [f("apps", 4, 3, "120000"), ...goodEntries().slice(1)], remove: "if (!inside && !ancestors.has(e.path)) continue;", replace: "if (!inside) continue;" },
    { name: "submodule", code: "submodule_entry", path: "apps/demo", entries: [...goodEntries(), { path: "apps/demo/v", type: "commit", sha: sha(5), mode: "160000" }], remove: 'if (e.type === "commit" || e.mode === "160000") return fail("submodule_entry", "the app folder holds or sits under a submodule");' },
    { name: "too many files", code: "bundle_too_many_files", path: "apps/demo", entries: [...goodEntries(), ...many(BUNDLE_LIMITS.files)], remove: 'if (others.length > BUNDLE_LIMITS.files) return fail("bundle_too_many_files", `more than ${BUNDLE_LIMITS.files} files`);' },
    { name: "file too large", code: "bundle_file_too_large", path: "apps/demo", entries: [...goodEntries(), f("apps/demo/big.bin", 2, BUNDLE_LIMITS.fileBytes + 1)], remove: 'for (const f of found) if (f.size !== undefined && f.size > BUNDLE_LIMITS.fileBytes) return fail("bundle_file_too_large", `a file is over ${BUNDLE_LIMITS.fileBytes} bytes`);' },
    { name: "an entry GitHub sent that cannot be read", code: "tree_entry_invalid", path: "apps/demo", entries: goodEntries(), dropped: 1, remove: 'if (tree.dropped > 0) return fail("tree_entry_invalid", "GitHub sent an entry that could not be read");' },
    { name: "front end files over the total (200 x 2 MB, by the tree's sizes)", code: "bundle_frontend_too_large", path: "apps/demo", entries: [...goodEntries(), ...Array.from({ length: 198 }, (_, i) => f(`apps/demo/big${i}.bin`, 2, BUNDLE_LIMITS.fileBytes))], remove: "  for (const f of others) {\n    const over = add(f.rel, f.size ?? 0);\n    if (over) return over;\n  }\n" },
    { name: "backend files over the total (by the tree's sizes)", code: "bundle_backend_too_large", path: "apps/demo", entries: [...goodEntries(), ...Array.from({ length: 11 }, (_, i) => f(`apps/demo/server-dist/b${i}.js`, 2, BUNDLE_LIMITS.fileBytes))], remove: "  for (const f of others) {\n    const over = add(f.rel, f.size ?? 0);\n    if (over) return over;\n  }\n" },
    { name: "a tree that under-reports its sizes (running total of bytes read)", code: "bundle_frontend_too_large", path: "apps/demo", entries: [...goodEntries(), ...Array.from({ length: 3 }, (_, i) => f(`apps/demo/lie${i}.bin`, 7, 1))], remove: "    const over = add(f.rel, bytes.byteLength);\n    if (over) return over;\n" },
  ];
  const odd = ["/apps/demo", "apps/../x", "..", "apps//demo", "apps/./demo", "apps\\demo", "apps/%2e%2e/x", "apps/de\u0301mo", "apps/demo\0", "", "C:/x"];
  const here = dirname(fileURLToPath(import.meta.url));
  const dir = join(here, ".mutants");
  const original = readFileSync(join(here, "../src/appBundleRead.ts"), "utf8");
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  for (const [i, c] of cases.entries()) {
    it(`refuses ${c.name} with ${c.code}`, async () => {
      expect(await readAppBundleAtCommit(memory(c.entries, c.truncated, c.dropped), COMMIT, c.path)).toMatchObject({ ok: false, code: c.code });
    });
    it(`mutation: without the ${c.name} control the same input is no longer refused with ${c.code}`, async () => {
      expect(original).toContain(c.remove);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `mutant${i}.ts`);
      writeFileSync(file, original.replace(c.remove, c.replace ?? "/* control removed */").replace("./repoTreeSource.js", "../../src/repoTreeSource.js"));
      const mutant = (await import(/* @vite-ignore */ file)) as { readAppBundleAtCommit: typeof readAppBundleAtCommit };
      const r: AppBundleReadResult = await mutant.readAppBundleAtCommit(memory(c.entries, c.truncated, c.dropped), COMMIT, c.path);
      expect(r.ok === false && r.code === c.code).toBe(false);
    });
  }

  it.each(odd)("refuses the odd app path %j as path_escape, before any read", async (p) => {
    let reads = 0;
    const src = {
      treeChecked: async () => (reads++, { truncated: false, entries: goodEntries(), dropped: 0 }),
      blobBytes: async () => (reads++, null),
    };
    expect(await readAppBundleAtCommit(src, COMMIT, p)).toMatchObject({ ok: false, code: "path_escape" });
    expect(reads).toBe(0);
  });

  it("refuses an unknown mode, a missing manifest and a manifest that is not JSON", async () => {
    expect(await readAppBundleAtCommit(memory([...goodEntries(), f("apps/demo/x", 2, 1, "100664")]), COMMIT, "apps/demo")).toMatchObject({ code: "entry_mode_invalid" });
    expect(await readAppBundleAtCommit(memory(goodEntries().filter((e) => !e.path.endsWith("manifest.json"))), COMMIT, "apps/demo")).toMatchObject({ code: "manifest_missing" });
    expect(await readAppBundleAtCommit(memory(goodEntries().map((e) => (e.path.endsWith("manifest.json") ? { ...e, sha: sha(2) } : e))), COMMIT, "apps/demo")).toMatchObject({ code: "manifest_not_json" });
  });
});
