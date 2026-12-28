import { generateKeyPairSync } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { createInstallationHttp, InstallationTokenCache, pinnedRequiredChecksBody, REQUIRED_CHECKS_READ_DOCUMENT, type AccessTokenRequester, type InstallationHttpRequest } from "@fx/github";
import { ENGINE_UPDATE_DOCUMENTS } from "../../../../packages/runner-cloud/src/localOnlyGithub.js";
import { LocalOnlyGithubError, RunPullRequestError } from "@fx/runner-cloud";
import { strictGithubFetch } from "../../../../packages/github/test/helpers/strictGithub.js";
import { createAppRunPullRequestPort } from "./runnerPullRequest";

/** D#6 R2b-3e: the app's wiring of the `done` pull request port: the runner_pr installation client, behind the allowlist. */
const REPO = { id: "22222222-2222-4222-8222-222222222222", owner: "acme", name: "widgets" };

function setup(answer: (req: InstallationHttpRequest) => { status: number; body: unknown }) {
  const opened: unknown[] = [];
  const sent: InstallationHttpRequest[] = [];
  const port = createAppRunPullRequestPort({
    open: async (kind, target) => {
      opened.push([kind, target]);
      return { request: async (req) => (sent.push(req), answer(req)) };
    },
  });
  return { port, opened, sent };
}

