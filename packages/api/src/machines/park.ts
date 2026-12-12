import type { PoolClient } from "pg";
import { ACCOUNT_LABEL, HetznerError, MachineProviderError, createHetznerProvider, type HetznerClient } from "@fx/hetzner";
import { RunnerHttpError, issueEngineSessionStart, issueEngineSessionStopWhile, revokeProvisioningToken, revokeRunner, type RunnerCloudDeps } from "@fx/runner-cloud";
import { withTenant } from "@fx/db/src/withTenant.js";
import { clearEngineHalt, setEngineHalt } from "@fx/db/src/engineHalt.js";
import { writeEngineAudit } from "@fx/db/src/engineAudit.js";
import { LIVE_WITHIN_S } from "@fx/core/src/engine/panels.js";
import { hostStoppedOf } from "@fx/core/src/engine/sessionFacts.js";
import { markRunnerWork } from "@fx/core/src/pendingWork.js";
import { reportError } from "@fx/telemetry";
import { ApiError } from "../errors.js";
import { requireCredential, revokeQuietly, runnerDeps } from "./lifecycle.js";
import { machineServerDeps, withHetznerClient, withHetznerServerClient, type ServerCtx } from "./servers.js";

/**
 * D#845 MC-6a1: park a managed server. Stopping the engine and stopping the server's billing is one act: the engine stops at a safe point, the server is powered off, a snapshot is taken and checked, the runner's key is revoked, and
 * only then is the server deleted. It is a durable job (`machine_park_jobs`, one unfinished row per server) that a queued worker walks one look at a time (`advancePark`, called by the Workflow). The step is written BEFORE its side effect and
 * every step is safe to repeat, so a worker killed anywhere resumes at the step it was on. Nothing here is billed by us: the snapshot is the person's, in their own Hetzner project.
 *
 * On any failure the server stays: the job records the failed step and a neutral code, the row reads `park_failed`, and Retry resumes at that step. Cancel is allowed only before `revoking` (after it the runner's key is gone): it powers the
 * server back on, clears the halts this job raised, sends the engine its start again and deletes any snapshot of this park. The server is deleted only while the job holds a verified snapshot (`deleting` refuses without one).
 */
