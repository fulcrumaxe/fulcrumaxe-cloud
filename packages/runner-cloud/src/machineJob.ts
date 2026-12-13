import {
  APP_BACKEND_JOB_KINDS,
  AppBackendClaimReply,
  CLAIM_IDLE_RETRY_AFTER_SECONDS,
  MACHINE_JOB_CAPABILITY,
  MACHINE_JOB_CLAIM_PATH,
  MACHINE_ONBOARDING_MIN_PROTOCOL,
  MachineJobClaimMessage,
  MachineJobClaimReply,
  SessionJobProgressBody,
  SetupProgressBody,
  SetupProgressReply,
  appBackendJobOffered,
  machineJobOffered,
  machineJobProgressPath,
  setupProgressPath,
  type AppBackendJobKind,
  type MachineJobKind,
  type RunnerOffer,
} from "@fulcrumaxe/runner-protocol";
import type { PoolClient } from "pg";
import { emitSetupChanged } from "@fx/core/src/onboarding/engineTrack.js";
import { markWorkPending } from "@fx/core/src/pendingWork.js";
import { RunnerHttpError, asRunner, parseJsonBody, parseMessage, pgCode, type RunnerCloudDeps, type RunnerHttpRequest, type RunnerHttpResponse } from "./http.js";
import { TWIN_PUBLISH_DEFINERS, TWIN_SYNC_DEFINERS, definersForJob } from "./engineUpdateDefiners.js";
import { reissueRacedSetup } from "./setupReissue.js";
import { verifyRunnerRequest, withRunnerSession } from "./verifyRunnerRequest.js";

/**
 * D#845 ON-8a: how a runner takes a machine job (the work the cloud asks of a person's own machine) and reports on a setup. The jobs are rows (`machine_jobs`), signed when they are issued; nothing here signs.
 * Both routes are verified like every signed runner route (the RFC 9421 signature with a single-use nonce, the strict message), and the runner is the one the signature names.
 *
 *   hint      a claim reply carries `machine_job: true` when a job waits for this runner AND it may be offered it: it is not paused or draining, its latest hello (protocol 22 or later) listed the
 *             kind's capability, and, for a job that needs a microVM, its facts say its engine is one. The rule is `machineJobOffered`, so the hint and the pickup below cannot disagree.
 *   claim     POST /api/runner/machine-job/claim hands over one offered job, once, and nothing while the runner holds a delivered one. A delivered job is never delivered again: it ends, or expires.
 *   progress  POST /api/runner/setup/:setup_id/progress records one step of one job. 404 for a job that is not this runner's for this setup (so for every foreign id), 409 `job_superseded` for an earlier
 *             attempt, 409 `job_not_active` for a job that is not delivered or has ended, 409 `seq_not_increasing` for a number at or below the last. The row's own fence is the definer's (migration 1053).
 *
 *  session   POST /api/runner/machine-job/:job_id/progress (ON-13a0) is the same report for a SESSION job (start, stop, delete), keyed by the job and not by a setup; see `machineJobProgressRun` below.
 *
 * Statuses: 401 (unsigned or wrong runner), 400 (invalid message), 404, 409.
 */
class HeadNotRecorded extends Error {}
const NO_STORE = { "cache-control": "no-store" } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;


/** What `machineJobOffered` needs of this runner: its stored protocol, the capabilities of its latest hello and the sandbox engine of its facts (absent when it sent none). */
export async function offerOf(client: PoolClient, runner: { accountId: string; runnerId: string }): Promise<RunnerOffer> {
  const { rows } = await client.query<{ protocol_version: number | null; capabilities: string[] | null; sandbox_engine: string | null }>(
    `SELECT r.protocol_version, c.capabilities, f.sandbox_engine FROM runners r
       LEFT JOIN runner_capabilities c ON c.account_id = r.account_id AND c.runner_id = r.id
       LEFT JOIN runner_facts f ON f.account_id = r.account_id AND f.runner_id = r.id
      WHERE r.account_id = $1 AND r.id = $2`,
    [runner.accountId, runner.runnerId],
  );
  const row = rows[0];
  const engine = row?.sandbox_engine;
  return { protocol_version: row?.protocol_version ?? 0, capabilities: row?.capabilities ?? [], sandbox_engine: engine === "os_sandbox" || engine === "microvm" ? engine : undefined };
}

