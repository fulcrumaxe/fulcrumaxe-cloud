import { generateKeyPairSync } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  ENGINE_CODE_PR_PERMISSIONS,
  ENGINE_CODE_PUSH_PERMISSIONS,
  ENGINE_SESSION_PERMISSIONS,
  InstallationTokenCache,
  MINT_PURPOSES,
  TWO_REPO_CHECK_READ_PERMISSIONS,
  assertEngineCodePrToken,
  assertEngineCodePushToken,
  assertTwoRepoCheckReadToken,
  getInstallationToken,
  liveInstallationTokens,
  type AccessTokenRequester,
  type MintPurpose,
} from "../src/installationToken.js";
import { createSetupPushPort } from "../src/setupPush.js";
import { createTwoRepoReadPort } from "../src/twoRepoRead.js";

/**
 * D#845 TR-3 (and FU-559 item 1): the three new mint purposes. `engine_code_pr` is the public repository's PR token (no contents, so no push and no merge), `engine_code_push` the host-only push token (no pull requests), and
 * `two_repo_check_read` the check's `administration: read`. Each is one repository, exactly its fixed set whatever the caller asks, minted fresh, refused and revoked when GitHub says anything wider, narrower or about another repository.
 *
 * The permission facts below are from GitHub's REST documentation, not from a live call (the staging live test, TR-11, makes the real ones):
 *   - "Create an issue comment" (issues/comments#create-an-issue-comment) and "Add labels to an issue" (issues/labels#add-labels-to-an-issue) list "Pull requests: write" for a pull request (or "Issues: write") as the fine-grained
 *     permission, so `pull_requests: write` covers the engine's gate labels and comments on a PR of the public repository.
 *   - "Merge a pull request" (pulls/pulls#merge-a-pull-request) needs "Contents: write", and GraphQL `enablePullRequestAutoMerge` needs a token that can merge ("Contents: write" and "Pull requests: write" together). A token with
 *     `pull_requests: write` and no `contents` can therefore do neither, and the host's push token has no `pull_requests`.
 *   - "Get GitHub Actions permissions for a repository", "Get default workflow permissions", "List self-hosted runners for a repository", "Get a repository ruleset" and "Get branch protection" list "Administration: read".
 */
let pem: string;
beforeAll(() => {
  pem = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
});
const creds = () => () => ({ appId: "1", privateKeyPem: pem, webhookSecret: "w" });
const later = () => new Date(Date.now() + 3600_000).toISOString();
const PR_SET = { metadata: "read", pull_requests: "write", checks: "read", statuses: "read" };
const PUSH_SET = { metadata: "read", contents: "write" };
const READ_SET = { metadata: "read", administration: "read" };
const SETS: Record<string, Record<string, string>> = { engine_code_pr: PR_SET, engine_code_push: PUSH_SET, two_repo_check_read: READ_SET };
const answer = (token: string, permissions: Record<string, string>, repositories: string[] = ["site"]): AccessTokenRequester => vi.fn(async () => ({ token, expiresAt: later(), permissions, repositories }));
const mint = (purpose: MintPurpose, requester: AccessTokenRequester, over: Record<string, unknown> = {}, revoke?: (token: string) => Promise<void>) =>
  getInstallationToken({ installationId: 1, appKind: "team", purpose, role: purpose, scope: { repositories: ["site"], permissions: {} }, appCredentials: creds(), requester, cache: new InstallationTokenCache(), ...(revoke === undefined ? {} : { revoke }), ...over } as never);

