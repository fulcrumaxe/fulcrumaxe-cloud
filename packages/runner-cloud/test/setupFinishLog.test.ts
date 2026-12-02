import { describe, expect, it } from "vitest";
import { completeSetupFinish, type SetupFinishClaim, type FinishStepReason } from "../src/setupFinish.js";
import { RunPullRequestError, createRunPullRequestPort, isPermissionOpenFailure, type RetryWhy, type SetupFinishPort } from "../src/runPullRequest.js";

/** FU-392: every way the finish pass ends without finishing says so, as one fixed-shape line, and a GitHub that cannot be asked says which way. Fakes only: no database, no network. */
const SETUP = "11111111-1111-4111-8111-111111111111";
const claim: SetupFinishClaim = {
  accountId: "22222222-2222-4222-8222-222222222222",
  setupId: SETUP,
  repoId: "33333333-3333-4333-8333-333333333333",
  attempt: 1,
  owner: "fictional-owner",
  name: "fictional-repo",
  roadmap: [{ rowKey: "A1", title: "First", summary: "s", size: "S", dependsOn: [] }],
  seeded: new Map(),
  installPr: null,
  installHeadSha: null,
  twinId: null,
  claimAt: "2026-01-01 00:00:00+00",
};

function pool(answers: { retry?: string; fail?: boolean } = {}) {
  const calls: string[] = [];
  return {
    calls,
    query: async (sql: string) => {
      calls.push(sql.split("(")[0]!.replace("SELECT ", "").trim());
      if (sql.includes("setup_finish_retry")) return { rows: [{ r: answers.retry ?? "retry" }] };
      if (sql.includes("setup_finish_fail")) return { rows: [{ ok: answers.fail ?? true }] };
      return { rows: [{ r: "done", ok: true }] };
    },
  } as never;
}

const portThrowing = (error: unknown): SetupFinishPort =>
  ({
    discussionTarget: async () => {
      throw error;
    },
  }) as unknown as SetupFinishPort;

async function run(port: SetupFinishPort, p = pool()) {
  const lines: string[] = [];
  const outcome = await completeSetupFinish({ pool: p, port, log: (l) => lines.push(l) }, claim);
  return { outcome, events: lines.map((l) => JSON.parse(l) as Record<string, unknown>), lines };
}

describe("onboarding.finish_step: every retry path says why", () => {
  const whys: RetryWhy[] = ["token_unavailable", "github_transport", "github_5xx", "github_rate_limited", "graphql_rate_limited", "app_login_unavailable", "not_yet_visible"];
  for (const why of whys) {
    it(`a retryable failure for ${why} logs a retry with that reason code`, async () => {
      const { outcome, events } = await run(portThrowing(new RunPullRequestError("unavailable", undefined, { why })));
      expect(outcome).toBe("retry");
      expect(events).toEqual([{ event: "onboarding.finish_step", setup_id: SETUP, outcome: "retry", reason: why, detail: null }]);
    });
  }
  it("a retryable failure with no known cause still logs a code", async () => {
    const { events } = await run(portThrowing(new RunPullRequestError("unavailable")));
    expect(events[0]).toMatchObject({ outcome: "retry", reason: "github_unavailable" satisfies FinishStepReason });
  });
  it("carries the token mint's own reason or the HTTP status as detail, and drops anything not a fixed code", async () => {
    const a = await run(portThrowing(new RunPullRequestError("unavailable", undefined, { why: "token_unavailable", whyDetail: "mint_timeout" })));
    expect(a.events[0]).toMatchObject({ reason: "token_unavailable", detail: "mint_timeout" });
    const b = await run(portThrowing(new RunPullRequestError("unavailable", 502, { why: "github_5xx", whyDetail: "http_502" })));
    expect(b.events[0]).toMatchObject({ reason: "github_5xx", detail: "http_502" });
    const c = await run(portThrowing(new RunPullRequestError("unavailable", undefined, { why: "token_unavailable", whyDetail: "Bad token ghs_SECRET at /x" })));
    expect(c.events[0]).toMatchObject({ detail: null });
    expect(c.lines.join("")).not.toContain("SECRET");
  });
  it("the 24th retry in a row (the database says failed) is logged as a failure, retries_exhausted", async () => {
    const { outcome, events } = await run(portThrowing(new RunPullRequestError("unavailable", undefined, { why: "token_unavailable" })), pool({ retry: "failed" }));
    expect(outcome).toBe("failed");
    expect(events).toEqual([{ event: "onboarding.finish_step", setup_id: SETUP, outcome: "failed", reason: "retries_exhausted", detail: "token_unavailable" }]);
  });
  it("a pass the database no longer wants is logged as skipped", async () => {
    const { outcome, events } = await run(portThrowing(new RunPullRequestError("unavailable", undefined, { why: "github_5xx" })), pool({ retry: "skipped" }));
    expect(outcome).toBe("skipped");
    expect(events[0]).toMatchObject({ outcome: "skipped", reason: "claim_superseded" });
  });
  it("Discussions off, no category and a refusal that no retry fixes are logged with their own codes", async () => {
    const off = await run({ discussionTarget: async () => ({ repositoryId: "R", discussionsEnabled: false, categories: [] }) } as unknown as SetupFinishPort);
    expect(off.events[0]).toMatchObject({ outcome: "failed", reason: "discussions_disabled" });
    const none = await run({ discussionTarget: async () => ({ repositoryId: "R", discussionsEnabled: true, categories: [] }) } as unknown as SetupFinishPort);
    expect(none.events[0]).toMatchObject({ outcome: "failed", reason: "no_discussion_category" });
    const refused = await run(portThrowing(new RunPullRequestError("rejected", 403)));
    expect(refused.events[0]).toMatchObject({ outcome: "failed", reason: "github_refused" });
  });
  it("a log sink that throws changes nothing about the outcome", async () => {
    const outcome = await completeSetupFinish({ pool: pool(), port: portThrowing(new RunPullRequestError("unavailable", undefined, { why: "github_5xx" })), log: () => { throw new Error("sink"); } }, claim);
    expect(outcome).toBe("retry");
  });
});

