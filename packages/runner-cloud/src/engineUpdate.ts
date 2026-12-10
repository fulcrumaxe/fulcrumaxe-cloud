import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { ENGINE_MIGRATE_LAYOUT_CAPABILITY, ENGINE_SESSION_CAPABILITY, MACHINE_JOB_MAX_LIFE_S, type MachineJob } from "@fulcrumaxe/runner-protocol";
import { withTenant } from "@fx/db/src/withTenant.js";
import { RunnerHttpError, pgCode, type RunnerCloudDeps, type RunnerHttpResponse, type SessionPrincipal } from "./http.js";
import { requireMemberRole } from "./memberRole.js";
import { engineTarballUrl } from "./setupJobs.js";

/**
 * D#845 ON-15a: POST /api/v1/engine/repos/:id/update. An owner or admin on a session (no token) asks for the installed project's engine to be brought to the newest release its machine can run.
 *
 * `readEngineBehind` is the behind-read (the card of ON-15d uses it too): the installed version (the newest engine session the placed machine reported after the last finished update's restart, else the setup's `engine_version`) against the newest published release (`withdrawn_at IS NULL`, `min_runner_protocol` at most the
 * placed machine's, MAJOR.MINOR.PATCH), compared number by number. Nothing is behind when the version is unknown or the newest release is not newer. Every query names the account itself on top of row security.
 * The signed job is built from that read; the definer `engine_update_issue` (migration 1093) re-reads it under the repo's lock, so a release published or withdrawn in between is 409 `setup_changed`, and writes
 * the update and the job together. 200 `{update_id, job_id, attempt, from_version, to_version, branch}`.
 * Refusals: 403 `forbidden`, 404 `not_found` (no installed project of this repo, any foreign id included), 409 `setup_not_placed` | `not_behind` | `update_live` | `setup_changed`, 503 `not_configured`.
 *
 * D#893 NS-C-B3 (a): `updateEngine(..., { migrateLayout: true })` asks for the move to the new layout, the same update with the engine's `--migrate-layout`: the signed args carry `migrate_layout: true`. It is only ever a refusal or that job, never a
 * plain update: 409 `capability_missing` (the placed machine's latest hello does not list `engine_migrate_layout_v1`), 409 `layout_unknown` (the install record could not be read as a layout: nothing is guessed from root names),
 * 409 `layout_current` (already on the new layout), and the refusals above (`not_behind` too: layout 2 ships only in newer releases, so an install already on the newest release is not offered the move). Part (b): POST /api/v1/engine/repos/:id/migrate-layout is this call, and GET /api/v1/engine/repos/:id/layout (`readEngineLayoutOffer`) is what the Team app reads to decide whether to show its button.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION = String.raw`^\d{1,6}\.\d{1,6}\.\d{1,6}$`;
const refuse = (status: number, code: string, message: string): RunnerHttpError => new RunnerHttpError(status, code, message);
const newer = (a: string, b: string): boolean => {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) if (x![i] !== y![i]) return x![i]! > y![i]!;
  return false;
};

export interface EngineBehind {
  setupId: string;
  repo: { ghRepoId: number };
  runnerId: string | null;
  from: string | null;
  /** Where `from` came from: `session` is the version the machine's own engine reported (newest bridge session of the repo); `setup` is only what setup recorded. */
  fromSource: "session" | "setup" | null;
  release: { version: string; commit_sha: string; tarball_sha256: string } | null;
  /** True when a release newer than the installed one can run on the placed machine. */
  behind: boolean;
}

/**
 * D#587 bug 57b: SQL true when the update row `u` is merged (phase `restart`, not yet restarted by the cloud) and the engine of the machine the project is placed on has since reported a session at or above `to_version` (numeric parts,
 * "0.4.10" above "0.4.9"), created after the merge. Such an update is finished: the engine itself says so, whether or not the runner can be restarted by the cloud. Derived on each read; `engine_update_issue` (1205) writes the same fact down.
 */
const applied = (u: string, account: string, repo: string): string =>
  `(${u}.phase = 'restart' AND ${u}.restarted_at IS NULL AND EXISTS (SELECT 1 FROM engine_sessions es JOIN project_placements pl ON pl.account_id = es.account_id AND pl.repo_id = es.repo_id AND pl.runner_id = es.runner_id
      WHERE es.account_id = ${account} AND es.repo_id = ${repo} AND es.session_kind = 'engine' AND es.created_at > ${u}.updated_at
        AND string_to_array(es.engine_version, '.')::int[] >= string_to_array(${u}.to_version, '.')::int[]))`;

