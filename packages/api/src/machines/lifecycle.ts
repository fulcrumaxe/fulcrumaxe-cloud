import { ACCOUNT_LABEL, HetznerError, MANAGED_LABEL, MANAGED_LABEL_VALUE, createHetznerProvider, type HetznerClient } from "@fx/hetzner";
import { MachineOpsError } from "@fx/model-connection";
import { RunnerHttpError,revokeProvisioningToken, revokeRunner, type RunnerCloudDeps } from "@fx/runner-cloud";
import { withTenant } from "@fx/db/src/withTenant.js";
import { reportError } from "@fx/telemetry";
import { EPHEMERAL_KEY_LABEL } from "./ephemeralKey.js";
import { ApiError } from "../errors.js";
import { ADDRESS_RETRY_MINUTES, ADDRESS_WAIT_SECONDS, WORKSPACES_TIMEOUT_SECONDS, getsWorkspaces, publicAddressLimits } from "./workspaces.js";
import { addressNext, orderTimesToday, recordOrders } from "./addressCount.js";
import { PUBLIC_MAX_AGE_SECONDS } from "./publicMaxAge.js";
import { DELETE_REFUSAL_FRESH_MINUTES, DELETE_REFUSAL_GAP_HOURS, DELETE_REFUSAL_LASTS_HOURS,machineServerDeps, removeNames, reportCertificate, toApiError, tunnelConfigFor, withAddressLock, withHetznerClient,withHetznerServerClient, type ServerCtx } from "./servers.js";
import { TunnelError, answersFromOutside, hostsOf, renewCertificate,type TunnelHome } from "./tunnel.js";

/**
 * D#845 MC-7: what happens to a server after it is made. Three jobs, none of them in a request that a person waits on, except Delete, which is the person's own act.
 *
 *  - `advanceServer`: one look at a server that is not final, run by the queued status worker. It writes the status (creating, booting, registering, then ready or needs_claude_login) from Hetzner's
 *    state and from the registered runner, and past 35 minutes it marks the row failed. It is never run on a schedule: the create starts the worker, which sleeps between
 *    looks and stops at the first final status (push, not poll).
 *  - `deleteManagedServer`: refuses while projects are placed, revokes the runner and the provisioning token, deletes the server and then the firewall (a 404 counts as
 *    deleted), and writes the audit row. Idempotent: a repeat finishes what the first left, and a deleted row answers itself without calling anything.
 *  - `sweepOrphans`: every 6 hours per credential. A server that carries our label and has no row becomes an `orphaned` row; a row whose server Hetzner no longer has becomes
 *    `deleted`. It deletes nothing. It touches only servers that carry both of our labels, and only inside the Hetzner project of this account's own credential.
 */
export const REGISTRATION_TIMEOUT_SECONDS = 35 * 60;
/** How long a queued delete waits for a server's address lock; a press waits `ADDRESS_LOCK_WAIT_MS`. */
const QUEUED_DELETE_LOCK_WAIT_MS = 60_000;
// MC-6a1: a parked server and one being parked or started belong to their own jobs; the status worker never writes over them.
/** The statuses a park owns. The sweep leaves them alone (the server is gone from Hetzner on purpose, or the park is about to finish), and Delete refuses the first two. */
const PARK_OWNED = new Set(["parking", "park_failed", "parked", "starting"]);
const FINAL = new Set(["ready", "needs_claude_login", "deleting", "deleted", "failed", "orphaned", "parking", "parked", "starting", "park_failed"]);
/** Made for another account: the resource carries an `fx-account` that is not this one. One with no `fx-account` (made before the label existed) is not "another account's", and is never adopted either: see `sweepOrphans`. */
const otherAccount = (labels: Record<string, string>, accountId: string): boolean => labels[ACCOUNT_LABEL] !== undefined && labels[ACCOUNT_LABEL] !== accountId;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface StatusRow {
  status: string; provider_server_id: string | null; create_action_id: string | null; runner_id: string | null; age_seconds: number; heartbeated: boolean; model_auth_present: boolean | null;
  boot_stage: string | null; boot_stage_status: string | null; net_domain: string | null; net_hosts: string[] | null; stage_age_seconds: number | null;
  net_account_id: string | null; net_zone_id: string | null; address_failures: number;
}

/**
 * Whether a Workspaces server has had its time. One with a public address may wait up to three days for its certificate (`ws-address`), and what comes after that wait gets its hour from when the server
 * last reported a step, up to a limit on its whole age, so one that goes on reporting is still given up.
 */
function outOfTime(r: { age_seconds: number; stage_age_seconds: number | null; boot_stage: string | null; net_domain: string | null }): boolean {
  if (r.net_domain !== null && r.age_seconds > PUBLIC_MAX_AGE_SECONDS) return true;
  if (r.net_domain !== null && r.boot_stage === "ws-address") return r.age_seconds > ADDRESS_WAIT_SECONDS;
  return r.age_seconds > WORKSPACES_TIMEOUT_SECONDS && (r.net_domain === null || r.stage_age_seconds === null || r.stage_age_seconds > WORKSPACES_TIMEOUT_SECONDS);
}

/**
 * D#6: what is known about a Workspaces server, which has no runner. Its `ws-done` says setup finished. A private-only server can be reached by nothing outside its owner's network, so that is all there
 * is. A public address is ready only once it has also answered from here. Null while neither is so and no step has failed.
 */
async function workspacesVerdict(id: string, row: { runner_id: string | null; boot_stage: string | null; boot_stage_status: string | null; net_domain: string | null; net_hosts: string[] | null }): Promise<{ to: "ready" | "failed"; failure: string | null } | null> {
  if (!getsWorkspaces() || row.runner_id !== null) return null;
  if (row.boot_stage === "ws-done") {
    return row.net_domain === null || (await answersFromOutside(hostsOf(id, row.net_domain, row.net_hosts), machineServerDeps.publicFetch)) ? { to: "ready", failure: null } : null;
  }
  return row.boot_stage_status === "failed" ? { to: "failed", failure: "workspaces_step_failed" } : null;
}
/** Why a Workspaces server that ran out of time did. */
const silentOrUnreachable = (bootStage: string | null): string => (bootStage === "ws-done" || bootStage === "ws-address" ? "workspaces_unreachable" : "workspaces_silent");