describe("createAppRunPullRequestPort", () => {
  it("opens the runner_pr client for the repo by id, and sends the call without caller headers", async () => {
    const t = setup(() => ({ status: 200, body: { full_name: "acme/widgets", default_branch: "main" } }));
    expect(await t.port.defaultBranch(REPO)).toBe("main");
    expect(t.opened).toEqual([["runner_pr", { repoId: REPO.id, owner: "acme", name: "widgets" }]]);
    expect(t.sent).toEqual([{ method: "GET", path: "/repos/acme/widgets", query: undefined, body: undefined }]);
  });

  it("sends a draft pull request, and a graphql document, through the same client", async () => {
    const t = setup((req) => (req.path === "/graphql" ? { status: 200, body: { errors: [{ type: "FORBIDDEN" }] } } : { status: 200, body: [] }));
    await t.port.changedFiles({ repo: REPO, number: 4 }).catch(() => undefined);
    expect(t.sent.map((r) => [r.method, r.path])).toEqual([["POST", "/graphql"]]);
    expect((t.sent[0]!.body as { variables: unknown }).variables).toEqual({ owner: "acme", name: "widgets", number: 4 });
  });

  it("D#845 ON-27f: the public repository's issues are listed and read through the read-only `issue_read` kind, and the one copy is opened through the `twin_issue` kind (never the labels or pull request kinds)", async () => {
    const t = setup((req) => (req.method === "POST" ? { status: 201, body: { number: 5 } } : { status: 200, body: [] }));
    await t.port.listOpenIssues({ repo: REPO, limit: 20 });
    await t.port.createBroughtIssue({ repo: REPO, title: "T", body: "B" });
    const T = { repoId: REPO.id, owner: "acme", name: "widgets" };
    expect(t.opened).toEqual([["issue_read", T], ["twin_issue", T]]);
    expect(t.sent.map((r) => [r.method, r.path])).toEqual([["GET", "/repos/acme/widgets/issues"], ["POST", "/repos/acme/widgets/issues"]]);
  });

  it("opens the setup_ready kind for the install's mark-ready (D#845 ON-24a), and the runner_pr kind for the run's", async () => {
    const ready = { status: 200, body: { data: { markPullRequestReadyForReview: { pullRequest: { number: 4, isDraft: false } } } } };
    const t = setup(() => ready);
    const pullRequest = { number: 4, nodeId: "PR_kwDOAbCd123", draft: true, headSha: "a".repeat(40), reused: false };
    await t.port.markReady({ repo: REPO, pullRequest, setup: true });
    await t.port.markReady({ repo: REPO, pullRequest });
    expect(t.opened).toEqual([["setup_ready", { repoId: REPO.id, owner: "acme", name: "widgets" }], ["runner_pr", { repoId: REPO.id, owner: "acme", name: "widgets" }]]);
    // the setup_ready client may send only the one MarkReady document: any other call on it is refused by the port's fence before the client is asked
    expect(t.sent.map((r) => [r.method, r.path])).toEqual([["POST", "/graphql"], ["POST", "/graphql"]]);
  });

  it("the engine update's required-checks read goes through its own read-only client, which takes exactly that document; any failure is `false`", async () => {
    expect(ENGINE_UPDATE_DOCUMENTS.EngineUpdateRequiredChecks).toBe(REQUIRED_CHECKS_READ_DOCUMENT);
    const head = "a".repeat(40);
    const data = { repository: { pullRequest: { headRefOid: head, commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { contexts: { nodes: [{ name: "ci", isRequired: true }] } } } }] } } } };
    const t = setup(() => ({ status: 200, body: { data } }));
    expect(await t.port.engineUpdateOwnRequiredCheck({ repo: REPO, number: 4, head })).toBe(true);
    expect(t.opened).toEqual([["engine_checks_read", { repoId: REPO.id, owner: "acme", name: "widgets" }]]);
    expect(pinnedRequiredChecksBody(t.sent[0]!.body, { owner: "acme", name: "widgets" })).toEqual(t.sent[0]!.body);
    // Another head, a partly answered read and a client that cannot be opened all answer "none".
    expect(await t.port.engineUpdateOwnRequiredCheck({ repo: REPO, number: 4, head: "b".repeat(40) })).toBe(false);
    const partly = setup(() => ({ status: 200, body: { data, errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }] } }));
    expect(await partly.port.engineUpdateOwnRequiredCheck({ repo: REPO, number: 4, head })).toBe(false);
    const closed = createAppRunPullRequestPort({ open: async () => Promise.reject(new Error("mint refused")) });
    expect(await closed.engineUpdateOwnRequiredCheck({ repo: REPO, number: 4, head })).toBe(false);
  });

  it("the head's checks are read on that same read-only client, in full or not at all", async () => {
    const head = "a".repeat(40);
    const answer = (rollup: unknown, errors?: unknown[]) => ({ status: 200, body: { data: { repository: { pullRequest: { headRefOid: head, createdAt: "2026-12-09T10:00:00Z", commits: { nodes: [{ commit: { oid: head, committedDate: "2026-12-10T10:00:00Z", statusCheckRollup: rollup } }] } } } }, ...(errors ? { errors } : {}) } });
    const run = (name: string, status: string, conclusion: string | null) => ({ name, status, conclusion });
    const list = (nodes: unknown[], hasNextPage = false) => ({ contexts: { pageInfo: { hasNextPage }, nodes } });
    const read = async (res: { status: number; body: unknown }, at = head) => {
      const t = setup(() => res);
      const out = await t.port.headChecks({ repo: REPO, number: 4, head: at });
      expect(t.opened.map((o) => (o as unknown[])[0])).toEqual(["engine_checks_read"]);
      return out;
    };
    const nodes = [
      run("ok", "COMPLETED", "SUCCESS"), run("skipped", "COMPLETED", "SKIPPED"), run("neutral", "COMPLETED", "NEUTRAL"),
      ...["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"].map((c) => run(c, "COMPLETED", c)),
      ...["QUEUED", "IN_PROGRESS", "WAITING", "PENDING", "REQUESTED"].map((s) => run(s, s, null)),
      { context: "s-ok", state: "SUCCESS" }, { context: "s-error", state: "ERROR" }, { context: "s-failure", state: "FAILURE" }, { context: "s-pending", state: "PENDING" }, { context: "s-expected", state: "EXPECTED" },
    ];
    expect(await read(answer(list(nodes)))).toEqual({
      read: true, youngSince: "2026-12-10T10:00:00.000Z", total: nodes.length,
      red: ["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE", "s-error", "s-failure"],
      running: ["QUEUED", "IN_PROGRESS", "WAITING", "PENDING", "REQUESTED", "s-pending", "s-expected"],
    });
    expect(await read(answer(null))).toMatchObject({ read: true, total: 0 });
    // Refused, another head, more than a page, no list and an unknown entry are never "no checks".
    for (const [what, res, at] of [
      ["refused", answer(null, [{ type: "FORBIDDEN" }]), head], ["another head", answer(list([])), "b".repeat(40)],
      // What GitHub answers a token without `contents`: no commit at all.
      ["no commit", { status: 200, body: { data: { repository: { pullRequest: { headRefOid: head, createdAt: "2026-12-09T10:00:00Z", commits: { nodes: [null] } } } }, errors: [{ type: "FORBIDDEN", path: ["repository", "pullRequest", "commits", "nodes", 0] }] } }, head],
      ["no key", answer(undefined), head], ["no page info", answer({ contexts: { nodes: [] } }), head], ["unknown entry", answer(list([{ title: "x" }])), head], ["500", { status: 500, body: {} }, head],
    ] as const) expect(await read(res, at), what).toEqual({ read: false });
    expect(await read(answer(list(nodes.slice(0, 1), true)))).toEqual({ read: false, tooMany: true });
    // A pull request opened after its commit was made is as young as the pull request.
    const late = answer(null);
    late.body.data.repository.pullRequest.createdAt = "2026-12-11T10:00:00Z";
    expect(await read(late)).toMatchObject({ youngSince: "2026-12-11T10:00:00.000Z" });
    const closed = createAppRunPullRequestPort({ open: async () => Promise.reject(new Error("mint refused")) });
    expect(await closed.headChecks({ repo: REPO, number: 4, head })).toEqual({ read: false });
  });

  it("a call outside the allowlist never reaches the client (the fence is applied by the port, not by this file)", async () => {
    const t = setup(() => ({ status: 200, body: {} }));
    // Closing is allowed, but pull request number -1 is not a number the allowlist accepts: the wrapper throws before the client is asked.
    await expect(t.port.close({ repo: REPO, number: -1 })).rejects.toBeInstanceOf(LocalOnlyGithubError);
    expect(t.sent).toEqual([]);
  });

  it("an installation that cannot be opened is unavailable, with a fixed reason that holds none of the cause", async () => {
    const port = createAppRunPullRequestPort({
      open: async () => {
        throw new Error("installationHttp: no_installation for acme/widgets");
      },
    });
    const error = (await port.defaultBranch(REPO).catch((e: unknown) => e)) as RunPullRequestError;
    expect(error).toBeInstanceOf(RunPullRequestError);
    expect(error.reason).toBe("unavailable");
    expect(error.message).not.toContain("acme");
  });
});