/**
 * Bug 16 (D#587 runner v2, 12-08 live e2e): why a start signed for this machine would never be offered to it, or null when it would. The pickup (`offeredMachineJobs`) never hands a runner a job whose capability its latest hello did
 * not list, so such a job sits `issued` until it expires and nobody is told. The same rule (`machineJobOffered`), read at issue time, lets the cloud say so instead. A fixed sentence, never a free-form runner string.
 */
export async function engineStartRefusal(client: PoolClient, runner: { accountId: string; runnerId: string }): Promise<string | null> {
  return startRefusalFor(await offerOf(client, runner));
}

/** The capability a runner must list for an `engine_session_start`: the one name the system start issuer asks the database about (migration 1195). */
export const ENGINE_START_CAPABILITY = MACHINE_JOB_CAPABILITY.engine_session_start;

/** `engineStartRefusal`'s answer from what a look at the runner found. From the person's session that is `offerOf`; from the system start issuer (platform_ops, no table grant) it is the two facts `machine_runner_lists` returns. */
export function startRefusalFor(offer: RunnerOffer): string | null {
  if (machineJobOffered("engine_session_start", "any", offer)) return null;
  // A machine that has said no hello at all (no protocol, no capabilities) has said nothing to judge: the pickup's own rule still decides, and this refusal is only about what a machine DID say.
  if (offer.protocol_version === 0 && offer.capabilities.length === 0) return null;
  if (offer.protocol_version < MACHINE_ONBOARDING_MIN_PROTOCOL) return "the runner on it is out of date; update it and try again";
  // D#587 bug 21 PR4: any machine may hold a session now, so the tier is never the reason given. The cloud only knows the runner did not list the capability; which part the runner lacks (a user scope, the engine supervisor and its sandbox test, a stored model token, or a runner build too old to list a session on a standard machine) is what `fx-runner doctor` prints on the machine, under the closed code `engine_session_unsupported`.
  return "its runner does not offer an engine session yet: it needs a systemd user scope, the engine supervisor with a passing sandbox test and a stored model token, or it needs a newer runner. Run fx-runner doctor on the machine to see which; a fix on the machine is picked up without a restart";
}

/** The same refusal from `machine_runner_lists`' row: the runner's stored protocol and whether its latest hello lists `ENGINE_START_CAPABILITY`. */
export const startRefusalFromLists = (found: { protocol: number; listed: boolean }): string | null =>
  startRefusalFor({ protocol_version: found.protocol, capabilities: found.listed ? [ENGINE_START_CAPABILITY] : [], sandbox_engine: undefined });

/** The ids of the jobs waiting for this runner that it may be offered, oldest first. None for a runner a person paused or set to drain. Read in the caller's runner session. */
export async function offeredMachineJobs(client: PoolClient, runner: { accountId: string; runnerId: string }): Promise<string[]> {
  const held = await client.query<{ held: boolean }>("SELECT (paused_at IS NOT NULL OR draining) AS held FROM runner_settings WHERE runner_id = $1", [runner.runnerId]);
  if (held.rows[0]?.held === true) return [];
  const pending = await client.query<{ o_id: string; o_kind: MachineJobKind | AppBackendJobKind; o_requires_engine: "microvm" | "any" }>("SELECT o_id, o_kind, o_requires_engine FROM machine_job_pending()");
  if (pending.rows.length === 0) return [];
  const offer = await offerOf(client, runner);
  const offered: string[] = [];
  for (const job of pending.rows) {
    if ((APP_BACKEND_JOB_KINDS as readonly string[]).includes(job.o_kind)) {
      // Forge FA-11a: an app backend job needs the capability AND the cloud's own isolation check, derived now from the machine's reported engine and the placements (never stored), and for a start that the job is still the install's current one.
      if (appBackendJobOffered(offer) && (await client.query<{ ok: boolean }>("SELECT app_backend_offerable($1::uuid) AS ok", [job.o_id])).rows[0]?.ok === true) offered.push(job.o_id);
    } else if (machineJobOffered(job.o_kind as MachineJobKind, job.o_requires_engine, offer)) offered.push(job.o_id);
  }
  return offered;
}

