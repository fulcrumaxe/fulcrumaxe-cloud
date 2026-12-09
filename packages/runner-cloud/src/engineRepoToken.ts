import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { CODE_PUSH_TOKEN_PATH, CodePushTokenMessage, CodePushTokenReply, MACHINE_JOB_MAX_LIFE_S, REPO_TOKEN_PATH, REPO_TOKEN_STOP_PATH, RepoTokenMessage, RepoTokenReply, RepoTokenStopMessage, RepoTokenStopReply, type MachineJob } from "@fulcrumaxe/runner-protocol";
import { personalBindingHolds, readRepoGithubIdentity } from "@fx/db/src/repoGithubIdentity.js";
import { readEngineCoverage } from "@fx/core/src/onboarding/engineCoverage.js";
import { RunnerHttpError, asRunner, parseJsonBody, parseMessage, type RunnerCloudDeps, type RunnerHttpRequest, type RunnerHttpResponse } from "./http.js";
import { readRepoVisibility } from "./repoPrivacy.js";
import { pairName, takeBudget } from "./rateBudget.js";
import { readOperate, repoOperated, signerOf } from "./engineSession.js";
import { CODE_PR_TOKEN_MINTS_PER_HOUR, CODE_PUSH_TOKEN_MINTS_PER_HOUR, codeTwinUsable, mintCodeToken, readCodeTwin, requireTwoRepoCheck, runnerListsTwoRepo, type CodeTwin } from "./engineCodeToken.js";
import { verifyRunnerRequest, withRunnerSession } from "./verifyRunnerRequest.js";

/**
 * D#845 ON-18 (Rulings 70, 126): POST /api/runner/engine/repo-token. The runner of a placed repo with a running engine session asks for the one token the engine uses on that repository: an `engine_session` installation token
 * (this repository only, `contents`, `issues`, `pull_requests`, `discussions` write and `metadata` read), valid for an hour and minted fresh on every ask. Signed like every runner route (a single-use nonce), strict message
 * `{repo_gh_id, session_id}`. Only the runner process asks: it holds the signing key, which no sandbox and no model run ever has.
 *
 * A session is RUNNING (Ruling 126.2) when all of these hold, each read from our own rows and none from the message: the repository is the account's and is placed on THIS runner; `session_id` is the id of the repository's
 * newest delivered or done `engine_session_start` on this runner (a new start makes the old id invalid, which is the revocation); this runner's lease row for the repository has not expired and carries the account's current
 * operate epoch; the repository is operated; and the Engine plan has not ended. A foreign repository, or one placed on another runner, is 404; anything else that is not running is 409 `session_not_running`. Nothing of the
 * account, the repository or GitHub is in an error. A stop or delete of the repository on this runner issued after the start ends minting at once (409). At most 12 tokens an hour per runner and repository (429 `rate_limited`). A project on a personal GitHub identity (ON-19b1) gets a token only while its placed machine still shows the GitHub account that agreed to it: otherwise 409 `personal_identity_changed`. Statuses: 401, 400, 404, 409 `session_not_running` | `personal_identity_changed` | `app_not_installed` | `repo_unnamed`, 429, 502 `token_scope_mismatch`, 503.
 */
const NO_STORE = { "cache-control": "no-store" } as const;

/**
 * A cap on how often one runner may be given a token for one repository: 12 an hour (a healthy loop asks about 1.3 times an hour, and three failed asks in a row end it). The count lives in the database's rate-limit store
 * (one bucket per runner and repository, a one hour window), so every instance sees the same count and a cold start does not reset it. An ask that passes the session checks counts, even when the visibility read then
 * refuses it, so that an ask over the limit never costs a GitHub read.
 */
export const REPO_TOKEN_MINTS_PER_HOUR = 12;