describe("the permissions of every purpose that can reach a public code repository", () => {
  it("are exactly the fixed sets, frozen, and none holds workflows, actions, issues or discussions; administration only in the check's own read", () => {
    expect(ENGINE_CODE_PR_PERMISSIONS).toEqual(PR_SET);
    expect(ENGINE_CODE_PUSH_PERMISSIONS).toEqual(PUSH_SET);
    expect(TWO_REPO_CHECK_READ_PERMISSIONS).toEqual(READ_SET);
    for (const p of [ENGINE_CODE_PR_PERMISSIONS, ENGINE_CODE_PUSH_PERMISSIONS, TWO_REPO_CHECK_READ_PERMISSIONS]) expect(Object.isFrozen(p)).toBe(true);
    for (const p of [ENGINE_CODE_PR_PERMISSIONS, ENGINE_CODE_PUSH_PERMISSIONS, TWO_REPO_CHECK_READ_PERMISSIONS]) for (const banned of ["workflows", "actions", "issues", "discussions", "secrets", "environments"]) expect(Object.keys(p)).not.toContain(banned);
    // the guest's public token cannot push or merge (no contents); the host's push token cannot touch pull requests; neither reads administration
    expect(ENGINE_CODE_PR_PERMISSIONS).not.toHaveProperty("contents");
    expect(ENGINE_CODE_PUSH_PERMISSIONS).not.toHaveProperty("pull_requests");
    expect(ENGINE_CODE_PR_PERMISSIONS).not.toHaveProperty("administration");
    expect(ENGINE_CODE_PUSH_PERMISSIONS).not.toHaveProperty("administration");
    // and the private session token's five are not the public ones
    expect(ENGINE_SESSION_PERMISSIONS).not.toEqual(ENGINE_CODE_PR_PERMISSIONS);
  });

  it("the purposes are listed, once each (the enumeration of every purpose and its answer is in installationToken.test.ts)", () => {
    for (const p of ["engine_code_pr", "engine_code_push", "two_repo_check_read"]) expect(MINT_PURPOSES).toContain(p);
    expect(new Set(MINT_PURPOSES).size).toBe(MINT_PURPOSES.length);
  });

  it.each(Object.keys(SETS))("%s asks for exactly its set of the one repository whatever the caller's scope says, and is minted fresh each time", async (purpose) => {
    const requester = answer("ghs_x", SETS[purpose]!);
    const greedy = { repositories: ["site"] as [string], permissions: { contents: "write", administration: "write", workflows: "write", issues: "write", actions: "write" } as never };
    const cache = new InstallationTokenCache();
    for (let i = 0; i < 3; i++) await mint(purpose as MintPurpose, requester, { scope: greedy, cache });
    expect(requester).toHaveBeenCalledTimes(3);
    for (const [call] of (requester as unknown as { mock: { calls: Array<[{ permissions: unknown; repositories: unknown }]> } }).mock.calls) expect(call).toMatchObject({ permissions: SETS[purpose], repositories: ["site"] });
  });

  it.each(Object.keys(SETS))("%s refuses an installation-wide scope and a read-only App before any mint", async (purpose) => {
    const requester = answer("ghs_x", SETS[purpose]!);
    await expect(mint(purpose as MintPurpose, requester, { scope: { installationWide: true, permissions: { metadata: "read" } } })).rejects.toThrow("purpose_not_allowed");
    await expect(mint(purpose as MintPurpose, requester, { appKind: "team_readonly" })).rejects.toThrow();
    expect(requester).not.toHaveBeenCalled();
  });
});

describe("the token asserts are strict", () => {
  const cases: Array<[string, (m: { permissions?: Record<string, string>; repositories?: string[] }, repo: string) => void, Record<string, string>]> = [
    ["engine_code_pr", assertEngineCodePrToken, PR_SET],
    ["engine_code_push", assertEngineCodePushToken, PUSH_SET],
    ["two_repo_check_read", assertTwoRepoCheckReadToken, READ_SET],
  ];
  it.each(cases)("%s takes exactly its set (metadata stated or not) on exactly the one repository, in any letter case", (_name, assert, set) => {
    expect(() => assert({ permissions: set, repositories: ["site"] }, "site")).not.toThrow();
    expect(() => assert({ permissions: set, repositories: ["Site"] }, "site")).not.toThrow();
    const bare = { ...set };
    delete bare["metadata"];
    expect(() => assert({ permissions: bare, repositories: ["site"] }, "site")).not.toThrow();
  });

  it.each(cases)("%s refuses every wider, narrower or different answer, a second repository, another repository, and an answer that says nothing", (_name, assert, set) => {
    const refusals: Array<[Record<string, string> | undefined, string[] | undefined]> = [
      [{ ...set, workflows: "write" }, ["site"]],
      [{ ...set, administration: "write" }, ["site"]],
      [{ ...set, issues: "write" }, ["site"]],
      [{ ...set, discussions: "write" }, ["site"]],
      [{ ...set, actions: "write" }, ["site"]],
      [{ ...set, contents: "read" }, ["site"]],
      [{ ...set, metadata: "write" }, ["site"]],
      // names that only the prototype chain of the asked-for set has are not asked for
      [{ ...set, constructor: "read" }, ["site"]],
      [{ ...set, toString: "write" }, ["site"]],
      [{ ...set, hasOwnProperty: "read" }, ["site"]],
      [set, ["site", "other"]],
      [set, ["other"]],
      [set, []],
      [set, undefined],
      [undefined, ["site"]],
      [{}, ["site"]],
    ];
    for (const level of Object.keys(set).filter((k) => k !== "metadata")) {
      refusals.push([{ ...set, [level]: set[level] === "write" ? "read" : "write" }, ["site"]]);
      const missing = { ...set };
      delete missing[level];
      refusals.push([missing, ["site"]]);
    }
    for (const [permissions, repositories] of refusals) expect(() => assert({ permissions, repositories } as never, "site"), JSON.stringify([permissions, repositories])).toThrow("token_scope_mismatch");
  });

  it.each(cases)("%s: a mint whose answer is refused is revoked at once and the refusal is the caller's", async (name, _assert, set) => {
    const revoke = vi.fn(async () => undefined);
    await expect(mint(name as MintPurpose, answer(`ghs_${name}_wide`, { ...set, workflows: "write" }), {}, revoke)).rejects.toThrow("token_scope_mismatch");
    expect(revoke).toHaveBeenCalledWith(`ghs_${name}_wide`);
    const revoke2 = vi.fn(async () => undefined);
    await expect(mint(name as MintPurpose, answer(`ghs_${name}_other`, set, ["other"]), {}, revoke2)).rejects.toThrow("token_scope_mismatch");
    expect(revoke2).toHaveBeenCalledWith(`ghs_${name}_other`);
    await expect(mint(name as MintPurpose, (async () => ({ token: "t", expiresAt: later() })) as AccessTokenRequester)).rejects.toThrow("token_scope_mismatch");
  });
});