export async function machineJobClaimRun(deps: RunnerCloudDeps, req: RunnerHttpRequest): Promise<RunnerHttpResponse> {
  const runner = await verifyRunnerRequest(deps, MACHINE_JOB_CLAIM_PATH, req, { replay: "once" });
  parseMessage(MachineJobClaimMessage, parseJsonBody(req));
  const signed = await asRunner(() =>
    withRunnerSession(deps.appUserPool, runner, async (client) => {
      for (const id of await offeredMachineJobs(client, runner)) {
        const { rows } = await client.query<{ job: unknown }>("SELECT machine_job_deliver($1::uuid) AS job", [id]);
        if (rows[0]?.job) return rows[0].job;
      }
      return null;
    }),
  );
  if (signed === null) return { status: 200, body: MachineJobClaimReply.parse({ retry_after: CLAIM_IDLE_RETRY_AFTER_SECONDS }), headers: { ...NO_STORE, "retry-after": String(CLAIM_IDLE_RETRY_AFTER_SECONDS) } };
  const isApp = (APP_BACKEND_JOB_KINDS as readonly string[]).includes((signed as { job?: { kind?: string } }).job?.kind ?? "");
  return { status: 200, body: (isApp ? AppBackendClaimReply : MachineJobClaimReply).parse({ signed_job: signed }), headers: NO_STORE };
}

export async function setupProgressRun(deps: RunnerCloudDeps, req: RunnerHttpRequest, setupId: string): Promise<RunnerHttpResponse> {
  const runner = await verifyRunnerRequest(deps, setupProgressPath(setupId), req, { replay: "once" });
  // After the signature, not before: an unsigned caller must not learn from a 404 which ids are well formed.
  if (!UUID.test(setupId)) throw new RunnerHttpError(404, "not_found", "no such setup");
  const body = parseMessage(SetupProgressBody, parseJsonBody(req));
  // D#845 Ruling 73: the push step's `ok` is the report that carries the pushed commit; without it the cloud has no record of what the repository now holds.
  if (body.sub_step === "push" && body.state === "ok" && body.head_sha === undefined) throw new RunnerHttpError(400, "invalid_message", "the message does not match the protocol");
  const result = await asRunner(async () => {
    try {
      return await withRunnerSession(deps.appUserPool, runner, async (client) => {
        const definers = await definersForJob(client, runner.accountId, setupId.toLowerCase(), body.job_id);
        // FU-413: a refused twin publish names the rule files it found changed. They are recorded first, in this report's transaction, while the job is still live (the failed step below ends it and refuses the twin).
        if (body.rule_change !== undefined) {
          if (definers !== TWIN_PUBLISH_DEFINERS) throw new RunnerHttpError(400, "invalid_message", "the message does not match the protocol");
          const recorded = (await client.query<{ r: string }>("SELECT twin_publish_rule_change_record($1::uuid, $2::uuid, $3::jsonb) AS r", [setupId.toLowerCase(), body.job_id, JSON.stringify(body.rule_change)])).rows[0]?.r;
          if (recorded === "invalid") throw new RunnerHttpError(400, "invalid_message", "the message does not match the protocol");
        }
        // D#845 TR-8: a direct twin sync's warning is recorded the same way, in this report's transaction and before the push ends the job.
        if (body.warning !== undefined) {
          if (definers !== TWIN_SYNC_DEFINERS) throw new RunnerHttpError(400, "invalid_message", "the message does not match the protocol");
          const warned = (await client.query<{ r: string }>("SELECT twin_sync_warning_record($1::uuid, $2::uuid, $3) AS r", [setupId.toLowerCase(), body.job_id, body.warning])).rows[0]?.r;
          if (warned === "invalid") throw new RunnerHttpError(400, "invalid_message", "the message does not match the protocol");
        }
        const { rows } = await client.query<{ o_result: string; o_repo_id: string | null }>(definers.progress, [
          setupId.toLowerCase(), body.job_id, body.seq, body.sub_step, body.state, body.failure_code ?? null, body.failure_reason ?? null,
        ]);
        const row = rows[0];
        if (row?.o_result === "ok" && body.head_sha !== undefined) {
          // in the report's own transaction: a head that cannot be recorded undoes the report
          const stored = (await client.query<{ ok: boolean }>(definers.head, [setupId.toLowerCase(), body.job_id, body.head_sha])).rows[0]?.ok;
          if (stored !== true) throw new HeadNotRecorded();
        }
        if (row?.o_result === "ok" && row.o_repo_id) await emitSetupChanged(client, { accountId: runner.accountId, setupId: setupId.toLowerCase(), repoId: row.o_repo_id });
        return row?.o_result ?? "not_found";
      });
    } catch (error) {
      if (error instanceof HeadNotRecorded) throw new RunnerHttpError(409, "head_not_recorded", "the pushed commit could not be recorded for this job");
      // A reason or a topic the table's own rules refuse (a shape the schema allows but the column does not): a bad report, not a server fault.
      if (pgCode(error) === "23514" || pgCode(error) === "22023") throw new RunnerHttpError(400, "invalid_message", "the message does not match the protocol");
      throw error;
    }
  });
  // A direct-mode job that lost the race for the default branch is replaced by the same setup in PR mode; when that cannot be done it stays failed for a person's Retry.
  if (result === "ok" && body.state === "failed" && body.failure_code === "direct_raced") await reissueRacedSetup(deps, runner, setupId.toLowerCase(), body.job_id);
  // D#845 ON-8f2a: the pushed commit is recorded, so the install pull request is due; the reconcile job is the backstop (a lost marker only costs the backstop).
  if (result === "ok" && body.sub_step === "push" && body.state === "ok") {
    void markWorkPending("reconcile");
    // D#845 Ruling 122: the person's next screen waits on this pull request, so it is opened right after this answer, through the same claim and completion; the marker above stays the backstop.
    try {
      deps.afterSetupPush?.(setupId.toLowerCase());
    } catch {
      // fx-swallow-ok: the hand-off is best effort and the marker above is the backstop; one coded log line, and the recorded report is still answered
      (deps.log ?? console.warn)(JSON.stringify({ event: "runner.setup_push_handoff_failed", code: "hook_threw" }));
    }
  }
  if (result === "ok") return { status: 200, body: SetupProgressReply.parse({ recorded: true }), headers: NO_STORE };
  if (result === "superseded") throw new RunnerHttpError(409, "job_superseded", "a later attempt replaced this job");
  if (result === "not_active") throw new RunnerHttpError(409, "job_not_active", "this job is not running");
  if (result === "seq") throw new RunnerHttpError(409, "seq_not_increasing", "the sequence number is not above the last one");
  throw new RunnerHttpError(404, "not_found", "no such job");
}

