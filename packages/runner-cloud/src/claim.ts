import { CLAIM_IDLE_RETRY_AFTER_SECONDS, CLAIM_MIN_INTERVAL_SECONDS, machineJobOffered, ClaimMessage, ClaimReply, ClaimRateLimitedReply, PLANE_MERGE_CAPABILITY, PLANE_MERGE_MAX_ATTEMPTS, type SignedMachineCommand, type SignedSandboxCommand } from "@fulcrumaxe/runner-protocol";
import { PAUSED_RETRY_AFTER_SECONDS } from "@fx/runner";
import { allowRunnerWake } from "@fx/core/src/pendingWork.js";
import { appBackendDigestFor } from "./appBackendReconcile.js";
import { clampRetryAfter, engineLeaseFor } from "./engineLease.js";
import { deployOrderWaiting } from "./deployOrder.js";
import { exchangeMachineCommands } from "./machineLogin.js";
import { exchangeSandboxCommands } from "./sandboxCommands.js";
import { offerOf, offeredMachineJobs } from "./machineJob.js";
import { issueDueCleanups } from "./machineCleanups.js";
import { RunnerHttpError, asRunner, parseJsonBody, parseMessage, pgCode, requireLeases, type RunnerCloudDeps, type RunnerHttpRequest, type RunnerHttpResponse } from "./http.js";
import { runnerSurfaceOn, verifyRunnerRequest, withRunnerSession } from "./verifyRunnerRequest.js";
import { configuredWakeKey, wakeGrantFor, wakeSafetyRetryAfterSeconds } from "./wakeToken.js";

export const CLAIM_PATH = "/api/runner/claim";
/** The longest `retry_after` an idle claim answer may carry (the protocol's own bound). */
const CLAIM_PAUSED_RETRY_AFTER_MAX_SECONDS = 3600;
/** While an engine start is issued and undelivered for the runner, its claim answer asks for the next claim within this many seconds (the job lives 1800). */
export const START_PENDING_RETRY_AFTER_SECONDS = 900;
/** The idle answer's seconds, capped at `START_PENDING_RETRY_AFTER_SECONDS` while a start waits for this runner; unchanged otherwise. */
export const startPendingRetryAfter = (seconds: number, startPending: boolean): number => (startPending ? Math.min(seconds, START_PENDING_RETRY_AFTER_SECONDS) : seconds);

/** The definer answers 22023 for an inventory it refuses (a runner below protocol 21, or a list the schema should have stopped, such as a date that is out of range: 22007 and 22008): the same 400 as any bad message. */
export async function refuseBadInventory<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const code = pgCode(error);
    if (code === "22023" || code === "22007" || code === "22008") throw new RunnerHttpError(400, "invalid_message", "the message does not match the protocol");
    throw error;
  }
}

/**
 * POST /api/runner/claim (D#6 R2b-3, body criteria 1 to 3 and 5). The signature names the runner; the cloud reads its scope
 * (repos, roles, credential mode) from the runner's own row, so the body is empty. In order:
 *  1. the request is verified and its nonce is spent (a replayed claim would hand a run to whoever captured it);
 *  2. at most one claim every 4 seconds per runner (`runner_claim_throttle`, 0754): a faster one is 429 with `retry_after`,
 *     before the worker is asked anything, so no claim query runs;
 *  3. the worker claims in one transaction (`claimRunnerRun`) and the answer is the signed job with its run id and lease
 *     generation, or `{retry_after}`.
 * A poll that names `sandbox_unavailable` (C16 section 1.3) is a status poll, not a claim: the runner cannot sandbox a job and takes none.
 * An idle runner has no heartbeat, and only a claim or a heartbeat refreshes `last_seen_at`, so the poll is how such a runner stays visible.
 * It passes steps 1 and 2 like any claim, the reason is stored (step 3 is skipped, so no run is leased and no job can leave), and the answer
 * is `retry_after` only. Every ordinary claim clears the stored reason, so a fixed machine needs nothing more than its next poll.
 * A runner held back by its plan's usage limit (D#6 C43-6) gets the idle answer whatever is queued, with a `retry_after` up to the end of the pause.
 * So does a runner a person paused or set to drain (D#605 FL-3, `runner_settings`): idle with `retry_after` 300, enforced here in the cloud whatever the
 * runner's own marker says. The runs it already holds are untouched.
 * A claim may declare its capacity per job class (D#6 C43-2b): the cloud stores the limits and hands the runner a run only for a class
 * with a free slot. A claim without one is an older runner and holds one job in total.
 * The reply is parsed against the protocol's schema before it is sent, so a field that should not be there is a 500, not a leak.
 */
