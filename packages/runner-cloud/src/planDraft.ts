import type { PoolClient } from "pg";
import { reportError } from "@fx/telemetry";
import { emitSetupChanged } from "@fx/core/src/onboarding/engineTrack.js";
import { lockEngineQuantity } from "@fx/core/src/onboarding/liveEngines.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { requireEngineCoverage } from "./engineSession.js";
import { RunnerHttpError, pgCode, type RunnerCloudDeps, type RunnerHttpResponse, type SessionPrincipal } from "./http.js";
import { requireMemberRole } from "./memberRole.js";
import { blockError, blockFor, readRepoVisibility } from "./repoPrivacy.js";
import { issueProjectSetup } from "./setupJobs.js";
import { consentOf, startSurvey } from "./surveyJobs.js";

/**
 * D#845 ON-11a: the plan draft of a setup, read, edited, approved or thrown away by a person. Every route is a session route (no token, no runner): reads are for any member, every write for an owner or admin. Every query names the
 * account itself on top of row security, and a setup of another account answers the same 404 as one that does not exist.
 *
 * A draft's `version` is the repo's draft counter and doubles as the edit lock: a write names the version it read, and a write that lands makes the next number (409 `draft_conflict` for a stale one, with the current version).
 * `review_mode` is `public` for a private twin's setup or a draft that came from a public repo, else read live from the repo's visibility: anything but a clear "private" is `public`, which makes Approve also need every row and the PRD marked read (409 `plan_not_reviewed`).
 * Approve writes the approved version on the draft (and the setup on it), the audit row `project.plan_approved` and, when the Engine plan covers the project, issues the install (ON-8b). With no coverage it answers the gate and issues nothing.
 * Approving again before the install was issued is the same call, so it is how an issue that failed is tried again.
 * Refusals: 400 `invalid_message`; 403 `forbidden`; 404 `not_found`; 409 `draft_conflict`, `plan_invalid` (with `reason`), `plan_not_reviewed`, `setup_phase`, `survey_running`; and Start over's own (`public_repo` and the survey start's).
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PRD = 200_000;
const refuse = (status: number, code: string, message: string, extra: Record<string, unknown> = {}): RunnerHttpError => new RunnerHttpError(status, code, message, extra);
const ok = (body: unknown): RunnerHttpResponse => ({ status: 200, body, headers: { "cache-control": "no-store" } });
const bad = (): RunnerHttpError => refuse(400, "invalid_message", "the request body is not what this route takes");

interface Row { row_key: string; title: string; summary: string; size: string; depends_on: string[]; keep: boolean }
interface Draft { id: string; version: number; source: string; status: string; prd_md: string; roadmap: Row[]; created_at: Date }
interface Setup { id: string; repo_id: string; kind: string; phase: string; state: string; survey_live: boolean }

const DRAFT_COLUMNS = "id, version, source, status, prd_md, roadmap, created_at";
const tenant = <T>(deps: RunnerCloudDeps, p: SessionPrincipal, fn: (client: PoolClient) => Promise<T>) => withTenant(deps.appUserPool, p.accountId, p.userId, fn);
const asOwner = async (client: PoolClient): Promise<void> => {
  const role = await requireMemberRole(client);
  if (role !== "owner" && role !== "admin") throw refuse(403, "forbidden", "only an owner or admin can change the plan");
};
/**
 * `public` when the setup's repo is the private side of a twin, or the setup's newest open or approved draft came from a public repo's text (`from_public`), whatever the repo's live visibility says (PH-4.10e);
 * otherwise by the live visibility: anything but a clear "private" is `public`.
 */