/**
 * D#845 ON-8f2b: the install step's labels are created through the `setup_labels` kind. The first test sees which kind the wiring opens; the second drives the port over the REAL installation client
 * (its exact path list and token minter) behind the strict GitHub fetch, so a label call the live client would refuse (the `runner_pr` kind refuses `/labels`) fails here, as the old fake-only tests did not.
 */
describe("ensureLabels through the live installation kinds", () => {
  const T = { repoId: REPO.id, owner: "acme", name: "widgets" };
  let pem: string;
  beforeAll(() => {
    pem = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
  });
  const created = { id: 1, node_id: "LA_x", name: "x", color: "ededed", description: "", default: false };
  const exists = { message: "Validation Failed", errors: [{ resource: "Label", code: "already_exists", field: "name" }], documentation_url: "https://docs.github.com/rest/issues/labels#create-a-label", status: "422" };

  function live(answer: (name: string) => Response) {
    const minted: Array<Parameters<AccessTokenRequester>[0]> = [];
    const sent: Array<{ method: string; path: string; body: unknown }> = [];
    const revokes: string[] = [];
    const requester: AccessTokenRequester = async (p) => (minted.push(p), { token: "ghs_live_1", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), permissions: p.permissions as Record<string, string>, ...(p.repositories ? { repositories: p.repositories } : {}) });
    const fetchImpl = strictGithubFetch((async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (url.pathname === "/installation/token") return (revokes.push(`${method} ${(init?.headers as Record<string, string> | undefined)?.authorization}`), new Response(null, { status: 204 }));
      const body = init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as unknown);
      sent.push({ method, path: url.pathname, body });
      if (method === "POST" && url.pathname === "/repos/acme/widgets/labels") return answer((body as { name: string }).name);
      throw new Error(`unexpected fetch ${method} ${url}`);
    }) as unknown as typeof fetch);
    const open = createInstallationHttp({ resolveInstallation: async () => ({ installationId: 9, appKind: "team" }), appCredentials: () => ({ appId: "app-1", privateKeyPem: pem, webhookSecret: "unused" }), requester, cache: new InstallationTokenCache(), fetchImpl });
    return { open, minted, sent, revokes };
  }
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("opens the setup_labels kind (and no pull request kind) for the labels", async () => {
    const t = setup(() => ({ status: 201, body: created }));
    await t.port.ensureLabels({ repo: REPO });
    expect(t.opened).toEqual([["setup_labels", T]]);
    expect(t.sent.length).toBeGreaterThan(0);
    for (const r of t.sent) expect([r.method, r.path]).toEqual(["POST", "/repos/acme/widgets/labels"]);
  });

  it("creates every label over the real installation client with an issues-write token; a label that exists counts as made", async () => {
    const t = live((name) => (name === "spec_ready" ? json(422, exists) : json(201, created)));
    const port = createAppRunPullRequestPort({ open: t.open });
    await port.ensureLabels({ repo: REPO });
    expect(t.minted).toHaveLength(1);
    expect(t.minted[0]).toMatchObject({ repositories: ["widgets"], permissions: { metadata: "read", issues: "write" } });
    expect(t.sent.length).toBeGreaterThanOrEqual(11);
    for (const r of t.sent) {
      expect([r.method, r.path]).toEqual(["POST", "/repos/acme/widgets/labels"]);
      expect(Object.keys(r.body as object).sort()).toEqual(["color", "description", "name"]);
    }
  });

  it("revokes the setup_labels token exactly once when the labels are made, and exactly once when a label is refused (CWE-613)", async () => {
    const ok = live(() => json(201, created));
    await createAppRunPullRequestPort({ open: ok.open }).ensureLabels({ repo: REPO });
    expect(ok.revokes).toEqual(["DELETE Bearer ghs_live_1"]);
    // a label GitHub refuses (403) fails the call, and the token is still revoked, once
    let seen = 0;
    const refused = live(() => (++seen === 3 ? json(403, { message: "Resource not accessible by integration", documentation_url: "https://docs.github.com/rest", status: "403" }) : json(201, created)));
    await expect(createAppRunPullRequestPort({ open: refused.open }).ensureLabels({ repo: REPO })).rejects.toBeInstanceOf(RunPullRequestError);
    expect(refused.revokes).toEqual(["DELETE Bearer ghs_live_1"]);
    // the pull request kind has no token to release: nothing is revoked for it
    const pr = live(() => json(200, {}));
    await createAppRunPullRequestPort({ open: pr.open }).defaultBranch(REPO).catch(() => undefined);
    expect(pr.revokes).toEqual([]);
  });

  it("a pull request client alone cannot make a label: the real runner_pr kind refuses it before any request (the bug)", async () => {
    const t = live(() => json(201, created));
    const port = createAppRunPullRequestPort({ open: (_kind, target) => t.open("runner_pr", target) });
    const error = (await port.ensureLabels({ repo: REPO }).catch((e: unknown) => e)) as RunPullRequestError;
    expect(error).toBeInstanceOf(RunPullRequestError);
    expect(t.sent).toEqual([]);
    expect(t.minted[0]!.permissions).toEqual({ metadata: "read", contents: "read", pull_requests: "write" });
  });
});