/** The behind-read of an installed repo; null when the repo has no installed (phase `done`) setup in this account. */
export async function readEngineBehind(client: PoolClient, accountId: string, repoId: string): Promise<EngineBehind | null> {
  const s = (
    await client.query<{ id: string; engine_version: string | null; runner_id: string | null; protocol_version: number | null; gh_repo_id: string }>(
      `SELECT s.id, s.engine_version, pl.runner_id, rn.protocol_version, r.gh_repo_id FROM project_setups s
         JOIN repos r ON r.account_id = s.account_id AND r.id = s.repo_id
         LEFT JOIN project_placements pl ON pl.account_id = s.account_id AND pl.repo_id = s.repo_id
         LEFT JOIN runners rn ON rn.account_id = pl.account_id AND rn.id = pl.runner_id AND rn.revoked_at IS NULL
        WHERE s.account_id = $1 AND s.repo_id = $2 AND s.phase = 'done'`,
      [accountId, repoId],
    )
  ).rows[0];
  if (!s) return null;
  const release =
    s.protocol_version === null
      ? null
      : (
          await client.query<NonNullable<EngineBehind["release"]>>(
            `SELECT version, commit_sha, tarball_sha256 FROM engine_releases
              WHERE withdrawn_at IS NULL AND min_runner_protocol <= $1 AND version ~ '${VERSION}' ORDER BY published_at DESC, id DESC LIMIT 1`,
            [s.protocol_version],
          )
        ).rows[0] ?? null;
  // The installed version is what the placed machine's engine reported in its newest engine session (bridge and detail sessions carry the runner's version), once it started after the last finished update's restart; setup's recorded value is only the fallback for a repo that never reported (or whose report is not a dotted version).
  const reported = (
    await client.query<{ engine_version: string | null }>(
      `SELECT es.engine_version FROM engine_sessions es
        WHERE es.account_id = $1 AND es.repo_id = $2 AND es.session_kind = 'engine' AND es.runner_id = $3
          AND es.created_at >= COALESCE((SELECT u.restarted_at FROM engine_updates u WHERE u.account_id = $1 AND u.repo_id = $2 AND u.phase = 'done' ORDER BY u.created_at DESC, u.id DESC LIMIT 1), '-infinity'::timestamptz)
        ORDER BY es.created_at DESC, es.id DESC LIMIT 1`,
      [accountId, repoId, s.runner_id],
    )
  ).rows[0]?.engine_version ?? null;
  const ok = (v: string | null): v is string => v !== null && new RegExp(VERSION).test(v);
  const from = ok(reported) ? reported : ok(s.engine_version) ? s.engine_version : null;
  const fromSource = ok(reported) ? "session" : ok(s.engine_version) ? "setup" : null;
  return { setupId: s.id, repo: { ghRepoId: Number(s.gh_repo_id) }, runnerId: s.runner_id && s.protocol_version !== null ? s.runner_id : null, from, fromSource, release, behind: release !== null && from !== null && newer(release.version, from) };
}

/**
 * D#845 ON-15d: what the Team app's update card shows for one repo of the list. `null` for a repo with no installed project. `behind` is the version pair the card offers (only while nothing is under way and the project is on a
 * machine, so the button cannot meet `setup_not_placed`); `update` is the repo's newest update while it is under way, or after it failed while the project is still behind (a done update, or a failure the engine has since
 * outgrown, is nothing to show). Nothing is stamped: a later update, or a later release, changes it by itself. Only closed fields leave: no ids, no text a runner wrote.
 */
export interface EngineUpdateCard {
  /** `from_source` says whether `from` was reported by the machine's engine (`session`) or is only what setup recorded (`setup`). */
  behind: { from: string; to: string; from_source: "session" | "setup" } | null;
  update: { from_version: string; to_version: string; phase: string; sub_step: string | null; state: string; failure_code: string | null; pr: number | null } | null;
  /** D#587 bug 58: true when an update is shown and its machine's runner does not advertise `engine_session_v1`, so a merged update reaches the engine only when the engine host next starts there. */
  applies_on_host_start: boolean;
}
export async function readEngineUpdateCard(client: PoolClient, accountId: string, repoId: string): Promise<EngineUpdateCard | null> {
  const seen = await readEngineBehind(client, accountId, repoId);
  if (seen === null) return null;
  const newest = (
    await client.query<NonNullable<EngineUpdateCard["update"]> & { applied: boolean }>(
      `SELECT from_version, to_version, phase, sub_step, state, failure_code, pr, ${applied("engine_updates", "$1", "$2")} AS applied FROM engine_updates WHERE account_id = $1 AND repo_id = $2 ORDER BY created_at DESC, id DESC LIMIT 1`,
      [accountId, repoId],
    )
  ).rows[0];
  const live = newest !== undefined && newest.phase !== "done" && newest.phase !== "failed" && !newest.applied;
  const shown = newest !== undefined && (live || (newest.phase === "failed" && seen.behind)) ? { from_version: newest.from_version, to_version: newest.to_version, phase: newest.phase, sub_step: newest.sub_step, state: newest.state, failure_code: newest.failure_code, pr: newest.pr } : null;
  // D#587 bug 58: a merged update is applied by an engine session start only on a machine whose runner advertises `engine_session_v1`. On any other placed machine it is the runner's own checkout update, at the next
  // `engine-host start`, that picks it up, so the card must not say the update applies itself. Derived on each read from the runner's stored capabilities, nothing stamped; no placement says false.
  const sessionRunner =
    seen.runnerId === null || shown === null
      ? true
      : (await client.query("SELECT 1 FROM runner_capabilities WHERE account_id = $1 AND runner_id = $2 AND $3::text = ANY (capabilities)", [accountId, seen.runnerId, ENGINE_SESSION_CAPABILITY])).rows.length > 0;
  return {
    behind: !live && seen.behind && seen.from !== null && seen.release !== null && seen.runnerId !== null && seen.fromSource !== null ? { from: seen.from, to: seen.release.version, from_source: seen.fromSource } : null,
    update: shown,
    applies_on_host_start: !sessionRunner,
  };
}

