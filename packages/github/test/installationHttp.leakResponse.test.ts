import { generateKeyPairSync } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { InstallationTokenCache, type AccessTokenRequester } from "../src/installationToken.js";
import { createInstallationHttp, InstallationHttpError, type InstallationHttpTarget } from "../src/installationHttp.js";
import { DISABLE_AUTO_MERGE_DOCUMENT, LEAK_DISMISS_MESSAGE } from "../src/leakDetector.js";

/**
 * D#845 TR-10: the `leak_response` installation HTTP kind: dismiss ONE review, or disable auto-merge on ONE pull request, once, with a host-minted token.
 * Not faked faithfully: GitHub's own answers to the two calls (the fake answers 200); what is tested is what this client refuses to send.
 */
let appKeyPem: string;
beforeAll(() => {
  appKeyPem = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey as unknown as string;
});

const BASE = { repoId: "11111111-1111-4111-8111-111111111111", owner: "acme", name: "site", prNumber: 7 };
const NODE = "PR_kwDOAbCdEf4";
const DISMISS: InstallationHttpTarget = { ...BASE, leak: { kind: "dismiss_review", reviewId: 55 } };
const DISABLE: InstallationHttpTarget = { ...BASE, leak: { kind: "disable_auto_merge", nodeId: NODE } };

function setup() {
  const sent: Array<{ method: string; url: string; headers: Record<string, string>; body: unknown }> = [];
  const minted: Array<Parameters<AccessTokenRequester>[0]> = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    sent.push({ method: init?.method ?? "GET", url: String(input), headers: init?.headers as Record<string, string>, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
  const requester: AccessTokenRequester = async (p) => {
    minted.push(p);
    return { token: "ghs_leak1", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), permissions: { metadata: "read", ...p.permissions } as Record<string, string>, repositories: p.repositories ?? [] };
  };
  const open = createInstallationHttp({ resolveInstallation: async () => ({ installationId: 42, appKind: "team" }), appCredentials: () => ({ appId: "12345", privateKeyPem: appKeyPem, webhookSecret: "unused" }), requester, cache: new InstallationTokenCache(), fetchImpl });
  return { open, sent, minted };
}
const dismissals = "/repos/acme/site/pulls/7/reviews/55/dismissals";
const dismissBody = { message: LEAK_DISMISS_MESSAGE };
const disableBody = { query: DISABLE_AUTO_MERGE_DOCUMENT, variables: { id: NODE } };

describe("leak_response installation HTTP kind", () => {
  it("mints pull_requests write for the one repository and sends the one dismissal, with a User-Agent, once", async () => {
    const t = setup();
    const http = await t.open("leak_response", DISMISS);
    expect(t.minted[0]).toMatchObject({ repositories: ["site"], permissions: { metadata: "read", checks: "read", pull_requests: "write" } });
    expect((await http.request({ method: "PUT", path: dismissals, body: dismissBody })).status).toBe(200);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toMatchObject({ method: "PUT", url: `https://api.github.com${dismissals}`, body: dismissBody });
    expect(t.sent[0]!.headers["user-agent"]).toBeTruthy();
    await expect(http.request({ method: "PUT", path: dismissals, body: dismissBody })).rejects.toMatchObject({ reason: "already_used" });
    expect(t.sent).toHaveLength(1);
  });

  it("refuses everything but its one dismissal: another review, another pull request, another body, a query, a read, a merge, a delete", async () => {
    const t = setup();
    const http = await t.open("leak_response", DISMISS);
    const bad = [
      { method: "PUT", path: "/repos/acme/site/pulls/7/reviews/56/dismissals", body: dismissBody },
      { method: "PUT", path: "/repos/acme/site/pulls/8/reviews/55/dismissals", body: dismissBody },
      { method: "PUT", path: dismissals, body: { message: "other" } },
      { method: "PUT", path: dismissals, body: { message: LEAK_DISMISS_MESSAGE, event: "DISMISS" } },
      { method: "PUT", path: dismissals, body: dismissBody, query: { a: "b" } },
      { method: "GET", path: "/repos/acme/site/pulls/7" },
      { method: "GET", path: "/repos/acme/site" },
      { method: "PUT", path: "/repos/acme/site/pulls/7/merge", body: {} },
      { method: "DELETE", path: "/repos/acme/site/pulls/7/reviews/55" },
      { method: "POST", path: "/graphql", body: disableBody },
      { method: "PATCH", path: "/repos/acme/site/pulls/7", body: { state: "closed" } },
      { method: "POST", path: "/repos/acme/site/issues/7/comments", body: { body: "x" } },
    ] as const;
    for (const req of bad) await expect(http.request(req as never)).rejects.toBeInstanceOf(InstallationHttpError);
    expect(t.sent).toEqual([]);
  });

  it("sends the one pinned disable-auto-merge mutation for the pinned node id, once, and nothing else", async () => {
    const t = setup();
    const http = await t.open("leak_response", DISABLE);
    for (const body of [{ query: DISABLE_AUTO_MERGE_DOCUMENT, variables: { id: "PR_other00" } }, { query: DISABLE_AUTO_MERGE_DOCUMENT.replace("disable", "enable"), variables: { id: NODE } }, { query: DISABLE_AUTO_MERGE_DOCUMENT, variables: { id: NODE, extra: 1 } }, { ...disableBody, operationName: "x" }]) {
      await expect(http.request({ method: "POST", path: "/graphql", body })).rejects.toMatchObject({ reason: "path_refused" });
    }
    await expect(http.request({ method: "PUT", path: dismissals, body: dismissBody })).rejects.toMatchObject({ reason: "path_refused" });
    expect(t.sent).toEqual([]);
    expect((await http.request({ method: "POST", path: "/graphql", body: disableBody })).status).toBe(200);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toMatchObject({ method: "POST", url: "https://api.github.com/graphql", body: disableBody });
    await expect(http.request({ method: "POST", path: "/graphql", body: disableBody })).rejects.toMatchObject({ reason: "already_used" });
  });

  it("needs its action and a pull request number, and no other kind may carry either", async () => {
    const t = setup();
    await expect(t.open("leak_response", BASE)).rejects.toMatchObject({ reason: "invalid_coordinates" });
    await expect(t.open("leak_response", { repoId: BASE.repoId, owner: "acme", name: "site", leak: DISMISS.leak })).rejects.toMatchObject({ reason: "invalid_coordinates" });
    await expect(t.open("leak_response", { ...BASE, leak: { kind: "dismiss_review", reviewId: 0 } })).rejects.toMatchObject({ reason: "invalid_coordinates" });
    await expect(t.open("leak_response", { ...BASE, leak: { kind: "disable_auto_merge", nodeId: "no spaces allowed" } })).rejects.toMatchObject({ reason: "invalid_coordinates" });
    await expect(t.open("read", { ...BASE, leak: DISMISS.leak })).rejects.toMatchObject({ reason: "invalid_coordinates" });
    expect(t.minted).toEqual([]);
  });
});