/** One look at one server. `final` is true once the worker has nothing more to do; `delaySeconds` is how long it sleeps before the next look. */
export async function advanceServer(ctx: ServerCtx, serverId: string): Promise<{ final: boolean; status: string; delaySeconds: number }> {
  const { accountId, userId } = ctx.principal;
  const read = () => withTenant(ctx.pool, accountId, userId, async (c) => (await c.query<StatusRow>(
    `SELECT s.status, s.provider_server_id, s.create_action_id, s.runner_id, extract(epoch FROM now() - s.created_at)::float8 AS age_seconds,
            COALESCE(r.last_seen_at IS NOT NULL AND r.revoked_at IS NULL, false) AS heartbeated, r.model_auth_present, s.boot_stage, s.boot_stage_status, s.net_domain, s.net_hosts, s.net_account_id, s.net_zone_id, s.address_failures, extract(epoch FROM now() - s.boot_stage_at)::float8 AS stage_age_seconds
       FROM managed_servers s LEFT JOIN runners r ON r.account_id = s.account_id AND r.id = s.runner_id
      WHERE s.account_id = $1 AND s.id = $2`, [accountId, serverId])).rows[0]);
  /** Moves the status only from the one the worker saw, so a delete that began in between is never overwritten. */
  const move = (from: string, to: string, failure: string | null = null) => withTenant(ctx.pool, accountId, userId, (c) =>
    c.query(`UPDATE managed_servers SET status = $4, status_at = now(), failure_code = $5 WHERE account_id = $1 AND id = $2 AND status = $3`, [accountId, serverId, from, to, failure]));
  let row = await read();
  if (!row || FINAL.has(row.status)) return { final: true, status: row?.status ?? "deleted", delaySeconds: 0 };
  // D#845 MC-8a: the linked runner's hello says whether the machine is signed in to Claude: yes is `ready`, no is `needs_claude_login` (the sign-in link takes it from there). A runner that has not said
  // keeps the row `registering` (never read as signed in). After this the card's sign-in state is read from the runner's own fact on each read, and no status is written for it again.
  if (row.runner_id !== null && row.heartbeated && row.model_auth_present !== null) {
    const to = row.model_auth_present ? "ready" : "needs_claude_login";
    await move(row.status, to);
    return { final: true, status: to, delaySeconds: 0 };
  }
  const said = await workspacesVerdict(serverId, row);
  if (said !== null) {
    await move(row.status, said.to, said.failure);
    return { final: true, status: said.to, delaySeconds: 0 };
  }
  if (row.provider_server_id !== null && (row.status === "creating" || row.status === "booting")) {
    const providerId = Number(row.provider_server_id);
    try {
      await withHetznerClient(ctx, async (client: HetznerClient) => {
        if (row!.status === "creating") {
          if ((await client.getServer(providerId)).status !== "running") return;
          await move("creating", "booting");
          row = { ...row!, status: "booting" };
        }
        // The create action finishing is what the person's server being up means. A create that found an earlier server stored no action: that server is already made.
        const action = row!.create_action_id === null ? null : await client.getAction(Number(row!.create_action_id));
        if (action?.status === "error") await move("booting", "failed", "hetzner_action_failed");
        else if (action === null || action.status === "success") await move("booting", "registering");
      });
    } catch (e) {
      if (e instanceof HetznerError && e.code === "not_found") await move(row!.status, "failed", "server_missing");
      // fx-swallow-ok: Hetzner or the stored token could not be read this time (down, rate limited, token revoked); the next look tries again, and the 35-minute rule below does not depend on it
    }
  }
  const now = await read();
  if (!now || FINAL.has(now.status)) return { final: true, status: now?.status ?? "deleted", delaySeconds: 0 };
  const workspaces = getsWorkspaces() && now.runner_id === null;
  // A certificate ask that failed is made again from here once its wait is over, so the server does not stand without one until somebody presses.
  if (workspaces && now.boot_stage === "ws-address" && now.net_domain !== null && now.address_failures > 0) {
    try {
      await askForCertificate(ctx, serverId, now.net_domain, homeOf(now), "status_worker", 0);
    } catch (e) {
      // Not due, the day's number reached, or someone else has the lock: the next look asks. A refusal is already reported and counted.
      if (!(e instanceof ApiError) && !(e instanceof TunnelError)) reportError(e, { stage: "machine_server.certificate_again", route: "status_worker" });
    }
  }
  if (workspaces ? outOfTime(now) : now.age_seconds > REGISTRATION_TIMEOUT_SECONDS) {
    await move(now.status, "failed", workspaces ? silentOrUnreachable(now.boot_stage) : "registration_timeout");
    return { final: true, status: "failed", delaySeconds: 0 };
  }
  // A wait that has already gone on for long is looked at less often.
  const longWait = now.boot_stage === "ws-address" && now.age_seconds > 1200;
  return { final: false, status: now.status, delaySeconds: now.age_seconds < 300 ? 15 : longWait ? 300 : 60 };
}

export const runnerDeps = (ctx: ServerCtx): RunnerCloudDeps => ({ appUserPool: ctx.pool, origin: machineServerDeps.getOrigin() ?? "", failRunnerLeases: machineServerDeps.failRunnerLeases ?? null });
/** A runner or token that is already gone or used answers 404: it can no longer be redeemed, which is what a revoke is for. Anything else is an error. */
export async function revokeQuietly(f: () => Promise<unknown>, leasesMayWait = false): Promise<void> {
  try { await f(); } catch (e) {
    if (e instanceof RunnerHttpError && e.status === 404) return;
    // The sweep: the runner is revoked and its server is gone; runs it held fail when the lease sweep reaches them, so that answer must not stop the sweep.
    if (leasesMayWait && e instanceof RunnerHttpError && e.code === "leases_not_failed") return;
    throw toApiError(e);
  }
}
/** True while a create with this key is running: it holds an advisory lock for the whole create, and a create that was killed lets it go with its connection. */
async function createInFlight(ctx: ServerCtx, key: string | null): Promise<boolean> {
  if (key === null) return false;
  const { rows } = await ctx.pool.query<{ got: boolean }>("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS got", [`machine-server-create:${ctx.principal.accountId}:${key}`]);
  return rows[0]?.got !== true;
}

/** The account's connected Hetzner credential is the one that made the server, or 409 `credential_changed`. Writes nothing. */
export async function requireCredential(ctx: ServerCtx, credentialId: string): Promise<void> {
  const { accountId, userId } = ctx.principal;
  const active = await withTenant(ctx.pool, accountId, userId, async (c) => (await c.query<{ id: string }>(`SELECT id FROM machine_provider_credentials WHERE account_id = $1 AND provider = 'hetzner_cloud' AND removed_at IS NULL`, [accountId])).rows[0]?.id);
  if (active !== credentialId) throw new ApiError(409, "credential_changed", "The Hetzner token that made this server is no longer connected. Connect it again to delete the server");
}

/** Ruling 99's sentence. One constant, so the route, the sheet and the tests read the same words. */
export const NOT_IN_TOKEN_PROJECT_MESSAGE = "This server isn't in the Hetzner project of the connected token. Connect the token for the project it was made in, or delete it in the Hetzner Console.";

/**
 * The delete path's token check. The connected token is the one that made the server (same credential id): fine. No token connected: 409 `credential_changed`, nothing used. A
 * DIFFERENT token connected (a reconnect makes a new id, even for the same token): Hetzner is asked through the CURRENT token (the row's own credential is the old, removed one, so
 * the by-server door cannot be used), and only a server that carries our managed label AND this row's id is rebound to the current credential, in one transaction with its audit row.
 * Not found, or a label that does not match: 409 `server_not_in_token_project`, and nothing is deleted. A row with no Hetzner server id is looked up by the same labels.
 * Returns the credential id the row follows from now on (the connected one).
 */