type Verdict = { ok: true; id: string; owner: string | null; name: string | null } | { ok: false; status: 404 | 409 };
/** `twin`: the two-repo twin to hand a public PR token for (D#845 TR-3), only when this runner's hello lists `engine_two_repo_v1` and the twin is two-repo and ready; null otherwise. */
type TokenVerdict = (Verdict & { identity?: "app" | "personal"; twin?: CodeTwin | null }) | { ok: false; status: 409; personal: true };

/**
 * Whether the session `sessionId` of the repository `ghId` is RUNNING for this runner, by the rules in the header, read from our own rows. Shared by the token route and the stop report.
 */
async function judgeSession(client: PoolClient, account: string, runnerId: string, ghId: number, sessionId: string): Promise<Verdict> {
  const repo = (await client.query<{ id: string; gh_owner: string | null; gh_name: string | null }>("SELECT id, gh_owner, gh_name FROM repos WHERE account_id = $1 AND gh_repo_id = $2", [account, ghId])).rows[0];
  if (!repo) return { ok: false, status: 404 };
  const placed = await client.query("SELECT 1 FROM project_placements WHERE account_id = $1 AND repo_id = $2 AND runner_id = $3", [account, repo.id, runnerId]);
  if (placed.rowCount === 0) return { ok: false, status: 404 };
  const newest = (await client.query<{ id: string; issued_at: Date }>(
    "SELECT id, issued_at FROM machine_jobs WHERE account_id = $1 AND repo_id = $2 AND runner_id = $3 AND kind = 'engine_session_start' AND state IN ('delivered', 'done') ORDER BY issued_at DESC, id DESC LIMIT 1",
    [account, repo.id, runnerId],
  )).rows[0];
  if (newest?.id !== sessionId.toLowerCase()) return { ok: false, status: 409 };
  // a stop or a delete of this repository on this runner that is newer than the start ends the session, whether or not the machine has done it yet: no more tokens
  const ended = await client.query(
    "SELECT 1 FROM machine_jobs WHERE account_id = $1 AND repo_id = $2 AND runner_id = $3 AND kind IN ('engine_session_stop', 'engine_session_delete') AND state IN ('issued', 'delivered', 'done') AND issued_at > $4 LIMIT 1",
    [account, repo.id, runnerId, newest.issued_at],
  );
  if ((ended.rowCount ?? 0) > 0) return { ok: false, status: 409 };
  const lease = (await client.query<{ operate_epoch: number }>(
    "SELECT operate_epoch FROM engine_session_leases WHERE account_id = $1 AND repo_id = $2 AND runner_id = $3 AND expires_at > now()",
    [account, repo.id, runnerId],
  )).rows[0];
  const operate = await readOperate(client, account, false);
  const running = lease !== undefined && operate.enabled && lease.operate_epoch === operate.epoch && (await repoOperated(client, account, repo.id)) && (await readEngineCoverage(client, account, true)).state !== "plan_ended";
  return running ? { ok: true, id: repo.id, owner: repo.gh_owner, name: repo.gh_name } : { ok: false, status: 409 };
}