type Step = "pausing" | "powering_off" | "snapshotting" | "verifying" | "revoking" | "deleting" | "pruning" | "parked";
/** The waits (seconds): the engine's own stop, then a halt; the ACPI shutdown, then the hard power-off; a snapshot that has not become available. */
export const PARK_WAITS = { stop: 10 * 60, halt: 5 * 60, shutdown: 120, poweroff: 60, action: 120, snapshot: 20 * 60, delete: 10 * 60, power_on: 5 * 60 } as const;
const CANCELLABLE = ["pausing", "powering_off", "snapshotting", "verifying"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Tests only: `afterRead` is called right after a look read its job, before it acts, so a Cancel can land in that gap; `beforeMove` is called after a step's side effect and before its move is written, so a throw there is a worker killed at that point. */
export const parkHooks: { beforeMove?: (step: Step) => void | Promise<void>; afterRead?: (step: Step) => void | Promise<void>; afterHold?: () => void | Promise<void> } = {};

interface Job {
  id: string; step: Step; substep: "stop" | "halt" | "shutdown" | "poweroff" | null; step_at: string; step_age: number; cancel_age: number; failed_step: Step | null; park_id: string; snapshot_image_id: string | null;
  prior_status: string; halted_repos: string[]; cancel: boolean; server_id: string; provider_server_id: string | null; runner_id: string | null; provisioning_token_id: string | null; keep: number;
}
type Result = { next: Step } | { wait: number } | { fail: string } | { done: true } | { next: Step; snapshot: { image: string; bytes: number } };
export interface Look { final: boolean; step: string; delaySeconds: number }

const tenant = <T>(ctx: ServerCtx, f: (c: PoolClient) => Promise<T>): Promise<T> => withTenant(ctx.pool, ctx.principal.accountId, ctx.principal.userId, f);
const acct = (ctx: ServerCtx): string => ctx.principal.accountId;

/** The job is named by the run, not found by the server: a run of an older job (a cancelled park) can never pick up a newer park of the same server. */
async function readJob(ctx: ServerCtx, serverId: string, jobId: string): Promise<Job | undefined> {
  return (await tenant(ctx, async (c) => (await c.query<Job>(
    `SELECT j.id, j.step, j.substep, j.step_at::text AS step_at, extract(epoch FROM now() - j.step_at)::float8 AS step_age, COALESCE(extract(epoch FROM now() - j.cancel_requested_at), 0)::float8 AS cancel_age, j.failed_step, j.park_id, j.snapshot_image_id, j.prior_status, j.halted_repos::text[] AS halted_repos,
            (j.cancel_requested_at IS NOT NULL) AS cancel, j.server_id, s.provider_server_id, s.runner_id, s.provisioning_token_id, s.snapshots_to_keep AS keep
       FROM machine_park_jobs j JOIN managed_servers s ON s.account_id = j.account_id AND s.id = j.server_id
      WHERE j.account_id = $1 AND j.server_id = $2 AND j.id = $3 AND j.direction = 'park' AND j.finished_at IS NULL`, [acct(ctx), serverId, jobId])).rows[0]));
}
const placed = (ctx: ServerCtx, j: Job): Promise<string[]> => j.runner_id === null ? Promise.resolve([]) : tenant(ctx, async (c) => (await c.query<{ repo_id: string }>(
  "SELECT repo_id FROM project_placements WHERE account_id = $1 AND runner_id = $2 ORDER BY repo_id", [acct(ctx), j.runner_id])).rows.map((r) => r.repo_id));
/** Moves the job to its next step, only from the step this look saw and only while no Cancel has been asked (the one rule that keeps Cancel and the move to `revoking` from both winning). */
async function move(ctx: ServerCtx, j: Job, to: Step, snap?: { image: string; bytes: number }): Promise<boolean> {
  return tenant(ctx, async (c) => {
    const r = await c.query(
      `UPDATE machine_park_jobs SET step = $4, substep = NULL, step_at = now(), snapshot_image_id = COALESCE($5, snapshot_image_id), snapshot_size_bytes = COALESCE($6::bigint, snapshot_size_bytes)
        WHERE account_id = $1 AND id = $2 AND step = $3 AND failed_step IS NULL AND cancel_requested_at IS NULL AND finished_at IS NULL`, [acct(ctx), j.id, j.step, to, snap?.image ?? null, snap?.bytes ?? null]);
    if (r.rowCount === 1 && snap) await c.query("INSERT INTO machine_snapshots (account_id, server_id, park_id, provider_image_id, size_bytes) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING", [acct(ctx), j.server_id, j.park_id, snap.image, snap.bytes]);
    return r.rowCount === 1;
  });
}
/**
 * Writes where inside a step the worker is, before the side effect that sub-step names. It is a compare-and-set on the sub-step this look read: false means the job was cancelled, finished or moved by another run, and the look
 * must do nothing more (every side effect below waits for a true).
 */
const sub = async (ctx: ServerCtx, j: Job, name: NonNullable<Job["substep"]>): Promise<boolean> =>
  (await tenant(ctx, (c) => c.query(
    "UPDATE machine_park_jobs SET substep = $4, step_at = now() WHERE account_id = $1 AND id = $2 AND step = $3 AND substep IS NOT DISTINCT FROM $5 AND failed_step IS NULL AND cancel_requested_at IS NULL AND finished_at IS NULL", [acct(ctx), j.id, j.step, name, j.substep]))).rowCount === 1;
/** Whether this job is still the live, uncancelled one at this look's step: the check a side effect that has no sub-step makes straight before it. */
const holds = async (ctx: ServerCtx, j: Job): Promise<boolean> =>
  (await tenant(ctx, (c) => c.query(
    "SELECT 1 FROM machine_park_jobs WHERE account_id = $1 AND id = $2 AND step = $3 AND failed_step IS NULL AND cancel_requested_at IS NULL AND finished_at IS NULL", [acct(ctx), j.id, j.step]))).rowCount === 1;
/**
 * The same check as `holds`, inside the transaction that then issues the stop, with the job row held FOR SHARE until that transaction commits: a Cancel (which updates the row) waits for the stop to be written, or finds it never was.
 * Without the lock the job could be cancelled between the check and the stop, and the stop would land after the Cancel's own start.
 */
const holdsFor = (ctx: ServerCtx, j: Job) => async (c: PoolClient): Promise<boolean> => {
  const open = await c.query("SELECT 1 FROM machine_park_jobs WHERE account_id = $1 AND id = $2 AND step = $3 AND failed_step IS NULL AND cancel_requested_at IS NULL AND finished_at IS NULL FOR SHARE", [acct(ctx), j.id, j.step]);
  if (open.rowCount !== 1) return false;
  if (process.env.NODE_ENV === "test") await parkHooks.afterHold?.();
  return true;
};
/** A look that wrote a sub-step, or lost the job (cancelled, finished or moved), does nothing more and looks again at once. */
const again: Result = { wait: 0 };
const onServer = <T>(ctx: ServerCtx, j: Job, f: (c: HetznerClient, id: number) => Promise<T>): Promise<T> =>
  j.provider_server_id === null ? Promise.reject(new ApiError(409, "server_gone", "the server is not at Hetzner")) : withHetznerServerClient(ctx, j.provider_server_id, (c) => f(c, Number(j.provider_server_id)));

/**
 * How long the runner may be silent before a host's own last word stops counting. Which session a live idle host's traffic lands in depends on the mode: an unwatched runner in watch mode sends the engine session only the always-on kinds
 * (`host_started`, `host_stopped`, `host_resumed`, `tick_ended`, agent events) and a `slim_status` to the bridge session every 300 s; a WATCHED one spools `host_heartbeat` and `engine_heartbeat` into a DETAIL session (and its
 * accepted uploads then keep a `bridge_heartbeat` from being due at all); a non-watch or older runner sends everything to the engine session. So no one session kind is the sign of life. This is three slim periods, and a dead runner is not waited on.
 */
const HOST_HEARD_WITHIN_S = 900;
/**
 * BUG 83: whether the engine of a placed repo is running on this server now: its sandbox is up, or the host's own newest word for the repo (`host_started` or `host_heartbeat`; `host_resumed` counts as stopped) is not "stopped" (`hostStoppedOf`) and the
 * runner was heard for the repo within `HOST_HEARD_WITHIN_S`. "Heard" is a session of ANY kind (engine, detail or bridge) for this repo and runner whose `last_heard_at` is that recent: the ingest function stamps it on every accepted batch
 * except one made only of `bridge_refused`/`bridge_recovered` (the runner saying it did NOT bridge), and the bridge session's `slim_status` and `bridge_heartbeat` are such batches, so they need no row check of their own. Nothing else can
 * acknowledge a stop or apply a halt, so a repo with no host word (or a stopped one) has nothing to pause: waiting for an answer only a running engine sends is what held Stop for ten minutes and then failed it.
 */
async function engineRunning(ctx: ServerCtx, j: Job, repo: string): Promise<boolean> {
  return tenant(ctx, async (c) => {
    const r = (await c.query(
      `SELECT EXISTS (SELECT 1 FROM engine_session_sandboxes e WHERE e.account_id = $1 AND e.repo_id = $2 AND e.state IN ('creating', 'running')) AS sandbox_up,
              EXISTS (SELECT 1 FROM engine_sessions x WHERE x.account_id = $1 AND x.repo_id = $2 AND x.runner_id = $3 AND x.last_heard_at > now() - make_interval(secs => $4)) AS heard,
              (SELECT v.kind FROM engine_events v JOIN engine_sessions vs ON vs.id = v.session_id AND vs.account_id = v.account_id
                WHERE vs.account_id = $1 AND vs.repo_id = $2 AND v.kind IN ('host_started', 'host_heartbeat', 'host_stopped', 'host_resumed')
                ORDER BY v.received_at DESC, v.seq DESC LIMIT 1) AS host_kind`,
      [acct(ctx), repo, j.runner_id, HOST_HEARD_WITHIN_S])).rows[0] as { sandbox_up: boolean; heard: boolean; host_kind: string | null } | undefined;
    if (r === undefined) return false;
    return r.sandbox_up || (r.host_kind !== null && !hostStoppedOf(r.host_kind) && r.heard);
  });
}
/** The placed repos that have an engine to pause: the others are skipped at once, every look (an engine that stopped on its own since the last look needs no answer either). */
async function toPause(ctx: ServerCtx, j: Job): Promise<string[]> {
  const out: string[] = [];
  for (const repo of await placed(ctx, j)) if (await engineRunning(ctx, j, repo)) out.push(repo);
  return out;
}

async function pausing(ctx: ServerCtx, deps: RunnerCloudDeps, j: Job): Promise<Result> {
  const repos = await toPause(ctx, j);
  if (j.substep === null) {
    await sub(ctx, j, "stop");
    return again;
  }
  if (j.substep === "stop") {
    let all = true, failed = false;
    for (const repo of repos) {
      const s = (await tenant(ctx, async (c) => (await c.query<{ state: string }>(
        `SELECT state FROM machine_jobs WHERE account_id = $1 AND repo_id = $2 AND kind = 'engine_session_stop' AND stop_reason = 'park' AND issued_at >= $3::timestamptz ORDER BY issued_at DESC LIMIT 1`, [acct(ctx), repo, j.step_at])).rows[0]))?.state;
      if (s === "done") continue;
      all = false;
      if (s === undefined) {
        if ((await issueEngineSessionStopWhile(deps, ctx.principal, repo, "park", holdsFor(ctx, j))) === null) return again;
      }
      else if (s !== "issued" && s !== "delivered") failed = true;
    }
    if (all) return { next: "powering_off" };
    if (!failed && j.step_age <= PARK_WAITS.stop) return { wait: 10 };
    await sub(ctx, j, "halt");
    return again;
  }
  // The engine did not stop in time: the halt (a person's own control, raised as the person who clicked Stop) makes the runner kill it and report `survivors`.
  let applied = true;
  for (const repo of repos) {
    const epoch = await tenant(ctx, async (c) => {
      // The job row is held shared for this transaction, so a Cancel waits for the halt to be written (and its repo listed) or finds it never raised: a halt cannot outlive a cancelled job.
      const open = await c.query("SELECT 1 FROM machine_park_jobs WHERE account_id = $1 AND id = $2 AND step = 'pausing' AND failed_step IS NULL AND cancel_requested_at IS NULL AND finished_at IS NULL FOR SHARE", [acct(ctx), j.id]);
      if (open.rowCount !== 1) return null;
      const h = await setEngineHalt(c, repo);
      if (h.newly_halted) {
        await writeEngineAudit(c, "engine_halt.set", { repo_id: repo, halt_epoch: h.halt_epoch });
        await c.query("UPDATE machine_park_jobs SET halted_repos = array_append(halted_repos, $3::uuid) WHERE account_id = $1 AND id = $2 AND finished_at IS NULL AND cancel_requested_at IS NULL AND NOT ($3::uuid = ANY (halted_repos))", [acct(ctx), j.id, repo]);
      }
      return h.halt_epoch;
    });
    if (epoch === null) return again;
    void markRunnerWork(acct(ctx));
    applied &&= (await tenant(ctx, async (c) => (await c.query(
      `SELECT 1 FROM engine_events ev JOIN engine_sessions es ON es.account_id = ev.account_id AND es.id = ev.session_id
        WHERE ev.account_id = $1 AND es.repo_id = $2 AND ev.kind = 'halt_applied' AND (ev.body->>'halt_epoch')::int >= $3 AND (ev.body->>'survivors')::int = 0 LIMIT 1`, [acct(ctx), repo, epoch])).rowCount)) === 1;
  }
  if (applied) return { next: "powering_off" };
  return j.step_age > PARK_WAITS.halt ? { fail: "halt_not_applied" } : { wait: 10 };
}

/** Ruling 59: an ACPI shutdown (a clean disk), up to 120 s for `off`, then the power-off; the job fails here, with the server left as it is, when neither works. */
async function poweringOff(ctx: ServerCtx, j: Job): Promise<Result> {
  const server = await onServer(ctx, j, (c, id) => c.getServer(id).catch((e: unknown) => { if (e instanceof HetznerError && e.code === "not_found") return null; throw e; }));
  if (server === null) return { fail: "server_gone" };
  if (server.status === "off") return { next: "snapshotting" };
  if (j.substep === null) {
    if (!(await sub(ctx, j, "shutdown"))) return again;
    await onServer(ctx, j, (c, id) => c.shutdownServer(id));
    return { wait: 5 };
  }
  if (j.substep === "shutdown" && j.step_age > PARK_WAITS.shutdown) {
    if (!(await sub(ctx, j, "poweroff"))) return again;
    await onServer(ctx, j, (c, id) => c.powerOffServer(id));
    return { wait: 5 };
  }
  return j.substep === "poweroff" && j.step_age > PARK_WAITS.poweroff ? { fail: "power_off_failed" } : { wait: 5 };
}

async function snapshotting(ctx: ServerCtx, j: Job): Promise<Result> {
  if (!(await holds(ctx, j))) return again;
  // One snapshot per park id: the provider finds the one a lost answer or a killed worker already made by its `fx-park-id` label instead of making a second.
  await onServer(ctx, j, async (c, id) => {
    const p = createHetznerProvider(c);
    const made = await p.createSnapshot(String(id), { key: j.park_id, keyLabel: "fx-park-id", description: `fulcrumaxe park ${j.server_id}`, labels: { "fx-server-id": j.server_id, [ACCOUNT_LABEL]: acct(ctx) } });
    // The one place the park polls: the create action, within a bound. A resumed look finds the snapshot by its label and has no action to wait on; what the action ended with is read from the image itself in `verifying`.
    if (made.actionId !== null) await p.waitForAction(made.actionId, { timeoutMs: PARK_WAITS.action * 1000, intervalMs: 2000 }).catch((e: unknown) => reportError(e, { stage: "machine_park.snapshot_action", route: "machine_park" }));
  });
  return { next: "verifying" };
}

/** The image is available, not empty, carries this park's labels and was taken from this server. Only then is it stored, and the job may reach `revoking`. */
async function verifying(ctx: ServerCtx, j: Job): Promise<Result> {
  const image = (await withHetznerClient(ctx, (c) => createHetznerProvider(c).listSnapshots(`fx-park-id=${j.park_id}`))).find((s) => s.labels["fx-park-id"] === j.park_id);
  if (image === undefined) return { fail: "snapshot_missing" };
  if (image.status === "unavailable") return { fail: "snapshot_unavailable" };
  if (image.status !== "available") return j.step_age > PARK_WAITS.snapshot ? { fail: "snapshot_not_ready" } : { wait: 10 };
  if (image.sizeGb === null || !(image.sizeGb > 0)) return { fail: "snapshot_empty" };
  if (image.labels["fx-server-id"] !== j.server_id || image.machineId !== j.provider_server_id) return { fail: "snapshot_mismatch" };
  return { next: "revoking", snapshot: { image: image.id, bytes: Math.max(1, Math.round(image.sizeGb * 1e9)) } };
}

/** The runner's key and the provisioning token die before the server does, so a leftover copy of the snapshot cannot act as the runner. */
async function revoking(ctx: ServerCtx, j: Job): Promise<Result> {
  const d = runnerDeps(ctx);
  if (j.runner_id !== null) await revokeQuietly(() => revokeRunner(d, ctx.principal, j.runner_id!));
  if (j.provisioning_token_id !== null) await revokeQuietly(() => revokeProvisioningToken(d, ctx.principal, j.provisioning_token_id!));
  return { next: "deleting" };
}

async function deleting(ctx: ServerCtx, j: Job): Promise<Result> {
  if (j.snapshot_image_id === null) return { fail: "no_verified_snapshot" };
  const out = await onServer(ctx, j, async (c, id) => {
    const s = await c.getServer(id).catch((e: unknown) => { if (e instanceof HetznerError && e.code === "not_found") return null; throw e; });
    if (s === null) return "gone" as const;
    if (s.status !== "deleting") {
      // The image `verifying` saw may have been removed in Hetzner's console since: it is looked at once more straight before the server goes.
      const image = await createHetznerProvider(c).getSnapshot(j.snapshot_image_id!);
      if (image === null || image.status !== "available") return "no_snapshot" as const;
      await c.deleteServer(id);
    }
    return "waiting" as const;
  });
  if (out === "gone") return { next: "pruning" };
  if (out === "no_snapshot") return { fail: "snapshot_missing" };
  return j.step_age > PARK_WAITS.delete ? { fail: "delete_timed_out" } : { wait: 5 };
}

/** Older snapshots over the retention count, oldest first. Only an image this machine's own rows hold, and that still carries this machine's label, is deleted. A failure here never fails the park. */
async function pruning(ctx: ServerCtx, j: Job): Promise<Result> {
  try {
    const old = await tenant(ctx, async (c) => (await c.query<{ id: string; provider_image_id: string }>(
      "SELECT id, provider_image_id FROM machine_snapshots WHERE account_id = $1 AND server_id = $2 AND deleted_at IS NULL ORDER BY created_at DESC, id DESC OFFSET $3", [acct(ctx), j.server_id, j.keep])).rows);
    await withHetznerClient(ctx, async (c) => {
      const p = createHetznerProvider(c);
      for (const row of old.reverse()) {
        const image = await p.getSnapshot(row.provider_image_id);
        if (image !== null && image.labels["fx-server-id"] !== j.server_id) continue;
        if (image !== null) await p.deleteSnapshot(row.provider_image_id);
        await tenant(ctx, (t) => t.query("UPDATE machine_snapshots SET deleted_at = now() WHERE account_id = $1 AND id = $2", [acct(ctx), row.id]));
      }
    });
  } catch (e) {
    reportError(e, { stage: "machine_park.prune", route: "machine_park" }); // the next park prunes again
  }
  return { next: "parked" };
}

/** The server is gone and its snapshot is safe: the row says `parked`, the address is dropped, the provider id is kept as `parked_from_server_id`, and the halts this job raised are lifted. */
async function parked(ctx: ServerCtx, j: Job): Promise<Result> {
  await tenant(ctx, async (c) => {
    const fin = await c.query("UPDATE machine_park_jobs SET outcome = 'parked', finished_at = now() WHERE account_id = $1 AND id = $2 AND step = 'parked' AND finished_at IS NULL", [acct(ctx), j.id]);
    if (fin.rowCount !== 1) return;
    await c.query(
      `UPDATE managed_servers SET status = 'parked', status_at = now(), public_ipv4 = NULL, parked_from_server_id = COALESCE(provider_server_id, parked_from_server_id), provider_server_id = NULL, failure_code = NULL
        WHERE account_id = $1 AND id = $2 AND status = 'parking'`, [acct(ctx), j.server_id]);
    for (const repo of j.halted_repos) if ((await clearEngineHalt(c, repo)).newly_cleared) await writeEngineAudit(c, "engine_halt.cleared", { repo_id: repo });
    await c.query("SELECT audit_write('machine.park_completed', $1::jsonb)", [JSON.stringify({ server_id: j.server_id, park_id: j.park_id })]);
  });
  return { done: true };
}

const RUN: Record<Step, (ctx: ServerCtx, deps: RunnerCloudDeps, j: Job) => Promise<Result>> = {
  pausing, powering_off: (c, _d, j) => poweringOff(c, j), snapshotting: (c, _d, j) => snapshotting(c, j), verifying: (c, _d, j) => verifying(c, j), revoking: (c, _d, j) => revoking(c, j),
  deleting: (c, _d, j) => deleting(c, j), pruning: (c, _d, j) => pruning(c, j), parked: (c, _d, j) => parked(c, j),
};

/** The neutral word for a failure: a closed code, never a provider's text, a request body or an id. */
function codeOf(e: unknown): string {
  if (e instanceof HetznerError) return `hetzner_${e.code}`;
  if (e instanceof MachineProviderError) return `provider_${e.code}`;
  if (e instanceof ApiError || e instanceof RunnerHttpError) return e.code;
  reportError(e, { stage: "machine_park.step", route: "machine_park" });
  return "park_step_failed";
}
async function fail(ctx: ServerCtx, j: Job, code: string): Promise<Look> {
  await tenant(ctx, async (c) => {
    const r = await c.query("UPDATE machine_park_jobs SET failed_step = $3, failure_code = $4 WHERE account_id = $1 AND id = $2 AND failed_step IS NULL AND finished_at IS NULL", [acct(ctx), j.id, j.step, code]);
    if (r.rowCount !== 1) return;
    await c.query("UPDATE managed_servers SET status = 'park_failed', status_at = now(), failure_code = $3 WHERE account_id = $1 AND id = $2 AND status = 'parking'", [acct(ctx), j.server_id, code]);
    await c.query("SELECT audit_write('machine.park_failed', $1::jsonb)", [JSON.stringify({ server_id: j.server_id, step: j.step, code })]);
  });
  return { final: true, step: j.step, delaySeconds: 0 };
}

/**
 * Cancel, run by the worker, one look at a time. The server is powered on again and the look waits (within `power_on`) until it reads `running`: an ACPI shutdown that was issued may still land on a server that reads `running` now,
 * so a server is also given the shutdown's own window to settle. Then this park's snapshots are deleted, the halts are lifted, the row goes back to what it was, and only then is the engine sent its start (the start is refused
 * while the row reads `parking`). A look that cannot settle the server fails with `power_on_timeout`; Cancel again tries again.
 */
async function unwind(ctx: ServerCtx, deps: RunnerCloudDeps, j: Job): Promise<Look> {
  if (j.provider_server_id !== null) {
    // An off or a power-off that was asked for may still land on a server that reads `running` now: it gets the window of the shutdown and the power-off to settle first.
    const settling = j.step === "powering_off" && j.substep !== null && j.step_age < PARK_WAITS.shutdown + PARK_WAITS.poweroff;
    const up = await onServer(ctx, j, async (c, id) => {
      const s = await c.getServer(id);
      if (s.status === "off") {
        await c.powerOnServer(id);
        return "powered_on" as const;
      }
      return s.status === "running" && !settling ? ("running" as const) : ("waiting" as const);
    });
    if (up === "powered_on") await tenant(ctx, (c) => c.query("UPDATE machine_park_jobs SET substep = NULL WHERE account_id = $1 AND id = $2 AND finished_at IS NULL", [acct(ctx), j.id])); // the shutdown has landed and is undone: nothing is left to settle
    if (up !== "running") {
      if (j.cancel_age > PARK_WAITS.power_on) throw new ApiError(409, "power_on_timeout", "The server did not come back on");
      return { final: false, step: j.step, delaySeconds: 5 };
    }
    await withHetznerClient(ctx, async (c) => {
      const p = createHetznerProvider(c);
      for (const s of await p.listSnapshots(`fx-park-id=${j.park_id}`)) if (s.labels["fx-server-id"] === j.server_id) await p.deleteSnapshot(s.id);
    });
  }
  await tenant(ctx, async (c) => {
    for (const repo of j.halted_repos) if ((await clearEngineHalt(c, repo)).newly_cleared) await writeEngineAudit(c, "engine_halt.cleared", { repo_id: repo });
    await c.query("UPDATE managed_servers SET status = $3, status_at = now(), failure_code = NULL WHERE account_id = $1 AND id = $2 AND status IN ('parking', 'park_failed')", [acct(ctx), j.server_id, j.prior_status]);
  });
  for (const repo of await placed(ctx, j)) {
    try { await issueEngineSessionStart(deps, ctx.principal, repo); } catch (e) {
      if (!(e instanceof RunnerHttpError)) throw e; // fx-swallow-ok: operate off, no plan or a start already waiting: the engine is not wanted now, or is already being started
    }
  }
  await tenant(ctx, async (c) => {
    const fin = await c.query("UPDATE machine_park_jobs SET outcome = 'cancelled', finished_at = now() WHERE account_id = $1 AND id = $2 AND finished_at IS NULL", [acct(ctx), j.id]);
    if (fin.rowCount !== 1) return;
    await c.query("SELECT audit_write('machine.park_cancelled', $1::jsonb)", [JSON.stringify({ server_id: j.server_id, step: j.step })]);
  });
  return { final: true, step: "cancelled", delaySeconds: 0 };
}

/** One look at a park job, run by the queued worker. `final` is true when the job is finished, failed (waiting for Retry or Cancel), or is not this run's job. */
export async function advancePark(ctx: ServerCtx, deps: RunnerCloudDeps, serverId: string, jobId: string): Promise<Look> {
  const j = await readJob(ctx, serverId, jobId);
  if (j === undefined) return { final: true, step: "none", delaySeconds: 0 };
  if (j.failed_step !== null && !j.cancel) return { final: true, step: j.step, delaySeconds: 0 };
  if (process.env.NODE_ENV === "test") await parkHooks.afterRead?.(j.step);
  let r: Result;
  try {
    if (j.cancel) return await unwind(ctx, deps, j);
    r = await RUN[j.step](ctx, deps, j);
  } catch (e) {
    // fx-swallow-ok: the failure is written on the job with its neutral code, and codeOf reports every error that is not one of our known kinds
    return fail(ctx, j, codeOf(e));
  }
  if ("fail" in r) return fail(ctx, j, r.fail);
  if ("wait" in r) return { final: false, step: j.step, delaySeconds: r.wait };
  if ("done" in r) return { final: true, step: "parked", delaySeconds: 0 };
  if (process.env.NODE_ENV === "test") await parkHooks.beforeMove?.(j.step);
  await move(ctx, j, r.next, "snapshot" in r ? r.snapshot : undefined);
  return { final: false, step: r.next, delaySeconds: 0 };
}

/** The run is giving up (it walked its bound of looks without an end): the job is written as failed with `park_timed_out`, so the row reads `park_failed` and Retry or Cancel can act. A job that is not open, or is already failed, is left. */
export async function giveUpPark(ctx: ServerCtx, serverId: string, jobId: string): Promise<void> {
  const j = await readJob(ctx, serverId, jobId);
  if (j !== undefined && j.failed_step === null) await fail(ctx, j, "park_timed_out");
}

export interface ParkView { id: string; status: string; step: string }
const view = (id: string, status: string, step: string): ParkView => ({ id, status, step });
const parseId = (id: string): string => { if (!UUID.test(id)) throw new ApiError(400, "invalid_request", "the server id is not valid"); return id.toLowerCase(); };
const needWorker = (): NonNullable<typeof machineServerDeps.startPark> => machineServerDeps.startPark ?? (() => { throw new ApiError(503, "not_configured", "Stopping a server isn't available right now"); })();
const startWorker = (ctx: ServerCtx, serverId: string, jobId: string): Promise<unknown> => needWorker()({ accountId: acct(ctx), userId: ctx.principal.userId, serverId, jobId });

/**
 * POST park. Refused, with nothing written, when it cannot be clean: the machine is out of touch (409 `machine_offline`, which an already parked machine also answers), another job is running (409 `park_in_progress`), or the server is
 * not one that can be parked. The job row and the `parking` mark are one transaction; the worker is started after it, with the job's id, and a worker that cannot be started undoes both.
 */
export async function requestPark(ctx: ServerCtx, rawId: string): Promise<ParkView> {
  const id = parseId(rawId);
  const row = await tenant(ctx, async (c) => (await c.query<{ status: string; credential_id: string; provider_server_id: string | null; offline: boolean }>(
    `SELECT s.status, s.credential_id, s.provider_server_id,
            NOT COALESCE((SELECT r.revoked_at IS NULL AND r.last_seen_at > now() - make_interval(secs => $3) FROM runners r WHERE r.account_id = s.account_id AND r.id = s.runner_id), false) AS offline
       FROM managed_servers s WHERE s.account_id = $1 AND s.id = $2`, [acct(ctx), id, LIVE_WITHIN_S])).rows[0]);
  if (!row) throw new ApiError(404, "not_found", "no such server");
  if (row.status === "parking" || row.status === "park_failed") throw new ApiError(409, "park_in_progress", "This server is already being stopped");
  if (row.status === "parked") throw new ApiError(409, "machine_offline", "This machine is already stopped");
  if (row.status !== "ready" && row.status !== "needs_claude_login") throw new ApiError(409, "server_not_parkable", "This server can't be stopped in its current state");
  if (row.offline) throw new ApiError(409, "machine_offline", "The engine can't be stopped cleanly while the machine is out of touch");
  if (row.provider_server_id === null) throw new ApiError(409, "server_not_parkable", "This server isn't at Hetzner");
  needWorker();
  await requireCredential(ctx, row.credential_id);
  let jobId: string;
  try {
    jobId = await tenant(ctx, async (c) => {
      const made = await c.query<{ id: string }>("INSERT INTO machine_park_jobs (account_id, server_id, direction, step, prior_status, created_by) VALUES ($1, $2, 'park', 'pausing', $3, $4) RETURNING id", [acct(ctx), id, row.status, ctx.principal.userId]);
      const marked = await c.query("UPDATE managed_servers SET status = 'parking', status_at = now(), failure_code = NULL WHERE account_id = $1 AND id = $2 AND status = $3", [acct(ctx), id, row.status]);
      if (marked.rowCount !== 1) throw new ApiError(409, "park_in_progress", "This server changed while it was being stopped. Try again");
      await c.query("SELECT audit_write('machine.park_requested', $1::jsonb)", [JSON.stringify({ server_id: id })]);
      return made.rows[0]!.id;
    });
  } catch (e) {
    if ((e as { code?: string }).code === "23505") throw new ApiError(409, "park_in_progress", "This server is already being stopped");
    throw e;
  }
  try { await startWorker(ctx, id, jobId); } catch (e) {
    reportError(e, { stage: "machine_park.start", route: "machine_park" });
    await tenant(ctx, async (c) => {
      await c.query("UPDATE machine_park_jobs SET outcome = 'cancelled', finished_at = now() WHERE account_id = $1 AND id = $2 AND finished_at IS NULL", [acct(ctx), jobId]);
      await c.query("UPDATE managed_servers SET status = $3, status_at = now() WHERE account_id = $1 AND id = $2 AND status = 'parking'", [acct(ctx), id, row.status]);
    });
    throw e;
  }
  return view(id, "parking", "pausing");
}

/** POST park/retry: resumes the failed job at its failed step. Nothing to retry is 409 `park_not_failed`. A run that cannot be started puts the job back to failed, so the row stays retryable. */
export async function retryPark(ctx: ServerCtx, rawId: string): Promise<ParkView> {
  const id = parseId(rawId);
  needWorker();
  const got = await tenant(ctx, async (c) => {
    const before = (await c.query<{ id: string; failed_step: Step; failure_code: string }>(
      "SELECT id, failed_step, failure_code FROM machine_park_jobs WHERE account_id = $1 AND server_id = $2 AND direction = 'park' AND finished_at IS NULL AND failed_step IS NOT NULL AND cancel_requested_at IS NULL FOR UPDATE", [acct(ctx), id])).rows[0];
    if (before !== undefined) {
      await c.query("UPDATE machine_park_jobs SET step = failed_step, failed_step = NULL, failure_code = NULL, substep = NULL, step_at = now(), attempt = attempt + 1 WHERE account_id = $1 AND id = $2", [acct(ctx), before.id]);
      await c.query("UPDATE managed_servers SET status = 'parking', status_at = now(), failure_code = NULL WHERE account_id = $1 AND id = $2 AND status = 'park_failed'", [acct(ctx), id]);
      return before;
    }
    // Nothing to retry: a server that is not this account's is 404, one that is has no failed stop.
    if ((await c.query("SELECT 1 FROM managed_servers WHERE account_id = $1 AND id = $2", [acct(ctx), id])).rowCount !== 1) throw new ApiError(404, "not_found", "no such server");
    return undefined;
  });
  if (got === undefined) throw new ApiError(409, "park_not_failed", "There is no failed stop to retry");
  try { await startWorker(ctx, id, got.id); } catch (e) {
    reportError(e, { stage: "machine_park.retry_start", route: "machine_park" });
    await tenant(ctx, async (c) => {
      const back = await c.query("UPDATE machine_park_jobs SET failed_step = step, failure_code = $4, attempt = attempt - 1 WHERE account_id = $1 AND id = $2 AND step = $3 AND failed_step IS NULL AND finished_at IS NULL", [acct(ctx), got.id, got.failed_step, got.failure_code]);
      if (back.rowCount === 1) await c.query("UPDATE managed_servers SET status = 'park_failed', status_at = now(), failure_code = $3 WHERE account_id = $1 AND id = $2 AND status = 'parking'", [acct(ctx), id, got.failure_code]);
    });
    throw e;
  }
  return view(id, "parking", got.failed_step);
}

/** POST park/cancel: only before `revoking`. It asks; the worker powers the server back on and sends the engine its start. After `revoking` the runner's key is gone: 409 `park_too_late`. A run that cannot be started takes the ask back. */
export async function cancelPark(ctx: ServerCtx, rawId: string): Promise<ParkView> {
  const id = parseId(rawId);
  needWorker();
  const r = await tenant(ctx, async (c) => {
    const was = (await c.query<{ id: string; at: string | null }>(
      "SELECT id, cancel_requested_at::text AS at FROM machine_park_jobs WHERE account_id = $1 AND server_id = $2 AND direction = 'park' AND finished_at IS NULL AND step = ANY ($3::text[]) FOR UPDATE", [acct(ctx), id, CANCELLABLE])).rows[0];
    if (was === undefined) return undefined;
    // A job that failed (a power-on that did not settle) is asked again with a fresh clock for its waits.
    const set = await c.query<{ step: Step }>(
      "UPDATE machine_park_jobs SET cancel_requested_at = CASE WHEN failed_step IS NOT NULL THEN now() ELSE COALESCE(cancel_requested_at, now()) END WHERE account_id = $1 AND id = $2 RETURNING step", [acct(ctx), was.id]);
    return { ...was, step: set.rows[0]!.step };
  });
  if (r === undefined) {
    const open = await tenant(ctx, async (c) => (await c.query("SELECT 1 FROM machine_park_jobs WHERE account_id = $1 AND server_id = $2 AND direction = 'park' AND finished_at IS NULL", [acct(ctx), id])).rowCount);
    throw open === 1 ? new ApiError(409, "park_too_late", "The stop can't be cancelled any more: the machine's key is already gone") : new ApiError(404, "no_park", "There is no stop to cancel");
  }
  try { await startWorker(ctx, id, r.id); } catch (e) {
    reportError(e, { stage: "machine_park.cancel_start", route: "machine_park" });
    await tenant(ctx, (c) => c.query("UPDATE machine_park_jobs SET cancel_requested_at = $3::timestamptz WHERE account_id = $1 AND id = $2 AND finished_at IS NULL", [acct(ctx), r.id, r.at]));
    throw e;
  }
  return view(id, "parking", r.step);
}