describe("the port gives each retryable failure its code", () => {
  const repo = { id: claim.repoId, owner: claim.owner, name: claim.name };
  const whyOf = async (open: () => Promise<unknown>): Promise<RunPullRequestError> => {
    const port = createRunPullRequestPort({ open: open as never, appLogin: async () => "app", sleep: async () => undefined });
    try {
      await port.discussionTarget(repo);
    } catch (e) {
      return e as RunPullRequestError;
    }
    throw new Error("did not throw");
  };
  const client = (status: number, body: unknown = {}) => async () => ({ request: async () => ({ status, body, headers: {} }) });

  it("a token that cannot be minted is token_unavailable with the mint's reason; a read-only App is a refusal (token_permissions), not a retry", async () => {
    const e = await whyOf(async () => {
      throw Object.assign(new Error("secret text"), { reason: "mint_failed" });
    });
    expect(e).toMatchObject({ reason: "unavailable", why: "token_unavailable", whyDetail: "mint_failed" });
    expect(e.message).not.toContain("secret");
    const refused = await whyOf(async () => {
      throw Object.assign(new Error("x"), { code: "installation_not_writable" });
    });
    expect(refused).toMatchObject({ reason: "rejected" });
    expect(refused.why).toBe("token_permissions");
  });
  it("a transport failure is github_transport", async () => {
    const e = await whyOf(async () => ({
      request: async () => {
        throw new Error("ECONNRESET https://example.invalid/x");
      },
    }));
    expect(e).toMatchObject({ reason: "unavailable", why: "github_transport" });
  });
  it("a 5xx is github_5xx and a 429 is github_rate_limited", async () => {
    expect(await whyOf(client(503))).toMatchObject({ why: "github_5xx", whyDetail: "http_503" });
    expect(await whyOf(client(429))).toMatchObject({ why: "github_rate_limited", whyDetail: "http_429" });
    expect(await whyOf(client(403, { message: "API rate limit exceeded" }))).toMatchObject({ why: "github_rate_limited" });
  });
});

describe("which token failures are permanent (FU-392)", () => {
  it("a scope mismatch and a refused mint that speaks of permissions are permanent", () => {
    expect(isPermissionOpenFailure({ reason: "token_scope_mismatch" })).toBe(true);
    expect(isPermissionOpenFailure({ reason: "mint_failed", cause: { status: 422, ghMessage: "The permissions requested are not granted to this installation" } })).toBe(true);
    expect(isPermissionOpenFailure({ reason: "mint_failed", cause: { status: 403, ghMessage: "Resource not accessible by integration permission" } })).toBe(true);
  });
  it("a timeout, a 5xx, a rate limit, a refusal that says nothing of permissions and any odd shape are not", () => {
    expect(isPermissionOpenFailure(new Error("mint_timeout"))).toBe(false);
    expect(isPermissionOpenFailure({ reason: "mint_failed" })).toBe(false);
    expect(isPermissionOpenFailure({ reason: "mint_failed", cause: { status: 502, ghMessage: "Bad permissions gateway" } })).toBe(false);
    expect(isPermissionOpenFailure({ reason: "mint_failed", cause: { status: 403, ghMessage: "API rate limit exceeded" } })).toBe(false);
    expect(isPermissionOpenFailure({ reason: "mint_failed", cause: { status: 404, ghMessage: "Not Found" } })).toBe(false);
    for (const v of [null, undefined, "x", 3, { reason: "token_scope_mismatchX" }]) expect(isPermissionOpenFailure(v)).toBe(false);
  });
  it("the port rejects a permission failure at once, with its own why, and the pass fails it as token_unavailable", async () => {
    const port = createRunPullRequestPort({ open: (async () => { throw { reason: "token_scope_mismatch" }; }) as never, appLogin: async () => "app", sleep: async () => undefined });
    const e = await port.discussionTarget({ id: claim.repoId, owner: claim.owner, name: claim.name }).catch((x: unknown) => x as RunPullRequestError);
    expect(e).toMatchObject({ reason: "rejected", why: "token_permissions" });
  });
});