export async function engineRepoTokenRun(deps: RunnerCloudDeps, req: RunnerHttpRequest): Promise<RunnerHttpResponse> {
  const runner = await verifyRunnerRequest(deps, REPO_TOKEN_PATH, req, { replay: "once" });
  const { repo_gh_id: ghId, session_id: sessionId } = parseMessage(RepoTokenMessage, parseJsonBody(req));
  const port = deps.engineRepoToken;
  if (!port) throw new RunnerHttpError(503, "not_configured", "the runner API has no repository credential configured");
  const verdict = await asRunner(() =>
    withRunnerSession(deps.appUserPool, runner, async (client): Promise<TokenVerdict> => {
      const v = await judgeSession(client, runner.accountId, runner.runnerId, ghId, sessionId);
      // A project on a personal GitHub identity gets no token unless the machine it is placed on still shows the GitHub account that agreed to it (ON-19b1).
      if (!v.ok) return v;
      if (!(await personalBindingHolds(client, runner.accountId, v.id))) return { ok: false, status: 409, personal: true };
      // `personal` only when the row says so AND the binding holds (just checked, in this same transaction); everything else is the app's.
      const twin = await readCodeTwin(client, runner.accountId, v.id);
      const code = codeTwinUsable(twin) && (await runnerListsTwoRepo(client, runner.accountId, runner.runnerId)) ? twin : null;
      return { ...v, twin: code, identity: (await readRepoGithubIdentity(client, runner.accountId, v.id)) === "personal" ? "personal" : "app" };
    }),
  );
  if (!verdict.ok && "personal" in verdict) throw new RunnerHttpError(409, "personal_identity_changed", "the personal GitHub identity of this project is no longer backed by the person who agreed to it");
  if (!verdict.ok) throw verdict.status === 404 ? new RunnerHttpError(404, "not_found", "no such repository") : new RunnerHttpError(409, "session_not_running", "the repository has no running engine session");
  if (verdict.owner === null || verdict.name === null) throw new RunnerHttpError(409, "repo_unnamed", "the repository has no name on record");
  // The cap comes BEFORE the live GitHub read below: an ask over the limit costs no GitHub call.
  const wait = await asRunner(() => withRunnerSession(deps.appUserPool, runner, (client) => takeBudget(client, runner.accountId, pairName("repo-token", runner.runnerId, verdict.id), REPO_TOKEN_MINTS_PER_HOUR, 3600)));
  if (wait !== null) throw new RunnerHttpError(429, "rate_limited", "too many tokens were asked for this repository; try again later", { retry_after: wait });
  if (verdict.identity === "personal") {
    // D#845 ON-19b1c (R71.2 item 1): this route is the only way a personal credential reaches the engine, so it is where a personal project on a public or unclear repository is stopped, whichever issuer made the start. The visibility is read live,
    // before the transaction, and only for a personal project (an app project makes no extra call); then the identity and the binding are read again, so a switch back to the app, or a sign-in as someone else, in between ends it.
    const seen = await readRepoVisibility(deps, runner.accountId, verdict.id);
    if (seen === "public") throw new RunnerHttpError(409, "personal_identity_public_repo", "a personal GitHub identity cannot be used on a public repository");
    if (seen !== "private") throw new RunnerHttpError(409, "repo_visibility_unknown", "GitHub did not say whether the repository is public or private");
    const still = await asRunner(() => withRunnerSession(deps.appUserPool, runner, async (client) => (await readRepoGithubIdentity(client, runner.accountId, verdict.id)) === "personal" && (await personalBindingHolds(client, runner.accountId, verdict.id))));
    if (!still) throw new RunnerHttpError(409, "session_changed", "the project's GitHub identity changed while the token was made; ask again");
  }
  // D#845 TR-3: a two-repo twin also gets the public repository's PR token, in its own bucket, and only past the check (FU-560). Both come BEFORE any token is minted, so a refusal here leaves nothing to revoke.
  const twin = verdict.twin ?? null;
  const codePort = deps.engineCodeToken;
  if (twin !== null && codeTwinUsable(twin)) {
    if (!codePort) throw new RunnerHttpError(503, "not_configured", "the runner API has no code repository credential configured");
    const codeWait = await asRunner(() => withRunnerSession(deps.appUserPool, runner, (client) => takeBudget(client, runner.accountId, pairName("repo-token-code", runner.runnerId, twin.twinId), CODE_PR_TOKEN_MINTS_PER_HOUR, 3600)));
    if (codeWait !== null) throw new RunnerHttpError(429, "rate_limited", "too many tokens were asked for this repository; try again later", { retry_after: codeWait });
    await requireTwoRepoCheck(deps, runner.accountId, twin, { id: verdict.id, owner: verdict.owner, name: verdict.name });
  }
  const minted = await mintCodeToken(port, { id: verdict.id, owner: verdict.owner, name: verdict.name });
  let code: { token: string; expiresAt: Date } | null = null;
  try {
    if (twin !== null && codeTwinUsable(twin) && codePort) code = await mintCodeToken(codePort.pr, twin.publicRepo);
    const { identity, code: codeReply, ...old } = RepoTokenReply.parse({ token: minted.token, expires_at: minted.expiresAt.toISOString(), identity: verdict.identity ?? "app", ...(code === null ? {} : { code: { token: code.token, expires_at: code.expiresAt.toISOString() } }) });
    // `identity` goes out only for `personal`, and `code` only for a two-repo twin of a runner that listed `engine_two_repo_v1`: any other reply keeps the exact old shape, which a runner built before the fields parses strictly.
    return { status: 200, body: { ...old, ...(identity === "personal" ? { identity } : {}), ...(codeReply === undefined ? {} : { code: codeReply }) }, headers: NO_STORE };
  } catch (error) {
    // Either token that was made and not handed out is revoked, and the error (which names no token) is the caller's.
    await port.revoke(minted.token);
    if (code !== null) await codePort!.pr.revoke(code.token);
    throw error;
  }
}