/** What the Team app needs to decide on the move button: the layout read (null when unknown, or not read) and whether the placed machine can run the move. Closed fields only. */
export interface EngineLayoutOffer { layout: 1 | 2 | null; capable: boolean }

/**
 * D#893 NS-C-B3 (b): GET /api/v1/engine/repos/:id/layout. An owner or admin on a session reads whether the installed project could be offered the move to the new layout. The machine's capability is read first; a machine
 * without `engine_migrate_layout_v1` is answered `{layout: null, capable: false}` with no read of the repository. Otherwise the layout comes from the same fenced read the move itself uses (`engineLayout`), and null is
 * "unknown": the button is never shown for it. Refusals: 403 `forbidden`, 404 `not_found`, 503 `not_configured`. This only reads; the click is `updateEngine(..., { migrateLayout: true })`, which checks everything again.
 */
export async function readEngineLayoutOffer(deps: RunnerCloudDeps, principal: SessionPrincipal, repoId: string): Promise<RunnerHttpResponse> {
  if (!UUID.test(repoId)) throw refuse(404, "not_found", "no such repository");
  if ((deps.setupInstall ?? null) === null) throw refuse(503, "not_configured", "the cloud cannot read the project's layout now");
  const repo = repoId.toLowerCase();
  const read = await withTenant(deps.appUserPool, principal.accountId, principal.userId, async (client) => {
    const role = await requireMemberRole(client);
    if (role !== "owner" && role !== "admin") throw refuse(403, "forbidden", "only an owner or admin can read the engine layout");
    const seen = await readEngineBehind(client, principal.accountId, repo);
    if (seen === null) throw refuse(404, "not_found", "no such installed project");
    if (seen.runnerId === null) return { capable: false, who: null };
    const can = await client.query("SELECT 1 FROM runner_capabilities WHERE account_id = $1 AND runner_id = $2 AND $3::text = ANY (capabilities)", [principal.accountId, seen.runnerId, ENGINE_MIGRATE_LAYOUT_CAPABILITY]);
    if (can.rows.length === 0) return { capable: false, who: null };
    const row = (await client.query<{ gh_owner: string | null; gh_name: string | null }>("SELECT gh_owner, gh_name FROM repos WHERE account_id = $1 AND id = $2", [principal.accountId, repo])).rows[0];
    return { capable: true, who: row?.gh_owner != null && row.gh_name != null ? { owner: row.gh_owner, name: row.gh_name } : null };
  });
  const layout = read.who === null ? null : await deps.setupInstall!.engineLayout({ repo: { id: repo, owner: read.who.owner, name: read.who.name } });
  const body: EngineLayoutOffer = { layout: layout === 1 || layout === 2 ? layout : null, capable: read.capable };
  return { status: 200, body, headers: { "cache-control": "no-store" } };
}

export interface IssuedEngineUpdate { update_id: string; job_id: string; attempt: number; from_version: string; to_version: string; branch: string }