export async function ensureCredential(ctx: ServerCtx, s: { id: string; credential_id: string; provider_server_id: string | null }): Promise<string> {
  const { accountId, userId } = ctx.principal;
  const active = await withTenant(ctx.pool, accountId, userId, async (c) => (await c.query<{ id: string }>(`SELECT id FROM machine_provider_credentials WHERE account_id = $1 AND provider = 'hetzner_cloud' AND removed_at IS NULL`, [accountId])).rows[0]?.id);
  if (active === s.credential_id) return active;
  if (active === undefined) throw new ApiError(409, "credential_changed", "The Hetzner token that made this server is no longer connected. Connect it again to delete the server");
  const ours = (l: { labels: Record<string, string> }): boolean => l.labels[MANAGED_LABEL] === MANAGED_LABEL_VALUE && l.labels["fx-server"] === s.id && !otherAccount(l.labels, accountId);
  let found: boolean;
  try {
    found = await withHetznerClient(ctx, async (client) => {
      if (s.provider_server_id !== null) {
        const server = await client.getServer(Number(s.provider_server_id)).catch((e: unknown) => {
          if (e instanceof HetznerError && e.code === "not_found") return null;
          throw e;
        });
        return server !== null && ours(server);
      }
      if ((await client.listServers({ labelSelector: `fx-server=${s.id}` })).some(ours)) return true;
      return (await client.listFirewalls({ labelSelector: `fx-server=${s.id}` })).some(ours);
    });
  } catch (e) {
    throw toApiError(e);
  }
  if (!found) throw new ApiError(409, "server_not_in_token_project", NOT_IN_TOKEN_PROJECT_MESSAGE);
  // Both labels match: the row follows the token. The update names the account and the old credential, so a row that moved meanwhile is not touched; the audit row is in the same transaction.
  try {
    await withTenant(ctx.pool, accountId, userId, async (c) => {
      // A sweep of the new token may already hold this very Hetzner server as an orphan row (the unique index is on credential and server id). That duplicate is only a leftover: it is retired
      // (deleted, unlinked) so this row, which has the history, is the one that holds the server.
      if (s.provider_server_id !== null) {
        await c.query(
          `UPDATE managed_servers SET status = 'deleted', status_at = now(), deleted_at = COALESCE(deleted_at, now()), deleted_by = COALESCE(deleted_by, $5), provider_server_id = NULL
            WHERE account_id = $1 AND credential_id = $2 AND provider_server_id = $3 AND id <> $4 AND status IN ('orphaned', 'deleted') AND runner_id IS NULL AND provider_firewall_id IS NULL`,
          [accountId, active, s.provider_server_id, s.id, userId]);
      }
      const moved = await c.query(`UPDATE managed_servers SET credential_id = $3 WHERE account_id = $1 AND id = $2 AND credential_id = $4 AND status <> 'deleted'`, [accountId, s.id, active, s.credential_id]);
      if (moved.rowCount !== 1) throw new ApiError(409, "credential_changed", "The Hetzner token changed while this was being checked. Try again");
      await c.query("SELECT audit_write('machine_server.credential_rebound', $1::jsonb)", [JSON.stringify({ server_id: s.id, from_credential_id: s.credential_id, credential_id: active })]);
    });
  } catch (e) {
    if (typeof e === "object" && e !== null && (e as { code?: unknown }).code === "23505") throw new ApiError(409, "credential_changed", "The Hetzner token changed while this was being checked. Try again");
    throw e;
  }
  return active;
}

/**
 * MC-12: a delete that ended without deleting. A row set to `deleting` becomes `failed` with the closed code (the Servers tab shows Failed, and Delete finishes it); any other row is left alone.
 * `markedAt` is the `status_at` text the caller's own mark returned: given, only that very mark is turned to `failed`, so a row that a run (or another request) has marked since is not
 * touched. The queued run passes none, because it owns the row.
 */
export async function markDeleteFailed(ctx: ServerCtx, serverId: string, code: string, markedAt?: string): Promise<void> {
  const { accountId, userId } = ctx.principal;
  const word = /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : "delete_failed";
  // A row with no Hetzner server id whose create never ended clearly stays `cleanup_failed`, whether or not the firewall id was kept: that word is why the next Delete still asks Hetzner by label
  // instead of saying "deleted". A stopped machine also has no server id, and its snapshots tell it apart.
  const set = `UPDATE managed_servers SET status = 'failed', status_at = now(),
    failure_code = CASE WHEN provider_server_id IS NULL AND COALESCE(failure_code, 'cleanup_failed') = 'cleanup_failed'
      AND NOT EXISTS (SELECT 1 FROM machine_snapshots s WHERE s.account_id = managed_servers.account_id AND s.server_id = managed_servers.id AND s.deleted_at IS NULL) THEN 'cleanup_failed' ELSE $3 END
    WHERE account_id = $1 AND id = $2 AND status = 'deleting'`;
  await withTenant(ctx.pool, accountId, userId, (c) => markedAt === undefined
    ? c.query(set, [accountId, serverId, word])
    : c.query(`${set} AND status_at::text = $4`, [accountId, serverId, word, markedAt]));
}

/** The longest a delete run holds a server at `deleting` (a soft bound: see the comment in projectServer.ts). A plain Delete is refused inside it, and so is the token's removal. */
export const DELETE_RUN_MAX_MINUTES = 30;

export interface DeleteInput {
  removeProjects: boolean;
  /** Only the queued "Also delete server" run sets this: it owns a `deleting` row, so its tries are not refused by it. */
  fromRun?: boolean;
  /** Called with the `status_at` text of this call's own mark, when it made one. The route uses it to fail only that mark. */
  onMarked?: (markedAt: string) => void;
  /** D#6, machines profile: "Remove it here anyway". Deleted as usual where Hetzner can be asked; where it cannot, our names are removed and the row is retired without saying the server is gone. */
  removeAnyway?: boolean;
}
/** `removed`: taken off the account without being able to ask Hetzner, so the server may still be there. */
export interface DeleteResult { id: string; status: "deleted" | "removed"; already_deleted: boolean }

/**
 * "Cannot reach" is only a dead or removed token (or one of another project), or no answer after the client's own retries. Any other refusal is an answer: the row stays until it has lasted
 * DELETE_REFUSAL_LASTS_HOURS.
 */
const UNREACHED_CODES = new Set(["credential_changed", "credential_invalid", "server_not_in_token_project", "not_connected", "hetzner_unauthorized", "hetzner_unavailable", "hetzner_server_error"]);
/** The code of a refusal that came from Hetzner or the token, or null for one of our own (projects placed, a park in progress) and for anything unexpected. */
const hetznerRefusal = (e: unknown): string | null => {
  if (e instanceof MachineOpsError) return e.code;
  return e instanceof ApiError && (e.code.startsWith("hetzner_") || e.code === "not_an_orphan" || UNREACHED_CODES.has(e.code)) ? e.code : null;
};
interface DeleteRow {
  status: string; credential_id: string; provider_server_id: string | null; provider_firewall_id: string | null; runner_id: string | null; provisioning_token_id: string | null;
  failure_code: string | null; idempotency_key: string | null; run_owned: boolean; net_domain: string | null; net_account_id: string | null; net_zone_id: string | null; net_hosts: string[] | null; net_gone_at: Date | null;
}
/** Where the row's public names were made, or null when the row does not say. */
const homeOf = (r: { net_account_id: string | null; net_zone_id: string | null; net_hosts: string[] | null }): TunnelHome | null =>
  r.net_account_id === null || r.net_zone_id === null ? null : { accountId: r.net_account_id, zoneId: r.net_zone_id, hosts: r.net_hosts };