/**
 * D#845 TR-3: POST /api/runner/engine/code-push-token. The runner PROCESS (never the guest) of a two-repo twin asks for the host-only push token of the twin's public code repository, once per receive-pack, after its relay's ref check and scan
 * passed. Signed like every runner route; the message is the repo-token route's `{repo_gh_id, session_id}`, and the public repository is the one on the twin's own row (the message cannot name it). The session must be RUNNING (the repo-token
 * route's own judgement), the runner's latest hello must list `engine_two_repo_v1` (403 `capability_missing`), the twin must be `two_repo` and `ready` (409 `twin_not_two_repo`), and the two-repo check must pass (409 `two_repo_check_failed`,
 * with the closed `reason`). At most 30 an hour per runner and repository (429 `rate_limited`). The token is `contents: write` and `metadata: read` on that one repository; the runner revokes it right after the push. Statuses: 401, 400, 403,
 * 404, 409 `session_not_running` | `twin_not_two_repo` | `two_repo_check_failed` | `app_not_installed` | `repo_unnamed`, 429, 502 `token_scope_mismatch`, 503.
 */
export async function engineCodePushTokenRun(deps: RunnerCloudDeps, req: RunnerHttpRequest): Promise<RunnerHttpResponse> {
  const runner = await verifyRunnerRequest(deps, CODE_PUSH_TOKEN_PATH, req, { replay: "once" });
  const { repo_gh_id: ghId, session_id: sessionId } = parseMessage(CodePushTokenMessage, parseJsonBody(req));
  const port = deps.engineCodeToken;
  if (!port) throw new RunnerHttpError(503, "not_configured", "the runner API has no code repository credential configured");
  const seen = await asRunner(() =>
    withRunnerSession(deps.appUserPool, runner, async (client) => {
      const v = await judgeSession(client, runner.accountId, runner.runnerId, ghId, sessionId);
      if (!v.ok) return { v } as const;
      return { v, capable: await runnerListsTwoRepo(client, runner.accountId, runner.runnerId), twin: await readCodeTwin(client, runner.accountId, v.id) } as const;
    }),
  );
  if (!seen.v.ok) throw seen.v.status === 404 ? new RunnerHttpError(404, "not_found", "no such repository") : new RunnerHttpError(409, "session_not_running", "the repository has no running engine session");
  const v = seen.v;
  if (!seen.capable) throw new RunnerHttpError(403, "capability_missing", "the runner did not say it can hold the code repository's tokens");
  const twin = seen.twin;
  if (!codeTwinUsable(twin)) throw new RunnerHttpError(409, "twin_not_two_repo", "the repository has no ready two-repo twin");
  if (v.owner === null || v.name === null) throw new RunnerHttpError(409, "repo_unnamed", "the repository has no name on record");
  const wait = await asRunner(() => withRunnerSession(deps.appUserPool, runner, (client) => takeBudget(client, runner.accountId, pairName("code-push-token", runner.runnerId, v.id), CODE_PUSH_TOKEN_MINTS_PER_HOUR, 3600)));
  if (wait !== null) throw new RunnerHttpError(429, "rate_limited", "too many tokens were asked for this repository; try again later", { retry_after: wait });
  await requireTwoRepoCheck(deps, runner.accountId, twin, { id: v.id, owner: v.owner, name: v.name });
  const minted = await mintCodeToken(port.push, twin.publicRepo);
  try {
    return { status: 200, body: CodePushTokenReply.parse({ token: minted.token, expires_at: minted.expiresAt.toISOString() }), headers: NO_STORE };
  } catch (error) {
    await port.push.revoke(minted.token);
    throw error;
  }
}

