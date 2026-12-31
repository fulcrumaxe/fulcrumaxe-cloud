import { generateKeyPairSync } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { InstallationTokenCache, type AccessTokenRequester } from "../src/installationToken.js";
import { createInstallationHttp, type InstallationHttpRequest } from "../src/installationHttp.js";
import { strictGithubFetch } from "./helpers/strictGithub.js";

/** The client that opens the issue a person asks for (migration 1276): the real allowlist and token minter behind the strict GitHub fetch. */
const TARGET = { repoId: "11111111-1111-4111-8111-111111111111", owner: "acme", name: "widgets" };
const REPO = "/repos/acme/widgets";
let pem: string;
beforeAll(() => {
  pem = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
});

function setup() {
  const minted: Array<Parameters<AccessTokenRequester>[0]> = [];
  const calls: string[] = [];
  const open = createInstallationHttp({
    resolveInstallation: async () => ({ installationId: 9, appKind: "team" }),
    appCredentials: () => ({ appId: "app-1", privateKeyPem: pem, webhookSecret: "unused" }),
    requester: async (p) => {
      minted.push(p);
      return { token: "ghs_item_issue_open_1", expiresAt: new Date(Date.now() + 3600_000).toISOString(), permissions: p.permissions as Record<string, string>, ...(p.repositories ? { repositories: p.repositories } : {}) };
    },
    cache: new InstallationTokenCache(),
    fetchImpl: strictGithubFetch((async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
      if (url.pathname === "/installation/token") return new Response(null, { status: 204 });
      return new Response(JSON.stringify(init?.method === "POST" ? { number: 3 } : { private: true }), { status: init?.method === "POST" ? 201 : 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch),
  });
  return { open, minted, calls };
}

describe("item_issue_open installation kind", () => {
  it("reads the repository, lists one author's issues and opens one issue, with an issues-write token for that repository that is revoked on close", async () => {
    const t = setup();
    const http = await t.open("item_issue_open", TARGET);
    expect(t.minted).toMatchObject([{ repositories: ["widgets"], permissions: { metadata: "read", issues: "write" } }]);
    expect(await http.request({ method: "GET", path: REPO })).toEqual({ status: 200, body: { private: true } });
    await http.request({ method: "GET", path: `${REPO}/issues`, query: { state: "all", creator: "fx-team[bot]", since: "2027-01-01T00:00:00.000Z", per_page: 100 } });
    expect(await http.request({ method: "POST", path: `${REPO}/issues`, body: { title: "t", body: "b" } })).toEqual({ status: 201, body: { number: 3 } });
    await http.close?.();
    expect(t.calls.at(-1)).toBe("DELETE /installation/token");
    expect(t.calls).toHaveLength(4);
  });

  it("refuses everything else: labels or other fields on the issue, an edit, a comment, another read", async () => {
    const t = setup();
    const http = await t.open("item_issue_open", TARGET);
    const refused = [
      { method: "POST" as const, path: `${REPO}/issues`, body: { title: "t", body: "b", labels: ["x"] } },
      { method: "POST" as const, path: `${REPO}/issues`, body: { title: "t" } },
      { method: "PATCH" as const, path: `${REPO}/issues/3`, body: { state: "closed" } },
      { method: "POST" as const, path: `${REPO}/issues/3/comments`, body: { body: "b" } },
      { method: "GET" as const, path: `${REPO}/issues` },
      { method: "GET" as const, path: `${REPO}/issues`, query: { state: "all" } },
      { method: "GET" as const, path: `${REPO}/pulls` },
      { method: "GET" as const, path: "/repos/acme/other" },
      { method: "GET" as const, path: REPO, query: { x: "1" } },
    ];
    for (const req of refused) await expect(http.request(req as InstallationHttpRequest), JSON.stringify(req)).rejects.toThrow();
    expect(t.calls).toEqual([]);
  });
});