/** Owner or admin (the route enforces it, and opening the token checks it again). Returns once the server and its firewall are gone from Hetzner and the row says so. */
export async function deleteManagedServer(ctx: ServerCtx, id: string, input: DeleteInput): Promise<DeleteResult> {
  if (!UUID.test(id)) throw new ApiError(400, "invalid_request", "the server id is not valid");
  const { accountId, userId } = ctx.principal;
  const inTx = <T>(f: (c: import("pg").PoolClient) => Promise<T>): Promise<T> => withTenant(ctx.pool, accountId, userId, f);
  const row = await inTx(async (c) => (await c.query<DeleteRow>(
    `SELECT status, credential_id, provider_server_id, provider_firewall_id, runner_id, provisioning_token_id, failure_code, idempotency_key, net_domain, net_account_id, net_zone_id, net_hosts, net_gone_at,
            (status = 'deleting' AND status_at > now() - make_interval(mins => $3::int)) AS run_owned FROM managed_servers WHERE account_id = $1 AND id = $2`, [accountId, id, DELETE_RUN_MAX_MINUTES])).rows[0]);
  if (!row) throw new ApiError(404, "not_found", "no such server");
  if (row.status === "deleted") return { id, status: "deleted", already_deleted: true };
  // A park is walking this row (or failed and waits for Retry or Cancel): Delete would race it. Cancel the stop, or finish it, first.
  // MC-6a2: `starting` is a start in progress, and an open park job is a park or start that still needs its snapshot: neither is deleted under it.
  if (row.status === "parking" || row.status === "park_failed" || row.status === "starting") throw new ApiError(409, "park_in_progress", "This server is being stopped or started. Cancel or finish that first");
  if ((await inTx((c) => c.query("SELECT 1 FROM machine_park_jobs WHERE account_id = $1 AND server_id = $2 AND finished_at IS NULL LIMIT 1", [accountId, id]))).rowCount === 1) throw new ApiError(409, "park_in_progress", "This server is being stopped or started. Cancel or finish that first");
  // MC-6a2 (P-14): the machine's own snapshots, by the account's own rows. A parked machine has no server, only these (and its firewall); a running one may hold the restore point the last start kept.
  const snapshots = await inTx(async (c) => (await c.query<{ id: string; provider_image_id: string }>(
    "SELECT id, provider_image_id FROM machine_snapshots WHERE account_id = $1 AND server_id = $2 AND deleted_at IS NULL ORDER BY created_at, id", [accountId, id])).rows);
  // A `deleting` row inside the run's window belongs to a delete that is going on (the queued run, or another request): a plain Delete leaves it alone, so it cannot fail or re-mark it. The run itself
  // passes `fromRun`. An older row has no delete behind it (a killed run, a crashed request), and Delete finishes it.
  if (row.run_owned && input.fromRun !== true) throw new ApiError(409, "server_deleting", "This server is already being deleted");
  // While the create is still running there is nothing to delete here, and a delete now would leave the server it is about to make without a row. A create that was killed
  // (a timeout, a crash, a deploy) leaves the row `creating` with no id and no lock held: then Delete goes on and finds the server by its label.
  if (row.status === "creating" && row.provider_server_id === null && (await createInFlight(ctx, row.idempotency_key))) throw new ApiError(409, "server_creating", "This server is still being created. Try again in a minute");
  if (input.removeAnyway && !getsWorkspaces()) throw new ApiError(422, "validation_failed", "This deployment doesn't remove a server without deleting it.");
  // D#6: set once Hetzner turns out to be out of reach; nothing more is asked of it after that.
  let unreached = false;
  const orUnreached = async (e: unknown): Promise<void> => {
    const said = toApiError(e);
    const code = hetznerRefusal(said);
    if (code === null) throw said;
    let allowed = UNREACHED_CODES.has(code);
    // An answer that is a refusal starts the clock; once it has lasted, the person is not locked in by it.
    if (!allowed) {
      // Lasted: first refused a day or more ago, never with more than the gap between two, and refused before this press within the last hour.
      allowed = (await inTx((c) => c.query<{ lasted: boolean }>(
        `WITH was AS (SELECT delete_refused_since AS since, delete_refused_last AS last FROM managed_servers WHERE account_id = $1 AND id = $2 FOR UPDATE)
         UPDATE managed_servers m SET delete_refused_since = CASE WHEN was.since IS NULL OR COALESCE(was.last, was.since) < now() - make_interval(hours => $4::int) THEN now() ELSE was.since END, delete_refused_last = now()
           FROM was WHERE m.account_id = $1 AND m.id = $2
         RETURNING COALESCE(m.delete_refused_since <= now() - make_interval(hours => $3::int) AND was.last >= now() - make_interval(mins => $5::int), false) AS lasted`,
        [accountId, id, DELETE_REFUSAL_LASTS_HOURS, DELETE_REFUSAL_GAP_HOURS, DELETE_REFUSAL_FRESH_MINUTES]))).rows[0]?.lasted === true;
    }
    if (!input.removeAnyway || !allowed) throw said;
    unreached = true;
  };
  const ownedBy = (l: { labels: Record<string, string> }): boolean => l.labels[MANAGED_LABEL] === MANAGED_LABEL_VALUE && l.labels["fx-server"] === id;
  // No server id means we do not know there is no server: it is looked up by label before anything is called deleted, whether or not the firewall id was kept.
  const byLabel = row.provider_server_id === null && row.provisioning_token_id !== null && (row.status === "creating" || row.status === "deleting" || row.failure_code === "cleanup_failed");

  // An orphan that is linked to a Hetzner server: the sweep found it by our label, but the label may have been taken off since. A server that no longer says it is ours is not
  // deleted from here, by either route (this one and delete-orphan). Gone at Hetzner is fine (404 is done).
  const checkOrphan = async (): Promise<void> => {
    if (row.status !== "orphaned" || row.provider_server_id === null) return;
    // A live row of this account holds the same Hetzner server (a token reconnect can leave the real machine behind a second, orphaned row): the real row owns it, and Delete on the copy would kill the machine.
    const holder = await inTx((c) => c.query(
      `SELECT 1 FROM managed_servers WHERE account_id = $1 AND provider_server_id = $2 AND id <> $3 AND status NOT IN ('deleted', 'orphaned') LIMIT 1`, [accountId, row.provider_server_id, id]));
    if (holder.rowCount === 1) throw new ApiError(409, "not_an_orphan", "This row is a copy of a server that another row of this account still holds. The next server check removes the copy, so there is nothing to delete here");
    const labels = await withHetznerServerClient(ctx, row.provider_server_id, (client) => client.getServer(Number(row.provider_server_id)).then((s) => s.labels, (e: unknown) => {
      if (e instanceof HetznerError && e.code === "not_found") return null;
      throw e;
    }));
    if (labels !== null && labels[MANAGED_LABEL] !== MANAGED_LABEL_VALUE) throw new ApiError(409, "not_an_orphan", "That server no longer carries our label, so it isn't deleted from here");
    // PH-4.10a: read live just now, the label must also name THIS account. A server another account made (a project two accounts share), or one made before the label existed, is not deleted from here.
    if (labels !== null && labels[ACCOUNT_LABEL] !== accountId) {
      // A server made before the label existed is ours only on the same proof the snapshot sweep uses: its `fx-server` names a row of this account.
      const named = labels[ACCOUNT_LABEL] === undefined && labels["fx-server"] !== undefined && UUID.test(labels["fx-server"])
        && (await inTx((c) => c.query("SELECT 1 FROM managed_servers WHERE account_id = $1 AND id = $2", [accountId, labels["fx-server"]]))).rowCount === 1;
      if (!named) throw new ApiError(409, "not_an_orphan", "That server was not made for this account, so it isn't deleted from here");
    }
    // The server's own `fx-server` label names the row whose firewall this delete also removes. When that is another row of this account, it must be one with nothing left to start: a live or parked row (or one with an open park or start job) keeps its server and firewall.
    const target = labels?.["fx-server"];
    if (target !== undefined && target !== id && UUID.test(target)) {
      const other = await inTx(async (c) => ({
        status: (await c.query<{ status: string }>("SELECT status FROM managed_servers WHERE account_id = $1 AND id = $2", [accountId, target])).rows[0]?.status,
        open: (await c.query("SELECT 1 FROM machine_park_jobs WHERE account_id = $1 AND server_id = $2 AND finished_at IS NULL LIMIT 1", [accountId, target])).rowCount === 1,
      }));
      if (other.status !== undefined && (other.open || !["deleted", "failed", "orphaned"].includes(other.status))) throw new ApiError(409, "not_an_orphan", "That server belongs to another server row of this account that is still in use, so it isn't deleted from here");
    }
  }

  await checkOrphan().catch(orUnreached);

  // 0. The token. The server belongs to the Hetzner project of the credential that made it; another token (or none) must never be used to delete it. This is checked before anything
  // is changed (projects, runner, token), so a refusal leaves everything as it was and the person can connect the right token and try again.
  // orUnreached rethrows everything but "we cannot reach Hetzner" on a removal the person asked for anyway.
  if (!unreached && (row.provider_server_id !== null || row.provider_firewall_id !== null || byLabel || snapshots.length > 0)) await ensureCredential(ctx, { id, credential_id: row.credential_id, provider_server_id: row.provider_server_id }).then(() => {}, orUnreached);

  // 1. Projects. A server whose runner holds a placement is not deleted unless the person said to remove them too.
  if (row.runner_id !== null) {
    const placed = () => inTx(async (c) => Number((await c.query<{ n: string }>(`SELECT count(*) AS n FROM project_placements WHERE account_id = $1 AND runner_id = $2`, [accountId, row.runner_id])).rows[0]!.n));
    if ((await placed()) > 0) {
      if (!input.removeProjects) throw new ApiError(409, "projects_placed", "Projects are placed on this server. Remove them first, or choose to remove them with it");
      if (!machineServerDeps.removeProjects) throw new ApiError(409, "project_removal_unavailable", "Removing the projects with the server isn't available yet. Remove them first");
      await machineServerDeps.removeProjects(ctx, row.runner_id);
      if ((await placed()) > 0) throw new ApiError(409, "projects_placed", "Projects are still placed on this server");
    }
  }
  // A row that began as a create has a token; an orphan found by the sweep does not and has no `deleting` step. A sweep-returned orphan that kept its token does, and a "kept" mark
  // (only valid while orphaned or deleted) is cleared by the same update, so the CHECK keeps its meaning.
  // The mark is compare-and-set on the status read above: a run that began between the read and here makes this call answer 409 instead of taking its row over.
  if (row.provisioning_token_id !== null) {
    const marked = await inTx((c) => c.query<{ at: string }>(
      `UPDATE managed_servers SET status = 'deleting', status_at = now(), kept_at = NULL, kept_by = NULL WHERE account_id = $1 AND id = $2 AND status = $3 RETURNING status_at::text AS at`, [accountId, id, row.status]));
    if (marked.rowCount !== 1) throw new ApiError(409, "server_deleting", "This server changed while it was being deleted. Check the Servers tab, then try again");
    input.onMarked?.(marked.rows[0]!.at);
  }

  // 2. The runner and the token: both are made useless before the machine goes, so neither can be used from a copy of its secrets.
  // Each has its own try: a runner that is already gone answers 404, and the token must still be revoked.
  const deps = runnerDeps(ctx);
  if (row.runner_id !== null) await revokeQuietly(() => revokeRunner(deps, ctx.principal, row.runner_id!));
  if (row.provisioning_token_id !== null) await revokeQuietly(() => revokeProvisioningToken(deps, ctx.principal, row.provisioning_token_id!));

  // 3. Hetzner: the server, then the firewall (Hetzner refuses to delete a firewall that is still applied). A 404 on either is deleted.
  if (!unreached && (row.provider_server_id !== null || row.provider_firewall_id !== null || byLabel)) {
    try {
      const door = row.provider_server_id !== null ? (f: (client: HetznerClient) => Promise<void>) => withHetznerServerClient(ctx, row.provider_server_id!, f) : (f: (client: HetznerClient) => Promise<void>) => withHetznerClient(ctx, f);
      // A row with a Hetzner server id opens the token for that server through the machine-ops reader, which refuses an id that is not this account's.
      await door(async (client) => {
        // A row with no server id (a create that was killed or ended unclearly) is found by the label its server and firewall were made with: both labels, and this row's id.
        const servers = row.provider_server_id !== null ? [Number(row.provider_server_id)] : byLabel ? (await client.listServers({ labelSelector: `fx-server=${id}` })).filter(ownedBy).map((s) => s.id) : [];
        let firewalls: number[] = [];
        if (row.provider_firewall_id !== null) firewalls = [Number(row.provider_firewall_id)];
        else if (byLabel) firewalls = (await client.listFirewalls({ labelSelector: `fx-server=${id}` })).filter(ownedBy).map((f) => f.id);
        else if (row.provider_server_id !== null) {
          // A row with a server and no firewall id (an adopted orphan): its server's own label names the create that made the firewall.
          const made = await client.getServer(Number(row.provider_server_id)).then((s) => s.labels["fx-server"], (e: unknown) => { if (e instanceof HetznerError && e.code === "not_found") return undefined; throw e; });
          if (made !== undefined) firewalls = (await client.listFirewalls({ labelSelector: `fx-server=${made}` })).filter((f) => f.labels[MANAGED_LABEL] === MANAGED_LABEL_VALUE && f.labels["fx-server"] === made).map((f) => f.id);
        }
        for (const serverId of servers) {
          const action = await client.deleteServer(serverId);
          for (let i = 0; action !== null && i < 10; i++) {
            if ((await client.getAction(action.id)).status !== "running") break;
            await new Promise((r) => setTimeout(r, machineServerDeps.actionWaitMs ?? 1000));
          }
        }
        for (const firewallId of firewalls) await client.deleteFirewall(firewallId);
      });
    } catch (e) { // fx-swallow-ok: orUnreached rethrows all but "Hetzner cannot be reached" on a removal asked for anyway
      await orUnreached(e);
    }
  }

  // 3b. The snapshots (MC-6a2). Only an image id the account's own rows hold for THIS server, and only while it still carries this server's label: an image that lost it is no longer ours to delete, and its row is retired
  // without touching it. A 404 is gone. A repeat finds the rows already marked and does nothing; a failure leaves the rest for the next try (the row is still `deleting` or unchanged).
  if (!unreached && snapshots.length > 0) {
    try {
      await withHetznerClient(ctx, async (client) => {
        for (const snap of snapshots) {
          const image = await client.getImage(Number(snap.provider_image_id)).catch((e: unknown) => {
            if (e instanceof HetznerError && e.code === "not_found") return null;
            throw e;
          });
          if (image !== null && image.type === "snapshot" && image.labels["fx-server-id"] === id) await client.deleteImage(image.id);
          await inTx((c) => c.query("UPDATE machine_snapshots SET deleted_at = now() WHERE account_id = $1 AND server_id = $2 AND id = $3 AND deleted_at IS NULL", [accountId, id, snap.id]));
        }
      });
    } catch (e) { // fx-swallow-ok: orUnreached rethrows all but "Hetzner cannot be reached" on a removal asked for anyway
      await orUnreached(e);
    }
  }
  // Hetzner did its part: an earlier refusal is over.
  if (!unreached) await inTx((c) => c.query("UPDATE managed_servers SET delete_refused_since = NULL, delete_refused_last = NULL WHERE account_id = $1 AND id = $2 AND delete_refused_since IS NOT NULL", [accountId, id]));

  // 3c. D#6: the public address. After the server, so that a delete stopped by Cloudflare leaves nothing billed; the row is not `deleted` until the names are gone, and Delete can be pressed again.
  if (row.net_domain !== null && row.net_gone_at === null) {
    try {
      // A queued delete waits longer than a press for someone else to finish with the address: nobody is watching it, and one that gives up is tried again.
      await removeNames(ctx, id, row.net_domain, homeOf(row), input.fromRun === true ? machineServerDeps.addressLockWaitMs ?? QUEUED_DELETE_LOCK_WAIT_MS : undefined);
    } catch (e) {
      throw toApiError(e);
    }
  }

  // 4. The row and the audit entry, together.
  await inTx(async (c) => {
    const retired = await c.query(`UPDATE managed_servers SET status = 'deleted', status_at = now(), deleted_at = now(), deleted_by = $3 WHERE account_id = $1 AND id = $2 AND status <> 'deleted'`, [accountId, id, userId]);
    // Another request finished first: its audit row stands.
    if (retired.rowCount !== 1) return;
    await c.query("SELECT audit_write($1, $2::jsonb)", unreached
      ? ["server.removed_unconfirmed", JSON.stringify({ server_id: id, hetzner_id: row.provider_server_id })]
      : ["server.deleted", JSON.stringify({ server_id: id })]);
  });
  return { id, status: unreached ? "removed" : "deleted", already_deleted: false };
}