/**
 * D#845 ON-18 (Ruling 126.2): POST /api/runner/engine/repo-token-stop. The runner that gave up refreshing a session's repository token (three failed asks in a row) reports it BEFORE it stops the session itself, so the cloud records
 * one stop of the reason `token_refresh_failed`: the Team card then says the engine lost its GitHub access, and Try again can reissue the stop. Signed like every runner route; the message is the token route's. It is accepted only
 * from the runner the repository is placed on, for that runner's current running session (the token route's own judgement, then the definer's again under the repo's lock), and once per session. 200 `{result: "recorded" | "already"}`;
 * 404 `not_found` (a foreign repository, or one placed elsewhere); 409 `session_not_running`; 503 `not_configured` (no signer). The recorded job is `failed`, not `done`: the stop has not run yet, and the card clears by itself when the
 * machine reports the sandbox down.
 */
export async function engineRepoTokenStopRun(deps: RunnerCloudDeps, req: RunnerHttpRequest): Promise<RunnerHttpResponse> {
  const runner = await verifyRunnerRequest(deps, REPO_TOKEN_STOP_PATH, req, { replay: "once" });
  const { repo_gh_id: ghId, session_id: sessionId } = parseMessage(RepoTokenStopMessage, parseJsonBody(req));
  const signer = await signerOf(deps);
  const issued = (deps.now ?? (() => new Date()))();
  const expires = new Date(issued.getTime() + MACHINE_JOB_MAX_LIFE_S * 1000);
  const result = await asRunner(() =>
    withRunnerSession(deps.appUserPool, runner, async (client): Promise<"recorded" | "already" | "not_found" | "not_running"> => {
      const verdict = await judgeSession(client, runner.accountId, runner.runnerId, ghId, sessionId);
      if (!verdict.ok) return verdict.status === 404 ? "not_found" : "not_running";
      const { epoch } = await readOperate(client, runner.accountId, false);
      const jobId = randomUUID();
      const signed = signer.signMachineJob({
        v: 1, job_id: jobId, runner_id: runner.runnerId, repo_gh_id: ghId, requires_engine: "any", issued_at: issued.toISOString(), expires_at: expires.toISOString(), kind: "engine_session_stop", args: { reason: "token_refresh_failed", operate_epoch: epoch },
      } as MachineJob);
      const answer = (await client.query<{ r: string }>("SELECT engine_repo_token_stop_report($1, $2, $3::jsonb, $4, $5) AS r", [jobId, sessionId.toLowerCase(), JSON.stringify(signed), issued, expires])).rows[0]!.r;
      return answer === "recorded" || answer === "already" ? answer : answer === "not_found" ? "not_found" : "not_running"; // epoch_moved and not_running are both "not running"
    }),
  );
  if (result === "not_found") throw new RunnerHttpError(404, "not_found", "no such repository");
  if (result === "not_running") throw new RunnerHttpError(409, "session_not_running", "the repository has no running engine session");
  return { status: 200, body: RepoTokenStopReply.parse({ result }), headers: NO_STORE };
}