describe("the redaction list", () => {
  it.each(Object.keys(SETS))("a live %s token joins the process's list of live installation tokens (what the memory intake scans for) and is still never cached", async (purpose) => {
    const token = `ghs_redaction_${purpose}_sentinel`;
    const cache = new InstallationTokenCache();
    expect(await mint(purpose as MintPurpose, answer(token, SETS[purpose]!), { cache })).toBe(token);
    expect(liveInstallationTokens()).toContain(token);
    expect(cache.get(1, "team", purpose, { repositories: ["site"], permissions: SETS[purpose] as never }, Date.now(), `${purpose}:`)).toBeUndefined();
  });
});

describe("the ports", () => {
  const deps = (requester: AccessTokenRequester, fetchImpl?: typeof fetch) => ({ resolveInstallation: async (id: string) => (id === "pub" ? { installationId: 7, appKind: "team" } : null), appCredentials: creds(), requester, cache: new InstallationTokenCache(), ...(fetchImpl === undefined ? {} : { fetchImpl }) });

  it.each(Object.keys(SETS))("the %s port asks for its own permissions, a response with another purpose's set is refused, and an unknown repository is app_not_installed", async (purpose) => {
    const requester = answer("ghs_port", SETS[purpose]!);
    const p = createSetupPushPort(deps(requester), purpose as "engine_code_pr");
    expect((await p.mint({ id: "pub", owner: "acme", name: "site" })).token).toBe("ghs_port");
    expect((requester as unknown as { mock: { calls: Array<[{ permissions: unknown }]> } }).mock.calls[0]![0].permissions).toEqual(SETS[purpose]);
    await expect(createSetupPushPort(deps(answer("ghs_port", ENGINE_SESSION_PERMISSIONS)), purpose as "engine_code_pr").mint({ id: "pub", owner: "acme", name: "site" })).rejects.toThrow("token_scope_mismatch");
    await expect(p.mint({ id: "other", owner: "acme", name: "site" })).rejects.toMatchObject({ code: "app_not_installed" });
  });

  describe("the two-repo reads (FU-559 item 1)", () => {
    const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
    const rig = (respond: (url: string, init: RequestInit) => Response | Promise<Response>) => {
      const seen: Array<{ url: string; method: string; authorization: string }> = [];
      const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        seen.push({ url: u, method: init?.method ?? "GET", authorization: String((init?.headers as Record<string, string>)?.authorization ?? "") });
        return respond(u, init ?? {});
      }) as unknown as typeof fetch;
      const requester: AccessTokenRequester = vi.fn(async ({ repositories }) => ({ token: `ghs_read_${repositories![0]}`, expiresAt: later(), permissions: READ_SET, repositories: [repositories![0]!] }));
      const port = createTwoRepoReadPort({ ...deps(requester, fetchImpl), resolveInstallation: async () => ({ installationId: 7, appKind: "team" }) }, [{ id: "pub", owner: "acme", name: "site" }, { id: "priv", owner: "acme", name: "site-private" }]);
      return { seen, port, requester };
    };

    it("reads with a read token of the named repository, one token per repository, and revokes every one of them on close", async () => {
      const t = rig(() => reply(200, { ok: 1 }));
      expect(await t.port.get({ owner: "acme", name: "site" }, "")).toEqual({ status: 200, body: { ok: 1 } });
      await t.port.get({ owner: "ACME", name: "Site" }, "/actions/runners");
      await t.port.get({ owner: "acme", name: "site-private" }, "/actions/permissions");
      expect(t.requester).toHaveBeenCalledTimes(2);
      expect(t.seen.map((s) => [s.method, s.url, s.authorization])).toEqual([
        ["GET", "https://api.github.com/repos/acme/site", "Bearer ghs_read_site"],
        ["GET", "https://api.github.com/repos/acme/site/actions/runners", "Bearer ghs_read_site"],
        ["GET", "https://api.github.com/repos/acme/site-private/actions/permissions", "Bearer ghs_read_site-private"],
      ]);
      await t.port.close();
      expect(t.seen.slice(3).map((s) => [s.method, s.url]).sort()).toEqual([["DELETE", "https://api.github.com/installation/token"], ["DELETE", "https://api.github.com/installation/token"]]);
      expect(t.seen.slice(3).map((s) => s.authorization).sort()).toEqual(["Bearer ghs_read_site", "Bearer ghs_read_site-private"]);
    });

    it("refuses a repository it was not opened for, and a path outside the closed shape, without a mint or a call", async () => {
      const t = rig(() => reply(200, {}));
      for (const [repo, path] of [[{ owner: "acme", name: "elsewhere" }, ""], [{ owner: "other", name: "site" }, ""], [{ owner: "acme", name: "site" }, "/../../user"], [{ owner: "acme", name: "site" }, "/%2E%2e/user"], [{ owner: "acme", name: "site" }, "/."], [{ owner: "acme", name: "site" }, "//x"], [{ owner: "acme", name: "site" }, "?a=b#x"], [{ owner: "acme", name: "site" }, "/a b"], [{ owner: "acme", name: "site" }, "/x?token=a b"], [{ owner: "acme", name: "site" }, "x"]] as const) {
        await expect(t.port.get(repo, path), JSON.stringify([repo, path])).rejects.toThrow();
      }
      expect(t.requester).not.toHaveBeenCalled();
      expect(t.seen).toEqual([]);
    });

    it("stops reading a body that has no content-length once it is over 1 MB, and does not buffer the rest", async () => {
      let pulled = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1;
          if (pulled > 200) controller.close();
          else controller.enqueue(new Uint8Array(256 * 1024).fill(120));
        },
      });
      const t = rig(() => new Response(stream, { status: 200 }));
      await expect(t.port.get({ owner: "acme", name: "site" }, "/big")).rejects.toThrow("too large");
      // 5 chunks make 1.25 MB: the cap trips there (plus the stream's own look-ahead), nowhere near the 200 offered
      expect(pulled).toBeLessThan(10);
      // a streamed body under the cap, in several chunks, is read whole
      const enc = new TextEncoder();
      const part = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(enc.encode('{"a":')); c.enqueue(enc.encode('"é"}')); c.close(); } });
      const ok = rig(() => new Response(part, { status: 200 }));
      expect(await ok.port.get({ owner: "acme", name: "site" }, "")).toEqual({ status: 200, body: { a: "é" } });
    });

    it("answers the status of GitHub (a 404 is an answer), a body that is not JSON as null, and throws on a redirect, an oversized body and a mint that fails", async () => {
      const t = rig((url) => (url.endsWith("/missing") ? reply(404, { message: "Not Found" }) : url.endsWith("/text") ? reply(200, "<html>") : url.endsWith("/big") ? reply(200, "x".repeat(1_048_577)) : reply(200, {})));
      expect(await t.port.get({ owner: "acme", name: "site" }, "/missing")).toEqual({ status: 404, body: { message: "Not Found" } });
      expect(await t.port.get({ owner: "acme", name: "site" }, "/text")).toEqual({ status: 200, body: null });
      await expect(t.port.get({ owner: "acme", name: "site" }, "/big")).rejects.toThrow();
      const redirected = createTwoRepoReadPort({ ...deps(answer("ghs_r", READ_SET), (async () => { throw new TypeError("redirect"); }) as unknown as typeof fetch), resolveInstallation: async () => ({ installationId: 7, appKind: "team" }) }, [{ id: "pub", owner: "acme", name: "site" }]);
      await expect(redirected.get({ owner: "acme", name: "site" }, "")).rejects.toThrow();
      const widened = createTwoRepoReadPort({ ...deps(answer("ghs_r", { ...READ_SET, administration: "write" })), resolveInstallation: async () => ({ installationId: 7, appKind: "team" }) }, [{ id: "pub", owner: "acme", name: "site" }]);
      await expect(widened.get({ owner: "acme", name: "site" }, "")).rejects.toThrow("token_scope_mismatch");
    });
  });
});