/**
 * PH-4.10a: a live row of an older credential whose server the new token's sweep can see follows the new credential, in one transaction with its audit row. A leftover orphan row the new token's
 * sweep made earlier for the same server (the unique index is per credential and server id) is retired first, as `ensureCredential` does. The update names the account and the old credential.
 */
async function rebindToCredential(ctx: ServerCtx, row: { id: string; credential_id: string; status: string }, credentialId: string, providerServerId: string): Promise<void> {
  const { accountId, userId } = ctx.principal;
  await withTenant(ctx.pool, accountId, userId, async (c) => {
    await c.query(
      `UPDATE managed_servers SET status = 'deleted', status_at = now(), deleted_at = COALESCE(deleted_at, now()), deleted_by = COALESCE(deleted_by, $5), provider_server_id = NULL
        WHERE account_id = $1 AND credential_id = $2 AND provider_server_id = $3 AND id <> $4 AND status IN ('orphaned', 'deleted') AND runner_id IS NULL AND provider_firewall_id IS NULL`,
      [accountId, credentialId, providerServerId, row.id, userId]);
    const moved = await c.query(`UPDATE managed_servers SET credential_id = $3 WHERE account_id = $1 AND id = $2 AND credential_id = $4 AND status <> 'deleted'`, [accountId, row.id, credentialId, row.credential_id]);
    if (moved.rowCount === 1) await c.query("SELECT audit_write('machine_server.credential_rebound', $1::jsonb)", [JSON.stringify({ server_id: row.id, from_credential_id: row.credential_id, credential_id: credentialId })]);
  });
}

