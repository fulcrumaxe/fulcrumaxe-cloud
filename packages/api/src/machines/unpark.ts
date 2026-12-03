import type { PoolClient } from "pg";
import { ACCOUNT_LABEL, HetznerError, MANAGED_LABEL, MANAGED_LABEL_VALUE, MachineProviderError, createHetznerProvider, type HetznerClient } from "@fx/hetzner";
import { RunnerHttpError, hashProvisioningToken, newProvisioningToken, revokeProvisioningToken, revokeRunner, type RunnerCloudDeps } from "@fx/runner-cloud";
import { withTenant } from "@fx/db/src/withTenant.js";
import { enginePlanOffered } from "@fx/billing";
import { readEngineCoverage } from "@fx/core/src/onboarding/engineCoverage.js";
import { lockEngineQuantity } from "@fx/core/src/onboarding/liveEngines.js";
import { markRunnerWork } from "@fx/core/src/pendingWork.js";
import { reportError } from "@fx/telemetry";
import { ApiError } from "../errors.js";
import { engineCoverageError } from "../engineCoverage.js";
import { EPHEMERAL_KEY_LABEL, throwawayPublicKey } from "./ephemeralKey.js";
import { renderUnparkUserData } from "./unparkBoot.js";
import { requireCredential, revokeQuietly } from "./lifecycle.js";
import { machineServerDeps, withHetznerClient, withHetznerServerClient, type ServerCtx } from "./servers.js";
/**
 * D#845 MC-6b1: start a parked machine again from its verified snapshot, as a durable job (`machine_park_jobs`, direction `unpark`) walked one look at a time by a queued worker, like park: the step is written before its side effect and every
 * step is safe to repeat. `creating` checks the snapshot, finds a server of this job by its labels BEFORE any create (a retry never makes a second), mints the link code bound to the job, makes the server from the snapshot with the stored
 * shape and records its id and IPv4; `booting`, `registering` (the runner redeemed the code from that address) and `running` (first heartbeat, then ONE transaction: the row takes the new runner, the placements move, the row reads ready).
 *
 * Spend: a start is refused before anything is made unless the plan covers the machine's engine (`requireStartCovered`, checked again right before the create). On failure the machine reads `parked` with its error and Retry; the snapshot is
 * never touched. A server that was made stays tracked on the row and the open job (billed) until Retry (deletes it, makes a new one) or Cancel (deletes it); Delete refuses while the job is open. One that cannot be recorded is deleted at once.
 */
type Step = "creating" | "booting" | "registering" | "running";
export const UNPARK_WAITS = { boot: 10 * 60, register: 10 * 60, heard: 10 * 60, delete: 10 * 60 } as const;
/** The server's `user_data`: the link code in a root-only 0600 file and the boot script that registers with it, deletes it and starts the runner again (P-17; `unparkBoot.ts`). */
export { renderUnparkUserData };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Tests only: `beforeMove` runs after a step's side effect and before its move is written (a throw there is a look that dies at that point). */
export const unparkHooks: { beforeMove?: (step: Step) => void | Promise<void>; /** Between the definer call and the row update inside `record`'s one transaction. */ inRecord?: () => void | Promise<void> } = {};
interface Job {
  id: string; step: Step; substep: "creating" | null; step_age: number; failed_step: Step | null; park_id: string; attempt: number; cancel: boolean; cancel_age: number; unpark_token_id: string | null; new_provider_server_id: string | null;
  server_id: string; name: string; server_type: string; location: string; provider_server_id: string | null; firewall_id: string | null; ssh_key_id: string | null; runner_id: string | null; image: string | null;
}
type Result = { next: Step } | { wait: number } | { fail: string } | { done: true };
export interface Look { final: boolean; step: string; delaySeconds: number }
const tenant = <T>(ctx: ServerCtx, f: (c: PoolClient) => Promise<T>): Promise<T> => withTenant(ctx.pool, ctx.principal.accountId, ctx.principal.userId, f);
const acct = (ctx: ServerCtx): string => ctx.principal.accountId;
const again: Result = { wait: 0 };
const OPEN = "failed_step IS NULL AND cancel_requested_at IS NULL AND finished_at IS NULL";
async function readJob(ctx: ServerCtx, serverId: string, jobId: string): Promise<Job | undefined> {
  return (await tenant(ctx, async (c) => (await c.query<Job>(
    `SELECT j.id, j.step, j.substep, extract(epoch FROM now() - j.step_at)::float8 AS step_age, j.failed_step, j.park_id, j.attempt, (j.cancel_requested_at IS NOT NULL) AS cancel, COALESCE(extract(epoch FROM now() - j.cancel_requested_at), 0)::float8 AS cancel_age,
            j.unpark_token_id, j.new_provider_server_id, j.server_id, s.name, s.server_type, s.location, s.provider_server_id, s.provider_firewall_id AS firewall_id, s.provider_ssh_key_id AS ssh_key_id, s.runner_id,
            (SELECT m.provider_image_id FROM machine_snapshots m WHERE m.account_id = j.account_id AND m.server_id = j.server_id AND m.deleted_at IS NULL ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS image
       FROM machine_park_jobs j JOIN managed_servers s ON s.account_id = j.account_id AND s.id = j.server_id
      WHERE j.account_id = $1 AND j.server_id = $2 AND j.id = $3 AND j.direction = 'unpark' AND j.finished_at IS NULL`, [acct(ctx), serverId, jobId])).rows[0]));
}
/** Moves the job to its next step, only from the step this look saw and only while it is open. */
const move = async (ctx: ServerCtx, j: Job, to: Step): Promise<boolean> => (await tenant(ctx, (c) => c.query(
  `UPDATE machine_park_jobs SET step = $4, substep = NULL, step_at = now() WHERE account_id = $1 AND id = $2 AND step = $3 AND ${OPEN}`, [acct(ctx), j.id, j.step, to]))).rowCount === 1;