/**
 * D#845 ON-13a0: POST /api/runner/machine-job/:job_id/progress. The runner reports one step of a SESSION job (`engine_session_start`, `_stop`, `_delete`), keyed by the signed `job_id` in the path. Same door, same
 * signature and single-use nonce, same replies as the setup route: 200 `{recorded: true}`, 404 `not_found` (a job that is not this runner's, a setup job, any id that is not a job), 409 `job_not_active`, 409
 * `seq_not_increasing`, 400 for a body outside `SessionJobProgressBody` or one the definer refuses for its kind (a step the kind does not have, a start mode on the wrong step or kind). The fence and the write are the
 * definer's `machine_job_progress_record` (migration 1066). There is no superseded reply: a superseded job is simply not active.
 */
export async function machineJobProgressRun(deps: RunnerCloudDeps, req: RunnerHttpRequest, jobId: string): Promise<RunnerHttpResponse> {
  const runner = await verifyRunnerRequest(deps, machineJobProgressPath(jobId), req, { replay: "once" });
  // After the signature, not before: an unsigned caller must not learn from a 404 which ids are well formed.
  if (!UUID.test(jobId)) throw new RunnerHttpError(404, "not_found", "no such job");
  const body = parseMessage(SessionJobProgressBody, parseJsonBody(req));
  const result = await asRunner(async () => {
    try {
      return await withRunnerSession(deps.appUserPool, runner, async (client) => {
        const { rows } = await client.query<{ o_result: string }>("SELECT o_result FROM machine_job_progress_record($1::uuid, $2, $3, $4, $5, $6, $7)", [
          jobId.toLowerCase(), body.seq, body.step, body.state, body.failure_code ?? null, body.failure_reason ?? null, body.start_mode ?? null,
        ]);
        return rows[0]?.o_result ?? "not_found";
      });
    } catch (error) {
      // A shape the schema allows but the kind or the column does not (a step of another kind, a start mode on a stop): a bad report, not a server fault.
      if (pgCode(error) === "23514" || pgCode(error) === "22023") throw new RunnerHttpError(400, "invalid_message", "the message does not match the protocol");
      throw error;
    }
  });
  if (result === "ok") return { status: 200, body: SetupProgressReply.parse({ recorded: true }), headers: NO_STORE };
  if (result === "not_active") throw new RunnerHttpError(409, "job_not_active", "this job is not running");
  if (result === "seq") throw new RunnerHttpError(409, "seq_not_increasing", "the sequence number is not above the last one");
  throw new RunnerHttpError(404, "not_found", "no such job");
}