/**
 * "Try again" for a server that waits for its public address: a certificate is asked for anew (unless an active one is there), and the server is followed again. Nothing at Hetzner is touched: the
 * server itself goes on looking for its names. Owner or admin.
 */
export async function retryPublicAddress(ctx: ServerCtx, id: string): Promise<{ id: string; certificate: "there" | "ordered" }> {
  if (!UUID.test(id)) throw new ApiError(400, "invalid_request", "the server id is not valid");
  const { accountId, userId } = ctx.principal;
  const inTx = <T>(f: (c: import("pg").PoolClient) => Promise<T>): Promise<T> => withTenant(ctx.pool, accountId, userId, f);
  const row = await inTx(async (c) => (await c.query<{ status: string; boot_stage: string | null; net_domain: string | null; net_account_id: string | null; net_zone_id: string | null; net_hosts: string[] | null; net_gone_at: Date | null }>(
    "SELECT status, boot_stage, net_domain, net_account_id, net_zone_id, net_hosts, net_gone_at FROM managed_servers WHERE account_id = $1 AND id = $2", [accountId, id])).rows[0]);
  if (!row) throw new ApiError(404, "not_found", "no such server");
  if (!getsWorkspaces() || row.net_domain === null || !stillWaits(row)) throw notWaitingError();
  const domain = row.net_domain;
  const follow = async (): Promise<void> => {
    try { await machineServerDeps.startStatusWorker?.({ accountId, userId, serverId: id }); } catch (e) { reportError(e, { stage: "machine_server.start_status_worker", route: "/api/v1/machine-servers/{id}/address-retry" }); }
  };
  let certificate: "there" | "ordered";
  try {
    // A press never queues behind another one: the lock is taken at once or not at all.
    certificate = await askForCertificate(ctx, id, domain, homeOf(row), "/api/v1/machine-servers/{id}/address-retry", 0);
  } catch (e) {
    if (e instanceof ApiError) throw e;
    // A refused order is asked again by the server's worker, after its wait.
    await follow();
    throw toApiError(e);
  }
  await follow();
  return { id, certificate };
}

const stillWaits = (r: { status: string; boot_stage: string | null; net_gone_at: Date | null }): boolean => r.net_gone_at === null && r.boot_stage === "ws-address" && ["creating", "booting", "installing", "registering"].includes(r.status);
const notWaitingError = (): ApiError => new ApiError(409, "address_not_waiting", "This server isn't waiting for its public address. Refresh the list");

/**
 * One certificate ask for a server that waits, by a press or by its status worker. Under the server's lock: a Delete that began since has marked the row or removed the names, and one that begins now
 * waits and takes this certificate with it. What happened is written down in the same transaction, which commits before an error is thrown. Every failed ask makes the next wait longer; every order
 * Cloudflare answered, taken or refused, counts into the account's certificate orders a day, and one that failed for our own reasons or an outage does not. An accepted order ends the failures.
 */
async function askForCertificate(ctx: ServerCtx, id: string, domain: string, home: TunnelHome | null, route: string, lockWaitMs?: number): Promise<"there" | "ordered"> {
  const { accountId } = ctx.principal;
  const said = await withAddressLock(ctx, id, async (c): Promise<{ asked: "there" | "ordered" } | { refused: TunnelError }> => {
    const now = (await c.query<{ status: string; boot_stage: string | null; net_gone_at: Date | null; recent: boolean; failures: number; failed_at: Date | null; created_at: Date }>(
      `SELECT status, boot_stage, net_gone_at, COALESCE(address_retry_at > now() - make_interval(mins => $3::int), false) AS recent, address_failures AS failures, address_failed_at AS failed_at, created_at
         FROM managed_servers WHERE account_id = $1 AND id = $2`, [accountId, id, ADDRESS_RETRY_MINUTES])).rows[0];
    if (!now || !stillWaits(now)) throw notWaitingError();
    if (now.recent) throw new ApiError(409, "address_retry_soon", "A new certificate was just asked for. Give it half an hour");
    const orders = await orderTimesToday(c, accountId);
    const perDay = publicAddressLimits().orders;
    const next = addressNext({ failures: now.failures, failedAt: now.failed_at, createdAt: now.created_at }, orders, perDay);
    if (next.at.getTime() > Date.now()) {
      // Never "later" for a server that will have stopped waiting by then.
      if (next.at >= next.ends) throw new ApiError(409, "address_no_more", "This server stops waiting before another certificate may be asked for. Delete it and make another later");
      if (next.limited) throw new ApiError(409, "address_refused_limit", "This account has sent as many certificate orders as it may in a day. The server goes on waiting; ask again later");
      throw new ApiError(409, "address_refused_wait", "The last request for a certificate failed. Wait before asking again: the wait grows each time");
    }
    let sent = 0;
    let refusal = false;
    try {
      const asked = await renewCertificate(tunnelConfigFor(domain), home, machineServerDeps.cloudflareFetch, { again: orders.length + 2 <= perDay, sent: (refused) => { sent++; refusal ||= refused; } });
      await recordOrders(c, accountId, id, sent);
      await c.query("UPDATE managed_servers SET address_failures = 0, address_failed_at = NULL, address_failure = NULL, address_retry_at = CASE WHEN $3 THEN now() ELSE address_retry_at END WHERE account_id = $1 AND id = $2", [accountId, id, asked === "ordered"]);
      return { asked };
    } catch (e) {
      // Settings that no longer lead to the names are not a failed ask: nothing was asked for.
      if (!(e instanceof TunnelError) || e.code === "elsewhere" || e.code === "unnamed") throw e;
      await recordOrders(c, accountId, id, sent);
      await c.query("UPDATE managed_servers SET address_failures = address_failures + 1, address_failed_at = now(), address_failure = $3 WHERE account_id = $1 AND id = $2", [accountId, id, refusal ? "refused" : "no_answer"]);
      return { refused: e };
    }
  }, lockWaitMs);
  if ("asked" in said) return said.asked;
  reportCertificate(said.refused, route);
  throw said.refused;
}

/** The sweep's removal of a server's public names: false, and reported, when it could not be done this time. */
async function removeAddress(ctx: ServerCtx, serverId: string, netDomain: string, home: TunnelHome | null): Promise<boolean> {
  try {
    await removeNames(ctx, serverId, netDomain, home);
    return true;
  } catch (e) {
    reportError(e, { stage: "machine_server.sweep_public_address", route: "sweep" });
    return false;
  }
}