/** The compare-and-set that writes the sub-step before the side effect it names; false means the job was cancelled, finished or moved, and the look does nothing more. */
const sub = async (ctx: ServerCtx, j: Job): Promise<boolean> => (await tenant(ctx, (c) => c.query(
  `UPDATE machine_park_jobs SET substep = 'creating', step_at = now() WHERE account_id = $1 AND id = $2 AND step = $3 AND substep IS NULL AND ${OPEN}`, [acct(ctx), j.id, j.step]))).rowCount === 1;
const owned = (j: Job, s: { labels: Record<string, string> }): boolean => s.labels[MANAGED_LABEL] === MANAGED_LABEL_VALUE && s.labels["fx-server"] === j.server_id && s.labels["fx-park-id"] === j.park_id;
const notFound = (e: unknown): null => { if (e instanceof HetznerError && e.code === "not_found") return null; throw e; };
/**
 * The spend fence. A machine that holds an engine starts only when the plan covers it: ON-22's plan states (none, ended, held, not offered) refuse as they do for a placement, and when every unit is in use the engines that would be live with
 * this one (every placement not on a parked machine, plus this machine's own, which a parked machine already counts) must fit the quantity. A machine with no engine needs only an active account (the tenant read).
 */
export async function requireStartCovered(ctx: ServerCtx, runnerId: string | null): Promise<void> {
  const refusal = await tenant(ctx, (c) => startRefusal(c, acct(ctx), runnerId));
  if (refusal) throw refusal;
}
/** The fence's own query, against the caller's client, so the final move can run it inside its transaction (after locking the account row) and two moves can never both pass. */
async function startRefusal(c: PoolClient, accountId: string, runnerId: string | null): Promise<ApiError | null> {
  const own = runnerId === null ? 0 : (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM project_placements WHERE account_id = $1 AND runner_id = $2", [accountId, runnerId])).rows[0]!.n;
  if (own === 0) return null;
  const cov = await readEngineCoverage(c, accountId, enginePlanOffered());
  if (cov.state === "covered") return null;
  if (cov.state !== "engine_quantity") return engineCoverageError(cov);
  const others = (await c.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM project_placements p WHERE p.account_id = $1 AND p.runner_id <> $2
        AND NOT EXISTS (SELECT 1 FROM managed_servers s WHERE s.account_id = p.account_id AND s.runner_id = p.runner_id AND s.status = 'parked')`, [accountId, runnerId])).rows[0]!.n;
  return others + own <= cov.quantity ? null : engineCoverageError({ ...cov, live: others + own });
}
const labelsOf = (ctx: ServerCtx, j: Job): Record<string, string> => ({ [MANAGED_LABEL]: MANAGED_LABEL_VALUE, "fx-server": j.server_id, [ACCOUNT_LABEL]: acct(ctx), "fx-park-id": j.park_id, "fx-unpark-attempt": String(j.attempt) });
/** Makes the link code, which the mint binds to the job, in one transaction: the job's old code (a resume that never reached the create) is revoked first, so an open job holds one outstanding code. The plaintext is returned, never stored. */
async function mintCode(ctx: ServerCtx, deps: RunnerCloudDeps, j: Job): Promise<string | null> {
  if (j.unpark_token_id !== null) await revokeQuietly(() => revokeProvisioningToken(deps, ctx.principal, j.unpark_token_id!));
  const secret = newProvisioningToken();
  const bound = await tenant(ctx, async (c) => {
    const open = await c.query(`SELECT 1 FROM machine_park_jobs WHERE account_id = $1 AND id = $2 AND step = 'creating' AND substep = 'creating' AND ${OPEN} AND unpark_token_id IS NOT DISTINCT FROM $3::uuid FOR UPDATE`, [acct(ctx), j.id, j.unpark_token_id]);
    if (open.rowCount !== 1) return false;
    // The mint binds the new token to the job itself (1142), under its per-job lock; this transaction does not write the binding. The row lock and the check above stay: they hold the job at this step, open and with the token it was read with, until the mint has run.
    await c.query("SELECT token_id FROM runner_provisioning_token_mint_unpark($1::uuid, $2)", [j.id, hashProvisioningToken(secret)]);
    return true;
  });
  return bound ? secret : null;
}
/** The new server's id and IPv4 on the job (in one statement, through the definer, which refuses unless the code is still unused) and on the machine's row, in one transaction. False: the job can no longer take a server. */
async function record(ctx: ServerCtx, j: Job, providerId: string, ipv4: string, actionId: string | null): Promise<boolean> {
  return tenant(ctx, async (c) => {
    if (j.new_provider_server_id !== providerId) {
      const ok = (await c.query<{ ok: boolean }>("SELECT runner_unpark_record_server($1::uuid, $2, $3::inet) AS ok", [j.id, providerId, ipv4])).rows[0]!.ok;
      if (!ok) return false;
    }
    if (process.env.NODE_ENV === "test") await unparkHooks.inRecord?.();
    await c.query("UPDATE managed_servers SET provider_server_id = $3, public_ipv4 = $4::inet, create_action_id = $5, status_at = now() WHERE account_id = $1 AND id = $2 AND status = 'starting'", [acct(ctx), j.server_id, providerId, ipv4, actionId]);
    return true;
  });
}
async function creating(ctx: ServerCtx, deps: RunnerCloudDeps, j: Job): Promise<Result> {
  if (j.image === null) return { fail: "snapshot_missing" };
  const out = await withHetznerClient(ctx, async (c: HetznerClient): Promise<Result | { sub: true } | { adopt: { id: number; ipv4: string | null }; actionId?: string | null }> => {
    const image = await createHetznerProvider(c).getSnapshot(j.image!);
    if (image === null) return { fail: "snapshot_missing" };
    if (image.status !== "available") return { fail: "snapshot_unavailable" };
    if (image.labels["fx-server-id"] !== j.server_id) return { fail: "snapshot_mismatch" };
    // P-4: before any create, the servers this job already made are found by their labels. One of an earlier attempt (a Retry) is deleted first and waited for; one of this attempt is adopted.
    const mine = (await c.listServers({ labelSelector: `fx-park-id=${j.park_id}` })).filter((s) => owned(j, s));
    const stale = mine.filter((s) => s.labels["fx-unpark-attempt"] !== String(j.attempt));
    for (const s of stale) if (s.status !== "deleting") await c.deleteServer(s.id);
    if (stale.length > 0) return { wait: 5 };
    if (mine.length > 1) return { fail: "server_ambiguous" };
    if (mine[0] !== undefined) return { adopt: mine[0] };
    if (j.provider_server_id !== null || j.new_provider_server_id !== null) await tenant(ctx, (t) => t.query("UPDATE managed_servers SET provider_server_id = NULL, public_ipv4 = NULL, create_action_id = NULL WHERE account_id = $1 AND id = $2 AND status = 'starting'", [acct(ctx), j.server_id]));
    if (j.substep === null) return { sub: true };
    await requireStartCovered(ctx, j.runner_id);
    const secret = await mintCode(ctx, deps, j);
    if (secret === null) return again;
    if (j.firewall_id === null) return { fail: "firewall_missing" };
    // A server is never made without an SSH key (Hetzner would set and email a root password). With none chosen, a throwaway public key (private half never kept) is made for this attempt, named by park and attempt so a retry finds it instead of making a second, and deleted once the create has answered, or failed.
    let ephemeral: number | undefined;
    let keyId = j.ssh_key_id === null ? undefined : Number(j.ssh_key_id);
    if (keyId === undefined) {
      const name = `fx-unpark-${j.park_id}-${j.attempt}`;
      const have = (await c.listSshKeys({ name })).find((k) => k.name === name && k.labels[MANAGED_LABEL] === MANAGED_LABEL_VALUE && k.labels[EPHEMERAL_KEY_LABEL] === "1" && k.labels[ACCOUNT_LABEL] === acct(ctx));
      ephemeral = have?.id ?? (await c.createSshKey({ name, publicKey: throwawayPublicKey(), labels: { [MANAGED_LABEL]: MANAGED_LABEL_VALUE, "fx-server": j.server_id, [ACCOUNT_LABEL]: acct(ctx), [EPHEMERAL_KEY_LABEL]: "1", "fx-park-id": j.park_id } })).id;
      keyId = ephemeral;
    }
    let made: Awaited<ReturnType<HetznerClient["createServerFromImage"]>>;
    try {
      made = await c.createServerFromImage({
        name: j.name, serverType: j.server_type, location: j.location, imageId: Number(j.image), firewalls: [Number(j.firewall_id)], sshKeys: [keyId],
        userData: renderUnparkUserData(secret, machineServerDeps.getProtectionBypass?.()), labels: labelsOf(ctx, j), publicNet: { enableIpv4: true, enableIpv6: false }, idempotencyKey: `${j.park_id}-${j.attempt}`,
      });
    } finally {
      // The key object is inert; a failed delete is reported and left to the sweep (which skips it while the row is `starting`).
      if (ephemeral !== undefined) await c.deleteSshKey(ephemeral).catch((e: unknown) => reportError(e, { stage: "machine_unpark.ephemeral_key_delete", route: "machine_unpark" }));
    }
    return { adopt: made.server, actionId: made.action === null ? null : String(made.action.id) };
  });
  if ("sub" in out) {
    await sub(ctx, j);
    return again;
  }
  if (!("adopt" in out)) return out;
  const server = out.adopt;
  if (server.ipv4 === null) return { fail: "no_ipv4" };
  if (process.env.NODE_ENV === "test") await unparkHooks.beforeMove?.("creating");
  if (!(await record(ctx, j, String(server.id), server.ipv4, out.actionId ?? null))) {
    await withHetznerClient(ctx, (c) => c.deleteServer(server.id)).catch((e: unknown) => reportError(e, { stage: "machine_unpark.untracked_delete", route: "machine_unpark" }));
    return { fail: "unpark_not_open" };
  }
  return { next: "booting" };
}
async function booting(ctx: ServerCtx, j: Job): Promise<Result> {
  if (j.provider_server_id === null) return { fail: "server_missing" };
  const s = await withHetznerServerClient(ctx, j.provider_server_id, (c) => c.getServer(Number(j.provider_server_id)).catch(notFound));
  if (s === null) return { fail: "server_missing" };
  if (s.status === "running") return { next: "registering" };
  return j.step_age > UNPARK_WAITS.boot ? { fail: "boot_timed_out" } : { wait: 10 };
}
/** The code's own row says whether the runner redeemed it (the register route checked the source address against the IPv4 recorded above). */
const redeemed = (ctx: ServerCtx, j: Job) => tenant(ctx, async (c) => (await c.query<{ runner_id: string | null; dead: boolean }>(
  "SELECT runner_id, (revoked_at IS NOT NULL OR (used_at IS NULL AND expires_at < now())) AS dead FROM runner_provisioning_tokens WHERE account_id = $1 AND id = $2", [acct(ctx), j.unpark_token_id])).rows[0]);
async function registering(ctx: ServerCtx, j: Job): Promise<Result> {
  const t = j.unpark_token_id === null ? undefined : await redeemed(ctx, j);
  if (t === undefined) return { fail: "code_missing" };
  if (t.runner_id !== null) return { next: "running" };
  return t.dead || j.step_age > UNPARK_WAITS.register ? { fail: "registration_timeout" } : { wait: 10 };
}
/**
 * The runner has heard from the new server: P-19, ONE transaction. The row takes the new runner (the old one stays revoked), the placements move to it, the row reads ready or needs_claude_login (the hello says which) and the job ends. Until then
 * the row reads `starting` with the OLD runner, so the start guard and the placement check treat the machine as stopped. A project placed on the new runner meanwhile makes the move fail whole.
 */
async function running(ctx: ServerCtx, j: Job): Promise<Result> {
  const t = j.unpark_token_id === null ? undefined : await redeemed(ctx, j);
  if (t?.runner_id == null) return { fail: "runner_missing" };
  const runnerId = t.runner_id;
  const r = (await tenant(ctx, async (c) => (await c.query<{ seen: boolean; revoked: boolean; signed_in: boolean | null }>(
    "SELECT last_seen_at IS NOT NULL AS seen, revoked_at IS NOT NULL AS revoked, model_auth_present AS signed_in FROM runners WHERE account_id = $1 AND id = $2", [acct(ctx), runnerId])).rows[0]));
  if (r === undefined || r.revoked) return { fail: "runner_gone" };
  if (!r.seen || r.signed_in === null) return j.step_age > UNPARK_WAITS.heard ? { fail: "engine_not_heard" } : { wait: 10 };
  try {
    const done = await tenant(ctx, async (c) => {
      // The fence, once more, inside the move: the account's engine count lock (the shared key every path that counts engines takes; the app role may not lock the account row itself) is taken first, so two machines going live at once, a placement and a quantity change are counted one after the other, and a Retry that resumes here (or an adopted server, or a plan that ended while it booted) cannot go live uncovered. The private per-move key it replaces guarded nothing but this count.
      await lockEngineQuantity(c, acct(ctx));
      const row = (await c.query<{ runner_id: string | null }>("SELECT runner_id FROM managed_servers WHERE account_id = $1 AND id = $2 AND status = 'starting' FOR UPDATE", [acct(ctx), j.server_id])).rows[0];
      if (row === undefined) return false;
      const refused = await startRefusal(c, acct(ctx), row.runner_id);
      if (refused) return refused;
      const fin = await c.query(`UPDATE machine_park_jobs SET outcome = 'unparked', finished_at = now() WHERE account_id = $1 AND id = $2 AND step = 'running' AND ${OPEN}`, [acct(ctx), j.id]);
      if (fin.rowCount !== 1) return false;
      if (row.runner_id !== null) await c.query("UPDATE project_placements SET runner_id = $3 WHERE account_id = $1 AND runner_id = $2", [acct(ctx), row.runner_id, runnerId]);
      await c.query("UPDATE managed_servers SET runner_id = $3, status = $4, status_at = now(), failure_code = NULL, parked_from_server_id = NULL WHERE account_id = $1 AND id = $2", [acct(ctx), j.server_id, runnerId, r.signed_in ? "ready" : "needs_claude_login"]);
      await c.query("SELECT audit_write('machine.unpark_completed', $1::jsonb)", [JSON.stringify({ server_id: j.server_id, park_id: j.park_id })]);
      return true;
    });
    if (done instanceof ApiError) return { fail: done.code };
    if (done) void markRunnerWork(acct(ctx));
  } catch (e) {
    if ((e as { code?: string }).code === "23505") return { fail: "placement_conflict" };
    throw e;
  }
  return { done: true };
}
const RUN: Record<Step, (ctx: ServerCtx, deps: RunnerCloudDeps, j: Job) => Promise<Result>> = { creating, booting: (c, _d, j) => booting(c, j), registering: (c, _d, j) => registering(c, j), running: (c, _d, j) => running(c, j) };
function codeOf(e: unknown): string {
  if (e instanceof HetznerError) return `hetzner_${e.code}`;
  if (e instanceof MachineProviderError) return `provider_${e.code}`;
  if (e instanceof ApiError || e instanceof RunnerHttpError) return e.code;
  reportError(e, { stage: "machine_unpark.step", route: "machine_unpark" });
  return "unpark_step_failed";
}
/** The job fails at its step with a neutral code and the machine reads `parked` again (the snapshot untouched), with Retry. */
async function fail(ctx: ServerCtx, j: Job, code: string): Promise<Look> {
  await tenant(ctx, async (c) => {
    const r = await c.query("UPDATE machine_park_jobs SET failed_step = $3, failure_code = $4 WHERE account_id = $1 AND id = $2 AND failed_step IS NULL AND finished_at IS NULL", [acct(ctx), j.id, j.step, code]);
    if (r.rowCount !== 1) return;
    await c.query("UPDATE managed_servers SET status = 'parked', status_at = now(), failure_code = $3 WHERE account_id = $1 AND id = $2 AND status = 'starting'", [acct(ctx), j.server_id, code]);
    await c.query("SELECT audit_write('machine.unpark_failed', $1::jsonb)", [JSON.stringify({ server_id: j.server_id, step: j.step, code })]);
  });
  return { final: true, step: j.step, delaySeconds: 0 };
}
/** Cancel, one look at a time: every server of this job is deleted (and waited for), its code and runner are revoked, the row goes back to `parked`, and the snapshot is left alone. */
async function unwind(ctx: ServerCtx, deps: RunnerCloudDeps, j: Job): Promise<Look> {
  const left = await withHetznerClient(ctx, async (c) => {
    const mine = (await c.listServers({ labelSelector: `fx-park-id=${j.park_id}` })).filter((s) => owned(j, s));
    for (const s of mine) if (s.status !== "deleting") await c.deleteServer(s.id);
    return mine.length;
  });
  if (left > 0) {
    return j.cancel_age > UNPARK_WAITS.delete ? fail(ctx, j, "delete_timed_out") : { final: false, step: j.step, delaySeconds: 5 };
  }
  const t = j.unpark_token_id === null ? undefined : await redeemed(ctx, j);
  if (t?.runner_id != null) await revokeQuietly(() => revokeRunner(deps, ctx.principal, t.runner_id!));
  if (j.unpark_token_id !== null) await revokeQuietly(() => revokeProvisioningToken(deps, ctx.principal, j.unpark_token_id!));
  await tenant(ctx, async (c) => {
    const fin = await c.query("UPDATE machine_park_jobs SET outcome = 'cancelled', finished_at = now() WHERE account_id = $1 AND id = $2 AND finished_at IS NULL", [acct(ctx), j.id]);
    if (fin.rowCount !== 1) return;
    await c.query("UPDATE managed_servers SET status = 'parked', status_at = now(), provider_server_id = NULL, public_ipv4 = NULL, create_action_id = NULL, failure_code = NULL WHERE account_id = $1 AND id = $2 AND status IN ('starting', 'parked')", [acct(ctx), j.server_id]);
    await c.query("SELECT audit_write('machine.unpark_cancelled', $1::jsonb)", [JSON.stringify({ server_id: j.server_id, step: j.step })]);
  });
  return { final: true, step: "cancelled", delaySeconds: 0 };
}
/** One look at an unpark job, run by the queued worker. `final` is true when the job is finished, failed (waiting for Retry or Cancel) or is not this run's job. */
export async function advanceUnpark(ctx: ServerCtx, deps: RunnerCloudDeps, serverId: string, jobId: string): Promise<Look> {
  const j = await readJob(ctx, serverId, jobId);
  if (j === undefined) return { final: true, step: "none", delaySeconds: 0 };
  if (j.failed_step !== null && !j.cancel) return { final: true, step: j.step, delaySeconds: 0 };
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
  if ("done" in r) return { final: true, step: "unparked", delaySeconds: 0 };
  if (process.env.NODE_ENV === "test") await unparkHooks.beforeMove?.(j.step);
  await move(ctx, j, r.next);
  return { final: false, step: r.next, delaySeconds: 0 };
}
/** The run is giving up (it walked its bound of looks): the job is written as failed with `unpark_timed_out`, so Retry or Cancel can act. */
export async function giveUpUnpark(ctx: ServerCtx, serverId: string, jobId: string): Promise<void> {
  const j = await readJob(ctx, serverId, jobId);
  if (j !== undefined && j.failed_step === null) await fail(ctx, j, "unpark_timed_out");
}
export interface UnparkView { id: string; status: string; step: string }
const parseId = (id: string): string => { if (!UUID.test(id)) throw new ApiError(400, "invalid_request", "the server id is not valid"); return id.toLowerCase(); };
const needWorker = (): NonNullable<typeof machineServerDeps.startUnpark> => machineServerDeps.startUnpark ?? (() => { throw new ApiError(503, "not_configured", "Starting a server isn't available right now"); })();
const startWorker = (ctx: ServerCtx, serverId: string, jobId: string): Promise<unknown> => needWorker()({ accountId: acct(ctx), userId: ctx.principal.userId, serverId, jobId });
/** POST start: refused with nothing written unless the machine is parked with a stored snapshot and a firewall, the stored Hetzner token is the one it was made with, and the plan covers it (the spend fence). */
export async function requestUnpark(ctx: ServerCtx, rawId: string): Promise<UnparkView> {
  const id = parseId(rawId);
  const row = await tenant(ctx, async (c) => (await c.query<{ status: string; credential_id: string; firewall: string | null; runner_id: string | null; snaps: number; open: boolean }>(
    `SELECT s.status, s.credential_id, s.provider_firewall_id AS firewall, s.runner_id,
            (SELECT count(*)::int FROM machine_snapshots m WHERE m.account_id = s.account_id AND m.server_id = s.id AND m.deleted_at IS NULL) AS snaps,
            EXISTS (SELECT 1 FROM machine_park_jobs j WHERE j.account_id = s.account_id AND j.server_id = s.id AND j.finished_at IS NULL) AS open
       FROM managed_servers s WHERE s.account_id = $1 AND s.id = $2`, [acct(ctx), id])).rows[0]);
  if (!row) throw new ApiError(404, "not_found", "no such server");
  if (row.status === "starting" || (row.status === "parked" && row.open)) throw new ApiError(409, "unpark_in_progress", "This server is already being started");
  if (row.status === "parking" || row.status === "park_failed") throw new ApiError(409, "park_in_progress", "This server is being stopped");
  if (row.status !== "parked") throw new ApiError(409, "server_not_parked", "Only a stopped server can be started");
  if (row.snaps === 0) throw new ApiError(409, "snapshot_missing", "This machine has no snapshot to start from");
  if (row.firewall === null) throw new ApiError(409, "server_not_startable", "This server can't be started in its current state");
  needWorker();
  await requireCredential(ctx, row.credential_id);
  await requireStartCovered(ctx, row.runner_id);
  let jobId: string;
  try {
    jobId = await tenant(ctx, async (c) => {
      const made = await c.query<{ id: string }>("INSERT INTO machine_park_jobs (account_id, server_id, direction, step, prior_status, created_by) VALUES ($1, $2, 'unpark', 'creating', 'parked', $3) RETURNING id", [acct(ctx), id, ctx.principal.userId]);
      const marked = await c.query("UPDATE managed_servers SET status = 'starting', status_at = now(), failure_code = NULL WHERE account_id = $1 AND id = $2 AND status = 'parked'", [acct(ctx), id]);
      if (marked.rowCount !== 1) throw new ApiError(409, "unpark_in_progress", "This server changed while it was being started. Try again");
      await c.query("SELECT audit_write('machine.unpark_requested', $1::jsonb)", [JSON.stringify({ server_id: id })]);
      return made.rows[0]!.id;
    });
  } catch (e) {
    if ((e as { code?: string }).code === "23505") throw new ApiError(409, "unpark_in_progress", "This server is already being started");
    throw e;
  }
  try { await startWorker(ctx, id, jobId); } catch (e) {
    reportError(e, { stage: "machine_unpark.start", route: "machine_unpark" });
    await tenant(ctx, async (c) => {
      await c.query("UPDATE machine_park_jobs SET outcome = 'cancelled', finished_at = now() WHERE account_id = $1 AND id = $2 AND finished_at IS NULL", [acct(ctx), jobId]);
      await c.query("UPDATE managed_servers SET status = 'parked', status_at = now() WHERE account_id = $1 AND id = $2 AND status = 'starting'", [acct(ctx), id]);
    });
    throw e;
  }
  return { id, status: "starting", step: "creating" };
}
/** POST start/retry: resumes the failed job. A start that never booted or registered goes back to `creating` as a new attempt, which deletes its server first (P-21); the other steps resume where they failed. */
export async function retryUnpark(ctx: ServerCtx, rawId: string): Promise<UnparkView> {
  const id = parseId(rawId);
  needWorker();
  const got = await tenant(ctx, async (c) => {
    const before = (await c.query<{ id: string; failed_step: Step; failure_code: string }>(
      "SELECT id, failed_step, failure_code FROM machine_park_jobs WHERE account_id = $1 AND server_id = $2 AND direction = 'unpark' AND finished_at IS NULL AND failed_step IS NOT NULL AND cancel_requested_at IS NULL FOR UPDATE", [acct(ctx), id])).rows[0];
    if (before !== undefined) {
      // a start that never booted or registered, or that found two servers of its own, begins again as a new attempt (so the old servers are deleted first)
      const restart = before.failed_step === "booting" || before.failed_step === "registering" || before.failure_code === "server_ambiguous";
      await c.query("UPDATE machine_park_jobs SET step = $3, attempt = attempt + $4, failed_step = NULL, failure_code = NULL, substep = NULL, step_at = now() WHERE account_id = $1 AND id = $2", [acct(ctx), before.id, restart ? "creating" : before.failed_step, restart ? 1 : 0]);
      await c.query("UPDATE managed_servers SET status = 'starting', status_at = now(), failure_code = NULL WHERE account_id = $1 AND id = $2 AND status = 'parked'", [acct(ctx), id]);
      return { ...before, restart };
    }
    if ((await c.query("SELECT 1 FROM managed_servers WHERE account_id = $1 AND id = $2", [acct(ctx), id])).rowCount !== 1) throw new ApiError(404, "not_found", "no such server");
    return undefined;
  });
  if (got === undefined) throw new ApiError(409, "unpark_not_failed", "There is no failed start to retry");
  try { await startWorker(ctx, id, got.id); } catch (e) {
    reportError(e, { stage: "machine_unpark.retry_start", route: "machine_unpark" });
    await tenant(ctx, async (c) => {
      const back = await c.query("UPDATE machine_park_jobs SET failed_step = $3, failure_code = $4, step = $3, attempt = attempt - $5 WHERE account_id = $1 AND id = $2 AND failed_step IS NULL AND finished_at IS NULL", [acct(ctx), got.id, got.failed_step, got.failure_code, got.restart ? 1 : 0]);
      if (back.rowCount === 1) await c.query("UPDATE managed_servers SET status = 'parked', status_at = now(), failure_code = $3 WHERE account_id = $1 AND id = $2 AND status = 'starting'", [acct(ctx), id, got.failure_code]);
    });
    throw e;
  }
  return { id, status: "starting", step: got.restart ? "creating" : got.failed_step };
}
/** POST start/cancel: any time before the job finishes. It asks; the worker deletes the new server and revokes its code and runner, and the machine reads `parked` again. */
export async function cancelUnpark(ctx: ServerCtx, rawId: string): Promise<UnparkView> {
  const id = parseId(rawId);
  needWorker();
  const r = await tenant(ctx, async (c) => {
    const was = (await c.query<{ id: string; step: Step; at: string | null }>("SELECT id, step, cancel_requested_at::text AS at FROM machine_park_jobs WHERE account_id = $1 AND server_id = $2 AND direction = 'unpark' AND finished_at IS NULL FOR UPDATE", [acct(ctx), id])).rows[0];
    if (was === undefined) return undefined;
    await c.query("UPDATE machine_park_jobs SET cancel_requested_at = CASE WHEN failed_step IS NOT NULL THEN now() ELSE COALESCE(cancel_requested_at, now()) END WHERE account_id = $1 AND id = $2", [acct(ctx), was.id]);
    await c.query("UPDATE managed_servers SET status = 'starting', status_at = now() WHERE account_id = $1 AND id = $2 AND status = 'parked'", [acct(ctx), id]);
    return was;
  });
  if (r === undefined) throw new ApiError(404, "no_unpark", "There is no start to cancel");
  try { await startWorker(ctx, id, r.id); } catch (e) {
    reportError(e, { stage: "machine_unpark.cancel_start", route: "machine_unpark" });
    await tenant(ctx, (c) => c.query("UPDATE machine_park_jobs SET cancel_requested_at = $3::timestamptz WHERE account_id = $1 AND id = $2 AND finished_at IS NULL", [acct(ctx), r.id, r.at]));
    throw e;
  }
  return { id, status: "starting", step: r.step };
}