export async function updateEngine(deps: RunnerCloudDeps, principal: SessionPrincipal, repoId: string, options: { migrateLayout?: boolean } = {}): Promise<RunnerHttpResponse> {
  const migrate = options.migrateLayout === true;
  if (!UUID.test(repoId)) throw refuse(404, "not_found", "no such repository");
  const signer = (await deps.engineCommandSigner?.()) ?? null;
  if (signer?.signMachineJob === undefined) throw refuse(503, "not_configured", "the cloud cannot issue an engine update now");
  if (migrate && (deps.setupInstall ?? null) === null) throw refuse(503, "not_configured", "the cloud cannot read the project's layout now");
  const repo = repoId.toLowerCase();
  const tenant = <T>(fn: (client: PoolClient) => Promise<T>) => withTenant(deps.appUserPool, principal.accountId, principal.userId, fn);
  const read = await tenant(async (client) => {
    const role = await requireMemberRole(client);
    if (role !== "owner" && role !== "admin") throw refuse(403, "forbidden", "only an owner or admin can update the engine");
    const seen = await readEngineBehind(client, principal.accountId, repo);
    if (seen === null) throw refuse(404, "not_found", "no such installed project");
    if (seen.runnerId === null) throw refuse(409, "setup_not_placed", "the project is not placed on a machine");
    const live = await client.query(`SELECT 1 FROM engine_updates u WHERE u.account_id = $1 AND u.repo_id = $2 AND u.phase NOT IN ('done', 'failed') AND NOT ${applied("u", "$1", "$2")}`, [principal.accountId, repo]);
    if (live.rows.length > 0) throw refuse(409, "update_live", "an update of this project is already under way");
    if (!seen.behind || seen.release === null || seen.from === null) throw refuse(409, "not_behind", "the engine is up to date");
    let who: { owner: string; name: string } | null = null;
    if (migrate) {
      const can = await client.query("SELECT 1 FROM runner_capabilities WHERE account_id = $1 AND runner_id = $2 AND $3::text = ANY (capabilities)", [principal.accountId, seen.runnerId, ENGINE_MIGRATE_LAYOUT_CAPABILITY]);
      if (can.rows.length === 0) throw refuse(409, "capability_missing", "the project's machine cannot move the engine to the new layout");
      const row = (await client.query<{ gh_owner: string | null; gh_name: string | null }>("SELECT gh_owner, gh_name FROM repos WHERE account_id = $1 AND id = $2", [principal.accountId, repo])).rows[0];
      who = row?.gh_owner != null && row.gh_name != null ? { owner: row.gh_owner, name: row.gh_name } : null;
    }
    return { ...seen, runnerId: seen.runnerId, release: seen.release, from: seen.from, who };
  });
  if (migrate) {
    // Outside the transaction: a GitHub call. Anything but a read layout 1 is a refusal, and nothing is signed.
    const layout = read.who === null ? null : await deps.setupInstall!.engineLayout({ repo: { id: repo, owner: read.who.owner, name: read.who.name } });
    if (layout === null) throw refuse(409, "layout_unknown", "the project's engine layout could not be read");
    if (layout !== 1) throw refuse(409, "layout_current", "the engine is already on the new layout");
  }
  const issued = (deps.now ?? (() => new Date()))();
  const expires = new Date(issued.getTime() + MACHINE_JOB_MAX_LIFE_S * 1000);
  const [updateId, jobId] = [randomUUID(), randomUUID()];
  const branch = `fx/engine-update-${read.release.version}`;
  const signed = signer.signMachineJob({
    v: 1, job_id: jobId, runner_id: read.runnerId, repo_gh_id: read.repo.ghRepoId, setup_id: read.setupId, requires_engine: "any", issued_at: issued.toISOString(), expires_at: expires.toISOString(), kind: "engine_update",
    args: { engine: { version: read.release.version, commit_sha: read.release.commit_sha, tarball_url: engineTarballUrl(read.release.commit_sha), tarball_sha256: read.release.tarball_sha256 }, branch, ...(migrate ? { migrate_layout: true as const } : {}) },
  } as MachineJob);
  let result: { o_result: string; o_attempt: number | null };
  try {
    result = await tenant(async (client) =>
      (await client.query<{ o_result: string; o_attempt: number | null }>("SELECT o_result, o_attempt FROM engine_update_issue($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::jsonb, $6, $7)", [updateId, jobId, repo, read.setupId, JSON.stringify(signed), issued, expires])).rows[0]!,
    );
  } catch (error) {
    if (pgCode(error) === "42501") throw refuse(403, "forbidden", "only an owner or admin can update the engine");
    throw error;
  }
  const refusals: Record<string, [number, string, string]> = {
    not_found: [404, "not_found", "no such installed project"],
    not_placed: [409, "setup_not_placed", "the project is not placed on a machine"],
    not_behind: [409, "not_behind", "the engine is up to date"],
    update_live: [409, "update_live", "an update of this project is already under way"],
    setup_changed: [409, "setup_changed", "the releases changed while the job was made; try again"],
  };
  if (result.o_result !== "ok" || result.o_attempt === null) {
    const [status, code, message] = refusals[result.o_result] ?? [409, "setup_changed", "try again"];
    throw refuse(status, code, message);
  }
  const body: IssuedEngineUpdate = { update_id: updateId, job_id: jobId, attempt: result.o_attempt, from_version: read.from, to_version: read.release.version, branch };
  return { status: 200, body, headers: { "cache-control": "no-store" } };
}