/** Hetzner's side of what the sweep found. */
export interface SweepResult { orphaned: number; deleted: number }

/** The sweep of one credential. Reads Hetzner and writes rows; the only thing it deletes is a stray throwaway SSH key of ours (`deleteStrayEphemeralKeys`), never a server, firewall or image. `credentialId` must be the account's own connected credential. */
export async function sweepOrphans(ctx: ServerCtx, credentialId: string): Promise<SweepResult> {
  const { accountId, userId } = ctx.principal;
  const cred = await withTenant(ctx.pool, accountId, userId, async (c) => (await c.query<{ created_by: string }>(
    `SELECT created_by FROM machine_provider_credentials WHERE account_id = $1 AND id = $2 AND provider = 'hetzner_cloud' AND removed_at IS NULL AND status = 'ok'`, [accountId, credentialId])).rows[0]);
  if (!cred) return { orphaned: 0, deleted: 0 };
  return withHetznerClient(ctx, async (client) => {
    // Ours means both labels, checked here as well as asked of Hetzner: nothing else in the project is looked at again.
    const mine = (await client.listServers({ labelSelector: `${MANAGED_LABEL}=${MANAGED_LABEL_VALUE}` })).filter((s) => s.labels[MANAGED_LABEL] === MANAGED_LABEL_VALUE);
    // PH-4.10a: every row of the account, of any credential: a token reconnect leaves the account's servers on the old credential's rows, and they are still held.
    const all = await withTenant(ctx.pool, accountId, userId, async (c) => (await c.query<{ id: string; credential_id: string; provider_server_id: string | null; status: string; failure_code: string | null; runner_id: string | null; provider_firewall_id: string | null; old: boolean; boot_stage: string | null; boot_stage_status: string | null; age_seconds: number; stage_age_seconds: number | null; overdue: boolean; net_domain: string | null; net_account_id: string | null; net_zone_id: string | null; net_hosts: string[] | null; net_gone_at: Date | null }>(
      `SELECT id, credential_id, provider_server_id, status, failure_code, runner_id, provider_firewall_id, created_at < now() - interval '10 minutes' AS old, boot_stage, boot_stage_status, extract(epoch FROM now() - created_at)::float8 AS age_seconds, extract(epoch FROM now() - boot_stage_at)::float8 AS stage_age_seconds, created_at < now() - interval '${WORKSPACES_TIMEOUT_SECONDS} seconds' AS overdue, net_domain, net_account_id, net_zone_id, net_hosts, net_gone_at FROM managed_servers WHERE account_id = $1`, [accountId])).rows);
    const rows = all.filter((r) => r.credential_id === credentialId);
    const listed = new Set(mine.map((s) => String(s.id)));
    let orphaned = 0;
    for (const s of mine) {
      const sid = String(s.id);
      const owner = s.labels["fx-server"];
      // Another account's server (a Hetzner project two accounts share) is not ours to look at, adopt or rebind.
      if (otherAccount(s.labels, accountId)) continue;
      // The row that holds this server: by its Hetzner id, or by the row id the server's label names (a create that has not stamped its id yet). Rows of this credential first; then a live row of an
      // older credential (a reconnect), which is rebound below rather than copied into an orphan.
      const here = rows.find((r) => r.provider_server_id === sid) ?? (owner === undefined ? undefined : rows.find((r) => r.id === owner));
      // A copy the old sweep made after a reconnect (an orphaned row of this credential with no runner and no firewall) is not "holding" the server: the older live row is, and it takes the server back.
      const copy = here !== undefined && here.status === "orphaned" && here.runner_id === null && here.provider_firewall_id === null;
      const older = here !== undefined && !copy ? undefined : all.find((r) => r.credential_id !== credentialId && r.status !== "deleted" && (r.provider_server_id === sid || (r.provider_server_id === null && r.id === owner)));
      if (older !== undefined) {
        // The row follows the token that can see its server. Only when the server's own label names this row (the same proof Delete uses), and never a row a park owns.
        if (owner === older.id && !PARK_OWNED.has(older.status)) {
          try { await rebindToCredential(ctx, older, credentialId, sid); } catch (e) {
            // One leftover that cannot be moved (a unique clash) must not stop the sweep of the rest.
            if ((e as { code?: unknown } | null)?.code !== "23505") throw e;
          }
        }
        continue;
      }
      const held = here;
      // A server with no `fx-account` label (made before the label existed) is never adopted as an orphan: only a row of this account that already names it is touched, as before.
      if (held === undefined && s.labels[ACCOUNT_LABEL] === undefined) continue;
      if (held === undefined) {
        const made = await withTenant(ctx.pool, accountId, userId, (c) => c.query(
          `INSERT INTO managed_servers (account_id, kind, credential_id, provider_server_id, name, server_type, location, public_ipv4, status, created_by)
           VALUES ($1, 'hetzner_cloud', $2, $3, $4, $5, $6, $7::inet, 'orphaned', $8)
           ON CONFLICT (credential_id, provider_server_id) WHERE provider_server_id IS NOT NULL DO NOTHING`,
          [accountId, credentialId, sid, s.name.slice(0, 80), s.serverType.name, s.location.name, s.ipv4, cred.created_by]));
        orphaned += made.rowCount ?? 0;
      } else if (held.status === "deleted") {
        // A row says this server is gone but Hetzner still lists it with our labels (a delete that raced a create, or a mistake): it is a leftover, so the row says so again.
        const back = await withTenant(ctx.pool, accountId, userId, (c) => c.query(
          `UPDATE managed_servers SET status = 'orphaned', status_at = now(), deleted_at = NULL, deleted_by = NULL, kept_at = NULL, kept_by = NULL, provider_server_id = $3
            WHERE account_id = $1 AND id = $2 AND status = 'deleted'`, [accountId, held.id, sid]));
        orphaned += back.rowCount ?? 0;
      } else if (getsWorkspaces() && held.runner_id === null && held.provider_server_id !== null && ["creating", "booting", "installing", "registering"].includes(held.status)) {
        // D#6: the status worker was lost (this site was down, or its run ended). Hetzner still lists the server, so it is billed: the row is settled here and says so.
        const said = (await workspacesVerdict(held.id, held)) ?? (outOfTime(held) ? { to: "failed", failure: silentOrUnreachable(held.boot_stage) } : null);
        if (said !== null) await withTenant(ctx.pool, accountId, userId, (c) => c.query(
          `UPDATE managed_servers SET status = $4, failure_code = $5, status_at = now() WHERE account_id = $1 AND id = $2 AND status = $3`, [accountId, held.id, held.status, said.to, said.failure]));
      } else if (held.status === "creating" && held.provider_server_id === null && held.old) {
        // A create that was killed after its row was inserted (the request limit is far below ten minutes): the server it made is stamped on the row, which says so, and Delete can remove it.
        await withTenant(ctx.pool, accountId, userId, (c) => c.query(
          `UPDATE managed_servers SET status = 'failed', failure_code = 'cleanup_failed', status_at = now(), provider_server_id = $3
            WHERE account_id = $1 AND id = $2 AND status = 'creating' AND provider_server_id IS NULL`, [accountId, held.id, sid]));
      } else if (held.status === "failed" && held.failure_code === "cleanup_failed" && held.provider_server_id === null) {
        // A create that ended without a clear answer may have made this server after all: the row takes its id, so Delete can remove it.
        await withTenant(ctx.pool, accountId, userId, (c) => c.query(
          `UPDATE managed_servers SET provider_server_id = $3 WHERE account_id = $1 AND id = $2 AND provider_server_id IS NULL AND status = 'failed'`, [accountId, held.id, sid]));
      }
    }
    // A row whose server is not among ours is checked at Hetzner by id before it is called gone: a server whose label was removed is still there, and still billed.
    let deleted = 0;
    // D#6: a server Hetzner shows as neither busy nor protected ends an earlier refusal to delete it. A locked or protected one does not: that refusal goes on while the sweep reads the server.
    const free: string[] = [];
    const noteFree = (rowId: string, s: { locked: boolean; deleteProtected: boolean }): void => {
      if (!s.locked && !s.deleteProtected) free.push(rowId);
    };
    for (const r of rows) {
      if (r.provider_server_id === null || r.status === "deleted") continue;
      const seen = mine.find((s) => String(s.id) === r.provider_server_id);
      if (seen !== undefined) noteFree(r.id, seen);
      if (listed.has(r.provider_server_id) || PARK_OWNED.has(r.status)) continue;
      try { noteFree(r.id, await client.getServer(Number(r.provider_server_id))); continue; } catch (e) {
        if (!(e instanceof HetznerError && e.code === "not_found")) throw e;
      }
      // D#6: its public names go first. A failure leaves the row as it was for the next sweep.
      if (r.net_domain !== null && r.net_gone_at === null && !(await removeAddress(ctx, r.id,r.net_domain, homeOf(r)))) continue;
      // The machine is gone, so its runner is revoked before the row says so (a failure leaves the row as it was for the next sweep).
      if (r.runner_id !== null) await revokeQuietly(() => revokeRunner(runnerDeps(ctx), ctx.principal, r.runner_id!), true);
      const gone = await withTenant(ctx.pool, accountId, userId, (c) => c.query(
        `UPDATE managed_servers SET status = 'deleted', status_at = now(), deleted_at = now() WHERE account_id = $1 AND id = $2 AND status <> 'deleted'`, [accountId, r.id]));
      deleted += gone.rowCount ?? 0;
    }
    // D#6: a create that was killed after it asked for a tunnel, and whose server never appeared: the names are removed and the row says it failed, so that nothing is left public.
    for (const r of rows) {
      if (r.net_domain === null || r.net_gone_at !== null || r.provider_server_id !== null ||!r.overdue || !["creating", "failed"].includes(r.status) || mine.some((s) => s.labels["fx-server"] === r.id)) continue;
      // The removal marks the row, so the next sweep does not ask Cloudflare about these names (and list its certificates) again.
      if (!(await removeAddress(ctx, r.id, r.net_domain, homeOf(r)))) continue;
      await withTenant(ctx.pool, accountId, userId, (c) => c.query(
        `UPDATE managed_servers SET status = 'failed', failure_code = 'create_failed', status_at = now() WHERE account_id = $1 AND id = $2 AND status = 'creating' AND provider_server_id IS NULL`, [accountId, r.id]));
    }
    if (free.length > 0) await withTenant(ctx.pool, accountId, userId, (c) => c.query(
      `UPDATE managed_servers SET delete_refused_since = NULL, delete_refused_last = NULL WHERE account_id = $1 AND id = ANY($2::uuid[]) AND delete_refused_since IS NOT NULL`, [accountId, free]));
    await markOrphanSnapshots(ctx, client, credentialId);
    await deleteStrayEphemeralKeys(client, accountId, all);
    return { orphaned, deleted };
  });
}