export async function claimRun(deps: RunnerCloudDeps, req: RunnerHttpRequest): Promise<RunnerHttpResponse> {
  const runner = await verifyRunnerRequest(deps, CLAIM_PATH, req, { replay: "once" });
  const message = parseMessage(ClaimMessage, parseJsonBody(req));
  const leases = requireLeases(deps);
  // D#6 RUNNER-WAKE R3a: read once per request. With no key the capability row is not even read, and nothing below changes.
  const wakeKey = configuredWakeKey(deps.wakeKey);
  // D#893: the run-kind gate. The claim is shared by the engine (survey runs) and the pipeline, so the route itself is never gated; what is handed out is. While the account does not have
  // `pipeline`, no run of a cloud-only kind is offered (the worker's candidate query narrows to engine kinds), and the merge and deploy order signals below stay off. Read once, before any write.
  const pipelineOn = await runnerSurfaceOn(deps, runner.accountId, "pipeline");

  const gate = await asRunner(() => refuseBadInventory(() =>
    withRunnerSession(deps.appUserPool, runner, async (client) => {
      // A runner revoked between the verification and here, or whose account is suspended, gets 42501: `asRunner` makes it a 401.
      const { rows } = await client.query<{ wait: number }>("SELECT runner_claim_throttle($1) AS wait", [CLAIM_MIN_INTERVAL_SECONDS * 1000]);
      const waited = rows[0]!.wait;
      // The sandbox status (C16 section 1.3) is recorded in the same session, only for a poll that passed the throttle: a named reason is
      // stored, and an ordinary claim clears it. One checkout and one transaction serve both.
      if (waited <= 0) await client.query("SELECT runner_sandbox_status_record($1)", [message.sandbox_unavailable ?? null]);
      // D#6 C43-2b: the capacity this claim declares is kept for the runner list (limits only; what it holds is counted from the rows). A claim
      // that declares none is stored as "declared nothing", which reads as one job in total. A status poll takes no job, so it records nothing.
      if (waited <= 0 && message.sandbox_unavailable === undefined) await client.query("SELECT runner_capacity_record($1::int, $2::int, $3::text)", [message.capacity?.light.limit ?? null, message.capacity?.heavy.limit ?? null, message.capacity?.limited_by ?? null]);
      // D#749 VERIFY-SIGNIN-EXPIRY: the state of the runner's saved verify sign-in, when it said one (protocol 18 and later; the function ignores a runner whose hello declared less). Kept for the post-merge verify stage.
      if (waited <= 0 && message.sandbox_unavailable === undefined && message.verify_sign_in !== undefined) await client.query("SELECT runner_verify_sign_in_record($1::text)", [message.verify_sign_in]);
      // D#587 B-7a: the sandbox inventory, when the runner sent one (it does so only when its list changed, or every 10 minutes). Replaced whole through the
      // definer, which refuses unknown keys, a protocol below 21 and more than 200 rows. Routing and display only; nothing below reads it.
      if (waited <= 0 && message.sandboxes !== undefined) await client.query("SELECT runner_sandboxes_record($1::jsonb)", [JSON.stringify(message.sandboxes)]);
      // D#845 ON-1b: the machine's load, when the claim carried it (protocol 22 and later; the definer refuses a runner whose hello declared less). A status poll never carries one. Routing and display only; nothing below reads it.
      if (waited <= 0 && message.sandbox_unavailable === undefined && message.host_load !== undefined) await client.query("SELECT runner_host_load_record($1::int, $2::int, $3::int)", [message.host_load.mem_avail_mb, message.host_load.disk_free_mb, message.host_load.setups_running]);
      // D#587 B-7b: the acks this claim carried are stored, and the signed sandbox commands waiting for this runner are handed over (an ordinary claim only; none for a runner
      // that did not list `sandbox_commands_v1`). Delivery reads nothing about the inventory.
      let sandboxCommands: SignedSandboxCommand[] = [];
      if (waited <= 0 && message.sandbox_unavailable === undefined) sandboxCommands = await exchangeSandboxCommands(client, runner, message.sandbox_acks ?? [], async () => (deps.engineCommandSigner ? await deps.engineCommandSigner() : null));
      // D#845 MC-8a: the same for the machine commands (the Claude sign-in link), to a runner whose latest hello listed `machine_login_v1` at protocol 22 or later.
      let machineCommands: SignedMachineCommand[] = [];
      if (waited <= 0 && message.sandbox_unavailable === undefined) machineCommands = await exchangeMachineCommands(client, runner, message.machine_acks ?? [], async () => (deps.engineCommandSigner ? await deps.engineCommandSigner() : null));
      // D#6 C43-6: how long this runner is still held back by its plan's usage limit, in whole seconds rounded up (0: not at all). Worked out from the
      // stored end time against the database clock on every claim, so a pause that has ended needs no cleanup and the next claim just goes ahead.
      let pausedFor = 0;
      if (waited <= 0 && message.sandbox_unavailable === undefined) {
        const paused = await client.query<{ secs: number }>("SELECT CEIL(EXTRACT(EPOCH FROM (claim_paused_until - now())))::int AS secs FROM runner_capacity WHERE runner_id = $1 AND claim_paused_until > now()", [runner.runnerId]);
        pausedFor = paused.rows[0]?.secs ?? 0;
      }
      // D#605 FL-3: a person's pause or drain, worked out from the settings row on every claim (no flag in the runner's own marker is trusted or needed).
      // Running runs are untouched: only this claim answers idle, so a heartbeat or an event batch for a run it already holds goes on as before.
      let heldByPerson = false;
      if (waited <= 0 && message.sandbox_unavailable === undefined) {
        const held = await client.query<{ held: boolean }>("SELECT (paused_at IS NOT NULL OR draining) AS held FROM runner_settings WHERE runner_id = $1", [runner.runnerId]);
        heldByPerson = held.rows[0]?.held === true;
      }
      // D#6 RUNNER-WAKE R3a: whether this runner's latest hello listed `wake_v1` (runner_capabilities, rewritten on every hello). Only while a key is
      // configured, and only for a claim that passed the throttle.
      let capabilities: string[] | null = null;
      if (waited <= 0 && wakeKey !== null) {
        const caps = await client.query<{ capabilities: string[] }>("SELECT capabilities FROM runner_capabilities WHERE runner_id = $1", [runner.runnerId]);
        capabilities = caps.rows[0]?.capabilities ?? null;
      }
      // D#6 PUBLIC-MERGE PR2b: whether a merge order waits for THIS runner (one EXISTS in the same transaction; no extra round trip, no poll of its own). The same
      // eligibility as `claimNext` in packages/worker/src/runnerPlaneMerge.ts (a test holds the two together): the runner's own rows, listing the capability on its
      // latest hello, in scope, not paused or draining. Only while the merge routes are configured.
      let mergeOrder = false;
      if (waited <= 0 && message.sandbox_unavailable === undefined && !heldByPerson && pipelineOn && deps.planeMerge) {
        const waiting = await client.query<{ one: number }>(
          `SELECT 1 AS one FROM plane_merge_orders o
             JOIN runners rn ON rn.account_id = o.account_id AND rn.id = $2 AND rn.revoked_at IS NULL
             JOIN account_members am ON am.account_id = rn.account_id AND am.user_id = rn.registered_by AND am.role IN ('owner', 'admin')
             JOIN runner_capabilities cap ON cap.account_id = rn.account_id AND cap.runner_id = rn.id AND $4::text = ANY(cap.capabilities)
             LEFT JOIN runner_settings s ON s.account_id = rn.account_id AND s.runner_id = rn.id
            WHERE o.account_id = $1 AND o.state = 'pending' AND o.attempts < $3 AND o.deadline_at > now()
              AND o.repo_id = ANY(rn.allowed_repo_ids)
              AND (s.runner_id IS NULL OR (s.paused_at IS NULL AND s.draining = false))
            LIMIT 1`,
          [runner.accountId, runner.runnerId, PLANE_MERGE_MAX_ATTEMPTS, PLANE_MERGE_CAPABILITY],
        );
        mergeOrder = waiting.rows.length > 0;
      }
      // D#749 V2a: whether a deploy order waits for THIS runner (the same transaction, one EXISTS; no poll of its own). The eligibility text is the claim route's own
      // (`DEPLOY_ORDER_ELIGIBLE_SQL`), and it joins the runner's latest hello, so a runner without `deploy_order_v1` finds none and is never sent the key.
      let deployOrder = false;
      if (waited <= 0 && message.sandbox_unavailable === undefined && !heldByPerson && pipelineOn) deployOrder = await deployOrderWaiting(client, runner);
      // D#845 ON-8a: whether a machine job waits for THIS runner and it may be offered it (not held, its latest hello's capability, protocol 22, its sandbox engine for a microVM job): `machineJobOffered`, the same rule the pickup applies.
      let machineJob = false;
      let startPending = false;
      if (waited <= 0 && message.sandbox_unavailable === undefined && !heldByPerson) {
        // D#845 ON-16a1: a project removal's stop and delete are issued here, by the machine's own claim, so an offline machine gets them on its first claim back. Only for a runner that may be offered a
        // session stop; in savepoints, and it never fails the claim (machineCleanups.ts).
        if (machineJobOffered("engine_session_stop", "any", await offerOf(client, runner))) await issueDueCleanups(client, deps, runner);
        const offeredIds = await offeredMachineJobs(client, runner);
        machineJob = offeredIds.length > 0;
        // A start job lives 1800 s and the wake safety claim can fall 1800 + 300 s away, so while a start is issued and not yet delivered the answer is capped (see START_PENDING_RETRY_AFTER_SECONDS).
        if (machineJob) startPending = (await client.query("SELECT 1 FROM machine_jobs WHERE id = ANY($1::uuid[]) AND kind = 'engine_session_start' AND state = 'issued' LIMIT 1", [offeredIds])).rows.length > 0;
      }
      // D#845 ON-13c3: the engine session lease, renewed from this claim's inventory and read back (only for a runner that listed `engine_lease_v1`, and only on a database that has it).
      const engineLease = waited <= 0 ? await engineLeaseFor(client, runner.runnerId, message.sandboxes) : null;
      // Forge FA-11b: the digest of the app backends this runner is to run, on every answer, only for a runner that listed `app_backend_v1` (an older runner's replies stay what they were).
      const appBackendDigest = waited <= 0 ? await appBackendDigestFor(client, deps, runner) : null;
      return { waited, pausedFor, heldByPerson, capabilities, mergeOrder, deployOrder, machineJob, startPending, sandboxCommands, machineCommands, engineLease, appBackendDigest };
    }),
  ));
  const wait = gate.waited;
  if (wait > 0) {
    const retryAfter = Math.min(CLAIM_MIN_INTERVAL_SECONDS, Math.max(1, Math.ceil(wait / 1000)));
    const body = ClaimRateLimitedReply.parse({ retry_after: retryAfter });
    return { status: 429, body, headers: { "retry-after": String(retryAfter) } };
  }

  // Every 200 below carries the grant when there is one; the 429 above never does.
  const wakeGrant = wakeGrantFor(wakeKey, runner, gate.capabilities, deps.now?.() ?? new Date());
  const wake = {
    ...(wakeGrant ? { wake: wakeGrant } : {}),
    // Only ever `true`, and only for a runner whose own rows say an order waits for it; the runner then calls plane-merge-claim (no polling of its own).
    ...(gate.mergeOrder ? { merge_order: true as const } : {}),
    // Only ever `true`, and only for a runner whose own rows say a deploy order waits for it; the runner then calls deploy-order-claim.
    ...(gate.deployOrder ? { deploy_order: true as const } : {}),
    // Only ever `true`, and only for a runner that may be offered a waiting machine job; the runner then calls machine-job/claim.
    ...(gate.machineJob ? { machine_job: true as const } : {}),
    // D#587 B-7b: only a runner that listed `sandbox_commands_v1` is ever handed any (the query joins its latest hello); absent when there are none.
    ...(gate.sandboxCommands.length > 0 ? { sandbox_commands: gate.sandboxCommands } : {}),
    // D#845 MC-8a: only a runner that listed `machine_login_v1` is ever handed any; absent when there are none.
    ...(gate.machineCommands.length > 0 ? { machine_commands: gate.machineCommands } : {}),
    // D#845 ON-13c3: only while a lease is held, and only to a runner that listed `engine_lease_v1`.
    ...(gate.engineLease === null ? {} : { engine_lease: gate.engineLease }),
    ...(gate.appBackendDigest === null ? {} : { app_backend_digest: gate.appBackendDigest }),
  };
  // D#6 RUNNER-WAKE R3b: the allow record the wake check requires, written only for a runner this claim just verified in the database and granted.
  if (wakeGrant) await allowRunnerWake(runner, (deps.now?.() ?? new Date()).getTime());

  if (message.sandbox_unavailable !== undefined) {
    const retryAfter = clampRetryAfter(CLAIM_IDLE_RETRY_AFTER_SECONDS, gate.engineLease);
    return { status: 200, body: ClaimReply.parse({ retry_after: retryAfter, ...wake }), headers: { "retry-after": String(retryAfter) } };
  }

  // A runner whose plan has hit its usage limit is offered nothing until the reported reset: the answer is idle, and it tells the runner to ask again
  // when the pause ends (at most an hour from now, the longest an idle answer may say).
  // A runner a person paused or set to drain (D#605 FL-3) is told to ask again in 5 minutes; if a usage pause runs longer, that longer time stands.
  if (gate.pausedFor > 0 || gate.heldByPerson) {
    const retryAfter = clampRetryAfter(Math.min(Math.max(gate.pausedFor, gate.heldByPerson ? PAUSED_RETRY_AFTER_SECONDS : 0), CLAIM_PAUSED_RETRY_AFTER_MAX_SECONDS), gate.engineLease);
    return { status: 200, body: ClaimReply.parse({ retry_after: retryAfter, ...wake }), headers: { "retry-after": String(retryAfter) } };
  }

  const result = await asRunner(() => leases.claimRunnerRun({ accountId: runner.accountId, runnerId: runner.runnerId, pipelineRuns: pipelineOn, ...(message.capacity ? { capacity: message.capacity } : {}) }));
  if (result.kind === "claimed") return { status: 200, body: ClaimReply.parse({ signed_job: result.signedJob, run_id: result.runId, lease_generation: result.leaseGeneration, ...wake }) };
  // D#6 RUNNER-WAKE R3b: a runner given a grant in THIS reply hears of new work from the wake check, so "nothing queued" sends it to the next
  // slot boundary instead of 60 s. Work that is queued but cannot be taken yet (a shorter answer) keeps its short answer, and a runner without
  // a grant (an older one, or no key configured) keeps 60 s.
  // D#845 ON-13c3: while a lease is held the runner is asked back within the lease's reach, whatever the wake grant or the queue said.
  // A pending start must not wait for a wake that may never come: its job lives 1800 s, the safety claim can be 2100 s away, so the answer is capped at 900 s.
  const base = wakeGrant && result.retryAfter >= CLAIM_IDLE_RETRY_AFTER_SECONDS ? wakeSafetyRetryAfterSeconds(runner.runnerId, deps.now?.() ?? new Date()) : result.retryAfter;
  const retryAfter = clampRetryAfter(startPendingRetryAfter(base, gate.startPending), gate.engineLease);
  return { status: 200, body: ClaimReply.parse({ retry_after: retryAfter, ...wake }), headers: { "retry-after": String(retryAfter) } };
}