/**
 * D#845 ON-13a4 (FU-261): the finish port over the REAL installation client (its exact path list and token minter), behind the strict GitHub fetch. Every call opens its own `setup_finish` client with a fresh
 * Discussions-and-Issues-write token, and that token is revoked exactly once when the call ends, whether GitHub answered or refused (CWE-613).
 */
describe("the finish port over the live setup_finish kind", () => {
  let pem: string;
  beforeAll(() => {
    pem = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
  });
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const SETUP = "0f8a4c2e-9d1b-4e7a-8c35-6a1f2b3c4d5e";

  function live(answer: (method: string, path: string, body: unknown) => Response, appLogin: () => Promise<string> = async () => "fulcrumaxe-runner[bot]") {
    const minted: Array<Parameters<AccessTokenRequester>[0]> = [];
    const revokes: string[] = [];
    const agents: Array<string | undefined> = [];
    const requester: AccessTokenRequester = async (p) => (minted.push(p), { token: `ghs_finish_${minted.length}`, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), permissions: p.permissions as Record<string, string>, ...(p.repositories ? { repositories: p.repositories } : {}) });
    const fetchImpl = strictGithubFetch((async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const headers = init?.headers as Record<string, string> | undefined;
      agents.push(headers?.["user-agent"]);
      if (url.pathname === "/installation/token") return (revokes.push(`${method} ${headers?.authorization}`), new Response(null, { status: 204 }));
      return answer(method, url.pathname, init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as unknown));
    }) as unknown as typeof fetch);
    const open = createInstallationHttp({ resolveInstallation: async () => ({ installationId: 9, appKind: "team" }), appCredentials: () => ({ appId: "app-1", privateKeyPem: pem, webhookSecret: "unused" }), requester, cache: new InstallationTokenCache(), fetchImpl });
    return { port: createAppRunPullRequestPort({ open, appLogin }), minted, revokes, agents };
  }
  const target = { data: { repository: { id: "R_1", hasDiscussionsEnabled: true, discussionCategories: { nodes: [{ id: "C_1", name: "Ideas" }] } } } };
  const page = { data: { repository: { discussions: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } };
  const created = { data: { createDiscussion: { discussion: { number: 3 } } } };
  const refuse = () => json(403, { message: "Resource not accessible by integration", documentation_url: "https://docs.github.com/rest", status: "403" });

  it("each call mints its own token with Discussions write, issues write and metadata read, and revokes it once on success", async () => {
    const t = live((_m, path) => (path === "/graphql" ? json(200, target) : json(200, [])));
    await t.port.discussionTarget(REPO);
    expect(t.minted).toHaveLength(1);
    expect(t.minted[0]).toMatchObject({ repositories: ["widgets"], permissions: { metadata: "read", issues: "write", discussions: "write" } });
    expect(t.revokes).toEqual(["DELETE Bearer ghs_finish_1"]);
    expect(await t.port.findTeamLog(REPO)).toBeNull();
    expect(t.minted).toHaveLength(2);
    expect(t.revokes).toEqual(["DELETE Bearer ghs_finish_1", "DELETE Bearer ghs_finish_2"]);
    for (const a of t.agents) expect(a).toBe("fulcrumaxe-cloud");
  });

  it("revokes exactly once for every call of the port, whether GitHub answered or refused", async () => {
    const calls: Array<(p: ReturnType<typeof live>["port"]) => Promise<unknown>> = [
      (p) => p.discussionTarget(REPO),
      (p) => p.findSeeded({ repo: REPO, setupId: SETUP }),
      (p) => p.createDiscussion({ repo: REPO, repositoryId: "R_1", categoryId: "C_1", title: "t", body: `b\n\n<!-- fx-seed:${SETUP}:A1 -->` }),
      (p) => p.findTeamLog(REPO),
      (p) => p.createTeamLog({ repo: REPO, title: "t", body: `b\n\n<!-- fx-team-log:${SETUP} -->` }),
    ];
    for (const [i, call] of calls.entries()) {
      const refused = live(refuse);
      expect(await call(refused.port).catch((e: unknown) => e), `refused ${i}`).toBeInstanceOf(RunPullRequestError);
      expect(refused.revokes, `refused ${i}`).toEqual(["DELETE Bearer ghs_finish_1"]);
      const ok = live((_m, path, body) => (path === "/graphql" ? json(200, (body as { query: string }).query.includes("SeedTarget") ? target : (body as { query: string }).query.includes("mutation") ? created : page) : json(path.endsWith("/issues") && _m === "POST" ? 201 : 200, _m === "POST" ? { number: 7 } : [])));
      await call(ok.port);
      expect(ok.revokes, `answered ${i}`).toEqual(["DELETE Bearer ghs_finish_1"]);
    }
  });

  it("a failure to learn our own login still releases the token: nothing is left to lapse", async () => {
    const t = live(() => json(200, page), async () => {
      throw new Error("down");
    });
    await expect(t.port.findSeeded({ repo: REPO, setupId: SETUP })).rejects.toBeInstanceOf(RunPullRequestError);
    expect(t.revokes).toEqual(["DELETE Bearer ghs_finish_1"]);
  });
});