/**
 * Servers of an older version were made with a throwaway SSH key when the person gave none (D#587: none is made any more, every server uses one of the person's keys). One of those a crash left behind carries our
 * managed, account and ephemeral labels and is found here, and deleted: nobody holds its private half, and the server (if any) keeps its own copy in `authorized_keys`. A key whose create is
 * still running (its row is `creating` and under ten minutes old, or `starting` for an unpark) is left alone. Another account's key, and one without our labels, is never touched.
 */
async function deleteStrayEphemeralKeys(client: HetznerClient, accountId: string, rows: ReadonlyArray<{ id: string; status: string; old: boolean }>): Promise<void> {
  const keys = (await client.listSshKeys({ labelSelector: `${MANAGED_LABEL}=${MANAGED_LABEL_VALUE},${EPHEMERAL_KEY_LABEL}=1` }))
    .filter((k) => k.labels[MANAGED_LABEL] === MANAGED_LABEL_VALUE && k.labels[EPHEMERAL_KEY_LABEL] === "1" && k.labels[ACCOUNT_LABEL] === accountId);
  for (const k of keys) {
    const row = rows.find((r) => r.id === k.labels["fx-server"]);
    if (row !== undefined && row.status === "creating" && !row.old) continue;
    // An unpark's create is in flight while its row reads `starting` (its job can run for many minutes), so such a key is never deleted under it.
    if (row !== undefined && row.status === "starting") continue;
    try { await client.deleteSshKey(k.id); } catch (e) {
      // One key that cannot be deleted must not stop the sweep: it is reported and tried again at the next one.
      reportError(e, { stage: "machine_server.sweep_ephemeral_key", route: "sweep" });
    }
  }
}

/**
 * MC-6a2 (P-14): the sweep's look at snapshots. An image in the person's Hetzner project that carries both of our park labels (`fx-park-id`, `fx-server-id`), is in none of this account's `machine_snapshots` rows and belongs to no
 * unfinished park job is recorded in `machine_orphan_snapshots` (one row per account and image). Rows for images that are gone, or have since become tracked, are removed. It reads Hetzner and writes those rows, and calls no delete, ever:
 * the person decides about a snapshot we cannot place. An image in a job that is still open is a park in flight, never an orphan.
 */
export async function markOrphanSnapshots(ctx: ServerCtx, client: HetznerClient, credentialId: string): Promise<number> {
  const { accountId, userId } = ctx.principal;
  const images = (await createHetznerProvider(client).listSnapshots("fx-park-id")).filter((i) => i.labels["fx-park-id"] !== undefined && i.labels["fx-server-id"] !== undefined);
  // PH-4.10a: only this account's images. One made for another account never is; one with no `fx-account` (made before the label) only when it names a server row of this account.
  const mineRows = await withTenant(ctx.pool, accountId, userId, async (c) => new Set((await c.query<{ id: string }>("SELECT id FROM managed_servers WHERE account_id = $1", [accountId])).rows.map((r) => r.id)));
  const ownImages = images.filter((i) => i.labels[ACCOUNT_LABEL] === accountId || (i.labels[ACCOUNT_LABEL] === undefined && mineRows.has(i.labels["fx-server-id"]!)));
  const known = await withTenant(ctx.pool, accountId, userId, async (c) => ({
    tracked: new Set((await c.query<{ provider_image_id: string }>("SELECT provider_image_id FROM machine_snapshots WHERE account_id = $1", [accountId])).rows.map((r) => r.provider_image_id)),
    open: new Set((await c.query<{ park_id: string }>("SELECT park_id FROM machine_park_jobs WHERE account_id = $1 AND finished_at IS NULL", [accountId])).rows.map((r) => r.park_id)),
  }));
  const orphans = ownImages.filter((i) => !known.tracked.has(i.id) && !known.open.has(i.labels["fx-park-id"]!));
  let marked = 0;
  await withTenant(ctx.pool, accountId, userId, async (c) => {
    for (const o of orphans) {
      const made = await c.query(
        "INSERT INTO machine_orphan_snapshots (account_id, credential_id, provider_image_id, labels) VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT (account_id, provider_image_id) DO NOTHING",
        [accountId, credentialId, o.id, JSON.stringify({ "fx-park-id": o.labels["fx-park-id"], "fx-server-id": o.labels["fx-server-id"] })]);
      marked += made.rowCount ?? 0;
    }
    await c.query("DELETE FROM machine_orphan_snapshots WHERE account_id = $1 AND credential_id = $2 AND provider_image_id <> ALL($3::text[])", [accountId, credentialId, orphans.map((o) => o.id)]);
  });
  return marked;
}