const reviewMode = async (deps: RunnerCloudDeps, p: SessionPrincipal, repoId: string, setupId: string): Promise<"public" | "standard"> => {
  const carried = await tenant(deps, p, async (client) =>
    (await client.query<{ carried: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM repo_twins t WHERE t.account_id = $1 AND t.private_repo_id = $2)
           OR EXISTS (SELECT 1 FROM project_drafts d WHERE d.account_id = $1 AND d.repo_id = $2 AND d.setup_id = $3 AND d.status <> 'discarded' AND d.from_public) AS carried`,
      [p.accountId, repoId, setupId],
    )).rows[0]?.carried === true,
  );
  if (carried) return "public";
  return (await readRepoVisibility(deps, p.accountId, repoId)) === "private" ? "standard" : "public";
};
/** Who approved a draft and when: the person's display name (never an id or an email), or null on a draft nobody approved. */
interface Approval { by: string; at: Date }
const shown = (d: Draft, approval: Approval | null = null) => ({ id: d.id, version: d.version, source: d.source, status: d.status, prd_md: d.prd_md, roadmap: d.roadmap, created_at: d.created_at, approved_by: approval?.by ?? null, approved_at: approval?.at ?? null });
const object = (body: unknown): Record<string, unknown> => { if (typeof body !== "object" || body === null || Array.isArray(body)) throw bad(); return body as Record<string, unknown>; };

async function loadSetup(client: PoolClient, accountId: string, setupId: string, lock: boolean): Promise<Setup> {
  const { rows } = await client.query<Setup>(
    `SELECT s.id, s.repo_id, s.kind, s.phase, s.state, EXISTS (SELECT 1 FROM agent_runs a WHERE a.account_id = s.account_id AND a.id = s.survey_run_id AND a.status IN ('pending', 'running', 'paused')) AS survey_live
       FROM project_setups s WHERE s.account_id = $1 AND s.id = $2${lock ? " FOR UPDATE OF s" : ""}`,
    [accountId, setupId],
  );
  if (!rows[0]) throw refuse(404, "not_found", "no such setup");
  return rows[0];
}

/** The setup's newest draft that was not thrown away (an open one, or the approved one). */
async function latestDraft(client: PoolClient, accountId: string, setup: Setup): Promise<Draft | null> {
  return (await client.query<Draft>(`SELECT ${DRAFT_COLUMNS} FROM project_drafts WHERE account_id = $1 AND repo_id = $2 AND setup_id = $3 AND status <> 'discarded' ORDER BY version DESC LIMIT 1`, [accountId, setup.repo_id, setup.id])).rows[0] ?? null;
}

/** The approval on an approved draft, in the session's account. A person who has no readable name is "A team member". */
async function readApproval(client: PoolClient, accountId: string, draft: Draft): Promise<Approval | null> {
  if (draft.status !== "approved") return null;
  const { rows } = await client.query<Approval>(
    `SELECT COALESCE(NULLIF(u.name, ''), NULLIF(u.github_login, ''), 'A team member') AS by, d.approved_at AS at
       FROM project_drafts d LEFT JOIN users u ON u.id = d.approved_by WHERE d.account_id = $1 AND d.id = $2 AND d.approved_at IS NOT NULL`,
    [accountId, draft.id],
  );
  return rows[0] ?? null;
}

/** An open draft is what a person edits: refused when the plan is no longer at the plan step, or already approved. */
async function openDraft(client: PoolClient, accountId: string, setup: Setup): Promise<Draft> {
  if (setup.phase !== "plan") throw refuse(409, "setup_phase", "the setup is not at the plan step");
  const draft = await latestDraft(client, accountId, setup);
  if (!draft) throw refuse(404, "not_found", "no draft for this setup");
  if (draft.status !== "draft") throw refuse(409, "setup_phase", "the plan was already approved");
  return draft;
}

const lockRepoDrafts = (client: PoolClient, repoId: string) => client.query("SELECT pg_advisory_xact_lock(hashtextextended('project_draft:' || $1::text, 0))", [repoId]);
const changed = (client: PoolClient, accountId: string, setup: Setup) => emitSetupChanged(client, { accountId, setupId: setup.id, repoId: setup.repo_id });
const discard = (client: PoolClient, accountId: string, id: string) => client.query("UPDATE project_drafts SET status = 'discarded', final_at = clock_timestamp() WHERE account_id = $1 AND id = $2 AND status = 'draft'", [accountId, id]);
const toPlan = (client: PoolClient, accountId: string, setupId: string) =>
  client.query("UPDATE project_setups SET phase = 'plan', state = 'ok', sub_step = NULL, failure_code = NULL, failure_reason = NULL, failure_at = NULL, updated_at = now() WHERE account_id = $1 AND id = $2", [accountId, setupId]);

/** GET /api/v1/setups/:id/draft. */
export async function readDraft(deps: RunnerCloudDeps, p: SessionPrincipal, setupId: string): Promise<RunnerHttpResponse> {
  const { setup, draft, approval } = await tenant(deps, p, async (client) => {
    await requireMemberRole(client);
    const s = await loadSetup(client, p.accountId, setupId, false);
    const d = await latestDraft(client, p.accountId, s);
    return { setup: s, draft: d, approval: d ? await readApproval(client, p.accountId, d) : null };
  });
  if (!draft) throw refuse(404, "not_found", "no draft for this setup");
  return ok({ setup: { phase: setup.phase, state: setup.state }, draft: shown(draft, approval), review_mode: await reviewMode(deps, p, setup.repo_id, setup.id) });
}

/** PUT /api/v1/setups/:id/draft {version, prd_md, roadmap}. */
async function putDraft(deps: RunnerCloudDeps, p: SessionPrincipal, setupId: string, body: unknown): Promise<RunnerHttpResponse> {
  const b = object(body);
  if (!Number.isInteger(b["version"]) || (b["version"] as number) < 1 || typeof b["prd_md"] !== "string" || !Array.isArray(b["roadmap"])) throw bad();
  return tenant(deps, p, async (client) => {
    await asOwner(client);
    const setup = await loadSetup(client, p.accountId, setupId, true);
    const draft = await openDraft(client, p.accountId, setup);
    if (draft.version !== b["version"]) throw refuse(409, "draft_conflict", "the plan changed since you opened it", { version: draft.version });
    await lockRepoDrafts(client, setup.repo_id);
    try {
      const { rows } = await client.query<{ version: number }>(
        `UPDATE project_drafts SET prd_md = $4, roadmap = $5::jsonb, version = (SELECT max(m.version) + 1 FROM project_drafts m WHERE m.account_id = $1 AND m.repo_id = $2)
          WHERE account_id = $1 AND repo_id = $2 AND id = $3 AND status = 'draft' RETURNING version`,
        [p.accountId, setup.repo_id, draft.id, b["prd_md"], JSON.stringify(b["roadmap"])],
      );
      return ok({ version: rows[0]!.version });
    } catch (error) {
      // 23514: the table's own shape check; 22021 and 22P05: text the database cannot hold.
      if (["23514", "22021", "22P05"].includes(pgCode(error) ?? "")) throw bad();
      throw error;
    }
  });
}

/** Approve's checks and writes, in the person's transaction: the plan must be one the engine can be installed from, and (public mode) read in full. */
async function approveInTx(client: PoolClient, p: SessionPrincipal, setup: Setup, b: Record<string, unknown>, mode: "public" | "standard"): Promise<Draft> {
  if (setup.phase !== "plan") throw refuse(409, "setup_phase", "the setup is not at the plan step");
  const draft = await latestDraft(client, p.accountId, setup);
  if (!draft) throw refuse(404, "not_found", "no draft for this setup");
  const kept = draft.roadmap.filter((r) => r.keep);
  // An approved plan that was not installed yet is approved again without a version: nothing is written, only the issue is tried again.
  if (draft.status === "approved") return draft;
  if (b["version"] !== draft.version) throw refuse(409, "draft_conflict", "the plan changed since you opened it", { version: draft.version });
  // The column check counts code points, not UTF-16 units.
  const prdLength = [...draft.prd_md].length;
  const keptKeys = new Set(kept.map((r) => r.row_key));
  const reason = kept.length === 0 ? "no_kept_rows" : prdLength < 1 || prdLength > MAX_PRD ? "prd_length" : kept.some((r) => r.depends_on.some((d) => !keptKeys.has(d))) ? "dependency_dropped" : null;
  if (reason !== null) throw refuse(409, "plan_invalid", "the plan cannot be approved as it is", { reason });
  if (mode === "public") {
    const seen = b["reviewed_row_keys"];
    if (!Array.isArray(seen) || !seen.every((k) => typeof k === "string") || (b["prd_reviewed"] !== undefined && typeof b["prd_reviewed"] !== "boolean")) throw bad();
    const all = new Set(draft.roadmap.map((r) => r.row_key));
    const given = new Set(seen as string[]);
    const missing = [...all].filter((k) => !given.has(k)).length + [...given].filter((k) => !all.has(k)).length + (b["prd_reviewed"] === true ? 0 : 1);
    if (missing > 0) throw refuse(409, "plan_not_reviewed", "read every item before you approve", { missing });
  }
  const moved = await client.query("UPDATE project_drafts SET status = 'approved', approved_by = $3, approved_at = now(), final_at = clock_timestamp(), setup_id = $4 WHERE account_id = $1 AND id = $2 AND status = 'draft'", [p.accountId, draft.id, p.userId, setup.id]);
  // No audit row for an approval that did not land.
  if (moved.rowCount !== 1) throw refuse(409, "setup_phase", "the plan was changed while it was approved");
  await client.query("SELECT audit_write('project.plan_approved', $1::jsonb)", [JSON.stringify({ setup_id: setup.id, repo_id: setup.repo_id, draft_id: draft.id, version: draft.version, review_mode: mode, reviewed_count: mode === "public" ? draft.roadmap.length : 0, kept_count: kept.length })]);
  await changed(client, p.accountId, setup);
  return draft;
}

/** POST .../draft/approve {version, reviewed_row_keys?, prd_reviewed?}. */
async function approve(deps: RunnerCloudDeps, p: SessionPrincipal, setupId: string, body: unknown): Promise<RunnerHttpResponse> {
  const b = object(body);
  const repoId = await tenant(deps, p, async (client) => (await asOwner(client), (await loadSetup(client, p.accountId, setupId, false)).repo_id));
  const mode = await reviewMode(deps, p, repoId, setupId);
  const done = await tenant(deps, p, async (client) => {
    await asOwner(client);
    // The account's engine count lock comes before any write of this transaction: the approval's audit insert holds the account row (FOR KEY SHARE, through its FK), and the subscription
    // write takes this lock and then that row FOR UPDATE, so taking the lock after the insert is a cycle (CWE-833). `engine_quantity` goes before any write that references `accounts`.
    // `requireEngineCoverage` below takes it again, which is free in the same transaction.
    await lockEngineQuantity(client, p.accountId);
    const setup = await loadSetup(client, p.accountId, setupId, true);
    const draft = await approveInTx(client, p, setup, b, mode);
    let gate: { code: string; message: string; data?: unknown } | null = null;
    try {
      await requireEngineCoverage(client, p.accountId, setup.repo_id);
    } catch (error) {
      if (!(error instanceof RunnerHttpError) || ![402, 503].includes(error.status)) throw error;
      gate = { code: error.code, message: error.message, ...(Object.keys(error.extra).length > 0 ? { data: error.extra } : {}) };
    }
    return { draft, gate };
  });
  // The approval is committed: an install that cannot be issued now is reported next to it, and approving again tries it again.
  let install: { job_id: string; attempt: number } | null = null;
  let installError: { code: string; message: string; paths?: unknown; groups?: unknown; engine_present?: unknown; all?: unknown } | null = null;
  if (done.gate === null) {
    try {
      install = await issueProjectSetup(deps, p, setupId.toLowerCase(), { fromApprove: true });
    } catch (error) {
      // Anything the issuer throws after the commit is reported next to the approval, never as a 500.
      if (!(error instanceof RunnerHttpError)) reportError(error, { stage: "plan_draft.install", route: "/api/v1/setups/:id/draft/approve" });
      installError = error instanceof RunnerHttpError ? { code: error.code, message: error.message, ...(Array.isArray(error.extra.paths) ? { paths: error.extra.paths, groups: error.extra.groups, engine_present: error.extra.engine_present, all: error.extra.all } : {}) } : { code: "install_error", message: "the install could not be issued now" };
    }
  }
  return ok({ approved: true, draft_id: done.draft.id, version: done.draft.version, review_mode: mode, install, gate: done.gate, install_error: installError });
}

/** POST .../draft/discard: the open draft is thrown away. POST .../draft/blank ("Write my own"): the open draft, if any, is replaced by an empty one, and the setup is at the plan step. */
async function discardOrBlank(deps: RunnerCloudDeps, p: SessionPrincipal, setupId: string, blank: boolean): Promise<RunnerHttpResponse> {
  return tenant(deps, p, async (client) => {
    await asOwner(client);
    const setup = await loadSetup(client, p.accountId, setupId, true);
    if (!blank) await discard(client, p.accountId, (await openDraft(client, p.accountId, setup)).id);
    else {
      if (setup.phase !== "plan" && setup.phase !== "survey") throw refuse(409, "setup_phase", "the setup is not at the survey or plan step");
      if (setup.phase === "survey" && setup.survey_live) throw refuse(409, "survey_running", "a survey is running");
      const open = await latestDraft(client, p.accountId, setup);
      if (open?.status === "approved") throw refuse(409, "setup_phase", "the plan was already approved");
      if (open) await discard(client, p.accountId, open.id);
      await lockRepoDrafts(client, setup.repo_id);
      await client.query(
        "INSERT INTO project_drafts (account_id, repo_id, setup_id, source, prd_md, roadmap, version) VALUES ($1, $2, $3, 'blank', '', '[]'::jsonb, (SELECT COALESCE(max(m.version), 0) + 1 FROM project_drafts m WHERE m.account_id = $1 AND m.repo_id = $2))",
        [p.accountId, setup.repo_id, setup.id],
      );
      await toPlan(client, p.accountId, setup.id);
    }
    await changed(client, p.accountId, setup);
    return ok({ discarded: !blank, blank });
  });
}

/** The draft Start over works from: the setup's newest draft, open or already discarded (a person who threw the plan away can still start over). An approved plan is refused, and so is a setup not at the plan step. */
async function restartableDraft(client: PoolClient, accountId: string, setup: Setup): Promise<Draft> {
  if (setup.phase !== "plan") throw refuse(409, "setup_phase", "the setup is not at the plan step");
  const draft = (await client.query<Draft>(`SELECT ${DRAFT_COLUMNS} FROM project_drafts WHERE account_id = $1 AND repo_id = $2 AND setup_id = $3 ORDER BY version DESC LIMIT 1`, [accountId, setup.repo_id, setup.id])).rows[0];
  if (!draft) throw refuse(404, "not_found", "no draft for this setup");
  if (draft.status === "approved") throw refuse(409, "setup_phase", "the plan was already approved");
  return draft;
}

/** A new project's repo has nothing to survey, so Start over on it never starts one, whatever the draft's source. */
const noSurveyFor = (setup: Setup): boolean => setup.kind === "new";

/** POST .../draft/restart ("Start over"): the open draft (if it was not thrown away already) is thrown away and a new survey starts. A public repo, or one whose visibility cannot be read, is refused before anything is written; a start that fails after the move puts the draft and the step back.
 * On a new project the draft is thrown away and the setup goes back to the plan step with no draft and no survey (run_id null, no visibility read). */
async function restart(deps: RunnerCloudDeps, p: SessionPrincipal, setupId: string, body: unknown): Promise<RunnerHttpResponse> {
  // PH-4.10e: a private twin's survey needs the person's public consent again, so Start over takes `{consent}` like the first start does (no body is no consent). Read first: a bad body writes nothing.
  const publicConsented = consentOf(body);
  const first = await tenant(deps, p, async (client) => (await asOwner(client), loadSetup(client, p.accountId, setupId, false)));
  const noSurvey = noSurveyFor(first);
  const block = noSurvey ? null : blockFor(await readRepoVisibility(deps, p.accountId, first.repo_id));
  if (block !== null) throw blockError(block);
  const old = await tenant(deps, p, async (client) => {
    await asOwner(client);
    const setup = await loadSetup(client, p.accountId, setupId, true);
    const draft = await restartableDraft(client, p.accountId, setup);
    // The kind of start was decided before the lock; if the setup's kind changed since, nothing is written (a survey would skip the visibility check).
    if (noSurveyFor(setup) !== noSurvey) throw refuse(409, "setup_phase", "the plan changed while it was started over");
    if (draft.status === "draft") await discard(client, p.accountId, draft.id);
    // An interview draft's start over leaves the new project as a fresh one is: at the plan step with no draft, so the door shows again.
    await client.query(`UPDATE project_setups SET ${noSurvey ? "" : "phase = 'survey', "}state = 'ok', updated_at = now() WHERE account_id = $1 AND id = $2`, [p.accountId, setup.id]);
    await changed(client, p.accountId, setup);
    // Only a draft this call threw away is put back when the start fails; one that was already discarded stays so.
    return draft.status === "draft" ? draft.id : null;
  });
  if (noSurvey) return ok({ setup_id: setupId, run_id: null });
  try {
    return ok(await startSurvey(deps, p, setupId, { publicConsented }));
  } catch (error) {
    await tenant(deps, p, async (client) => {
      if (old !== null) await client.query("UPDATE project_drafts SET status = 'draft', final_at = NULL WHERE account_id = $1 AND id = $2 AND status = 'discarded'", [p.accountId, old]);
      await toPlan(client, p.accountId, setupId);
    });
    throw error;
  }
}

/** The routes below /api/v1/setups/:id/draft: GET and PUT on it, and POST on `approve`, `discard`, `blank` and `restart`. */
export async function draftRoute(deps: RunnerCloudDeps, p: SessionPrincipal, method: "GET" | "PUT" | "POST", setupId: string, action: string | null, body: unknown): Promise<RunnerHttpResponse> {
  if (!UUID.test(setupId)) throw refuse(404, "not_found", "no such setup");
  const id = setupId.toLowerCase();
  if (action === null && method === "GET") return readDraft(deps, p, id);
  if (action === null && method === "PUT") return putDraft(deps, p, id, body);
  if (method !== "POST") throw refuse(404, "not_found", "no such route");
  if (action === "approve") return approve(deps, p, id, body);
  if (action === "discard" || action === "blank" || action === "restart") {
    if (action === "restart") return restart(deps, p, id, body);
    if (body !== null && body !== undefined) throw bad();
    return discardOrBlank(deps, p, id, action === "blank");
  }
  throw refuse(404, "not_found", "no such route");
}
