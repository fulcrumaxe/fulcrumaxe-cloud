import { withTenant } from "@fx/db/src/withTenant.js";
import type { Pool, PoolClient } from "pg";
import { PUBLISH_ATTEMPT_LIMIT } from "@fx/core/src/repos/planePushRecord.js";
import { readTransientDue } from "@fx/core/src/repos/publishTransient.js";
import { REFUSED_UPDATE_SQL, UPDATE_WAKE_EVENT, UPDATE_WAKE_LIMIT } from "@fx/core/src/repos/refusedUpdate.js";
import { WAKE_WINDOW_DAYS } from "@fx/core/src/repos/publishWakeCheck.js";
import { findMissedGateAsks } from "./gateReask.js";
import { TERMINAL_WORK_ITEM_STAGES } from "@fx/core/src/work-items/stages.js";
import { readLookDue } from "@fx/core/src/work-items/partContext.js";
import { readOverlapUpdateDue } from "@fx/core/src/work-items/overlapUpdate.js";
import { readHeldSends } from "@fx/core/src/work-items/personObjection.js";
import { PLANE_PUBLISH_ROLE } from "@fx/runner";
import { PUBLISH_LOST_AFTER_MS, WAKE_RETRY_CODES } from "./planePublish.js";
import { heldArms } from "./holdDisarm.js";
import { readDueParts } from "./siblingConflictWake.js";

/**
 * Which refused publishes are worth looking at after a main branch moved on. These are only the lists: what may actually be pushed is decided item by item in
 * `planePublish.ts` (`wakeRetry`, over `publishWakeCheck.ts`). A refusal older than `WAKE_WINDOW_DAYS` is left to a person.
 */
export { WAKE_WINDOW_DAYS };
/** The most items one list holds. */
export const WAKE_LIST_LIMIT = 50;
/** The most accounts one backstop pass looks at; the next pass goes on from there. */
export const WAKE_ACCOUNT_PAGE = 200;

const CANDIDATE_SQL = `FROM plane_pushes p JOIN work_items w ON w.account_id = p.account_id AND w.id = p.work_item_id
  WHERE p.account_id = $1 AND p.state = 'refused' AND p.code = ANY($2::text[]) AND p.managed_by_person_at IS NULL
    AND p.updated_at > now() - make_interval(days => $3::integer)
    AND w.halted_at IS NULL AND w.stack_parent_id IS NULL AND w.stage <> ALL($4::text[])
    AND (SELECT count(*) FROM plane_push_attempts a WHERE a.account_id = p.account_id AND a.plane_push_id = p.id AND a.kind = 'push') < $5`;
const candidateArgs = (accountId: string): unknown[] => [accountId, WAKE_RETRY_CODES, WAKE_WINDOW_DAYS, TERMINAL_WORK_ITEM_STAGES, PUBLISH_ATTEMPT_LIMIT - 1];

/** The same for an open public pull request whose newest update was refused (refusedUpdate.ts): the row stays `pr_opened`, so it is found by the attempt. */
const UPDATE_CANDIDATE_SQL = `FROM plane_pushes p JOIN work_items w ON w.account_id = p.account_id AND w.id = p.work_item_id CROSS JOIN ${REFUSED_UPDATE_SQL} ru
  WHERE p.account_id = $1 AND p.managed_by_person_at IS NULL AND ru.finished_at > now() - make_interval(days => $2::integer)
    AND w.halted_at IS NULL AND w.stack_parent_id IS NULL AND w.stage <> ALL($3::text[])
    AND (SELECT count(*) FROM run_events e WHERE e.account_id = p.account_id AND e.run_id = ru.build_run AND e.kind = $4) < $5`;
const updateArgs = (accountId: string): unknown[] => [accountId, WAKE_WINDOW_DAYS, TERMINAL_WORK_ITEM_STAGES, UPDATE_WAKE_EVENT, UPDATE_WAKE_LIMIT];

/**
 * Planned parts of paired repositories whose one look is due: passed review, the public pull request open, and everything each left a point to merged. That merge
 * is in the public repository, so it is the push of the private default branch (and the backstop) that finds them here (`lookUpdate` in planePublish.ts).
 */
async function pairedDueParts(c: PoolClient, accountId: string, repoId: string | null = null): Promise<Array<{ id: string; repo_id: string }>> {
  const { rows } = await c.query<{ id: string; repo_id: string }>(
    `SELECT w.id, w.repo_id FROM work_items w
       JOIN plane_pushes p ON p.account_id = w.account_id AND p.work_item_id = w.id AND p.repo_id = w.repo_id AND p.state = 'pr_opened' AND p.managed_by_person_at IS NULL
       JOIN repo_pairing g ON g.account_id = w.account_id AND g.repo_id = w.repo_id AND lower(g.code_repo) = lower(p.code_repo)
      WHERE w.account_id = $1 AND ($2::uuid IS NULL OR w.repo_id = $2) AND w.parent_id IS NOT NULL AND w.stage = 'review_passed' AND w.halted_at IS NULL AND w.provenance = 'internal'
      ORDER BY w.created_at, w.id`,
    [accountId, repoId],
  );
  const due: Array<{ id: string; repo_id: string }> = [];
  for (const r of rows) if (await readLookDue(c, accountId, r.id)) due.push(r);
  return due;
}

/** Paired items the merge check holds for files public main changed since their review (`overlapUpdate` in planePublish.ts): the private push of what merged there finds them. */
async function pairedOverlapped(c: PoolClient, accountId: string, repoId: string | null = null): Promise<Array<{ id: string; repo_id: string }>> {
  const { rows } = await c.query<{ id: string; repo_id: string }>(
    `SELECT w.id, w.repo_id FROM work_items w
       JOIN plane_pushes p ON p.account_id = w.account_id AND p.work_item_id = w.id AND p.repo_id = w.repo_id AND p.state = 'pr_opened' AND p.managed_by_person_at IS NULL
       JOIN repo_pairing g ON g.account_id = w.account_id AND g.repo_id = w.repo_id AND lower(g.code_repo) = lower(p.code_repo)
       CROSS JOIN LATERAL (SELECT e.reasons FROM work_item_driver_events e WHERE e.account_id = w.account_id AND e.work_item_id = w.id AND e.kind = 'merge_gate' ORDER BY e.seq DESC LIMIT 1) m
      WHERE w.account_id = $1 AND ($2::uuid IS NULL OR w.repo_id = $2) AND w.stage = 'review_passed' AND w.halted_at IS NULL AND w.stack_parent_id IS NULL
        AND m.reasons && ARRAY['overlap_unreviewed', 'ordered_resource_out_of_order', 'public_head_not_reviewed']
      ORDER BY w.created_at, w.id LIMIT $3`,
    [accountId, repoId, WAKE_LIST_LIMIT],
  );
  const due: Array<{ id: string; repo_id: string }> = [];
  for (const r of rows) if (await readOverlapUpdateDue(c, accountId, r.id)) due.push(r);
  return due;
}

/** The refused items of one repository, oldest refusal first; then those with a refused update, and the paired items whose look or update is due. */
export async function refusedPublishItems(pool: Pool, input: { accountId: string; repoId: string }): Promise<string[]> {
  const rows = await withTenant(pool, input.accountId, async (c) => [
    ...(await c.query<{ id: string }>(`SELECT w.id ${CANDIDATE_SQL} AND w.repo_id = $6 ORDER BY p.updated_at, w.id LIMIT $7`, [...candidateArgs(input.accountId), input.repoId, WAKE_LIST_LIMIT])).rows,
    ...(await c.query<{ id: string }>(`SELECT w.id ${UPDATE_CANDIDATE_SQL} AND w.repo_id = $6 ORDER BY ru.finished_at, w.id LIMIT $7`, [...updateArgs(input.accountId), input.repoId, WAKE_LIST_LIMIT])).rows,
    ...(await pairedDueParts(c, input.accountId, input.repoId)),
    ...(await pairedOverlapped(c, input.accountId, input.repoId)),
    ...(await readTransientDue(c, input.accountId, { repoId: input.repoId }, WAKE_LIST_LIMIT)),
    ...(await readHeldSends(c, input.accountId, { repoId: input.repoId }, { limit: WAKE_LIST_LIMIT })),
  ]);
  return [...new Set(rows.map((r) => r.id))].slice(0, WAKE_LIST_LIMIT);
}

/**
 * A walk over all accounts, a page at a time (the same walk the backend tombstone sweep makes). The account list is read on the platform pool; everything
 * about an account is read under its own tenant.
 */
function accountWalk<T>(pools: { platformOpsPool: Pool; runnerPool: Pool }, event: string, read: (c: PoolClient, accountId: string) => Promise<T[]>): () => Promise<T[]> {
  const start = "00000000-0000-0000-0000-000000000000";
  let cursor = start;
  return async () => {
    const page = (await pools.platformOpsPool.query<{ id: string }>("SELECT id FROM accounts WHERE id > $1 ORDER BY id LIMIT $2", [cursor, WAKE_ACCOUNT_PAGE])).rows;
    cursor = page.length < WAKE_ACCOUNT_PAGE ? start : page[page.length - 1]!.id;
    const found: T[] = [];
    for (const { id: accountId } of page) {
      try {
        found.push(...(await withTenant(pools.runnerPool, accountId, (c) => read(c, accountId))));
      } catch {
        // fx-swallow-ok: one account that cannot be read must not stop the others; the next pass reads it again
        console.warn(JSON.stringify({ event, account_id: accountId }));
      }
    }
    return found;
  };
}

/** The backstop for a lost push event: the repositories that hold a refused item. */
export function createRefusedPublishScan(pools: { platformOpsPool: Pool; runnerPool: Pool }): () => Promise<Array<{ accountId: string; repoId: string }>> {
  return accountWalk(pools, "plane.refused_publish_scan_failed", async (c, accountId) => {
    const first = (await c.query<{ repo_id: string }>(`SELECT DISTINCT w.repo_id ${CANDIDATE_SQL}`, candidateArgs(accountId))).rows;
    const updates = (await c.query<{ repo_id: string }>(`SELECT DISTINCT w.repo_id ${UPDATE_CANDIDATE_SQL}`, updateArgs(accountId))).rows;
    return [...new Set([...first, ...updates, ...(await pairedDueParts(c, accountId)), ...(await pairedOverlapped(c, accountId)), ...(await readTransientDue(c, accountId, {}, WAKE_LIST_LIMIT)), ...(await readHeldSends(c, accountId, {}, { limit: WAKE_LIST_LIMIT }))].map((r) => r.repo_id))].map((repoId) => ({ accountId, repoId }));
  });
}

/** Held parts whose look is due, over every account (paired ones come with the refused publishes): for a delivery that was lost, or came while a run was going. */
export function createDuePartScan(pools: { platformOpsPool: Pool; runnerPool: Pool }): () => Promise<Array<Awaited<ReturnType<typeof readDueParts>>[number] & { accountId: string }>> {
  return accountWalk(pools, "sibling_conflict_wake.due_scan_failed", async (c, accountId) => (await readDueParts(c, accountId, null)).map((due) => ({ ...due, accountId })));
}

/** Items the gate answered and nothing asked about again (gateReask.ts `findMissedGateAsks`), over every account. */
export function createMissedGateScan(pools: { platformOpsPool: Pool; runnerPool: Pool }): () => Promise<Array<{ accountId: string; workItemId: string }>> {
  return accountWalk(pools, "gate_reask.missed_scan_failed", async (c, accountId) => (await findMissedGateAsks(c, accountId)).map((workItemId) => ({ accountId, workItemId })));
}

/** The held items with an arm that may still stand (holdDisarm.ts `heldArms`), over every account. */
export function createHeldArmScan(pools: { platformOpsPool: Pool; runnerPool: Pool }): () => Promise<Awaited<ReturnType<typeof heldArms>>> {
  return accountWalk(pools, "hold.held_arm_scan_failed", (c, accountId) => heldArms(c, accountId));
}

/**
 * Publish runs that never left `pending`: their worker died between creating the run and starting it, and while one stands no other push of its repository
 * starts. The lost-run check lists `running` runs only, so these are found here and settled by the same settler, at the same age.
 */
export function createStalePublishScan(pools: { platformOpsPool: Pool; runnerPool: Pool }): () => Promise<Array<{ accountId: string; runId: string }>> {
  return accountWalk(pools, "plane.stale_publish_scan_failed", async (c, accountId) =>
    (
      await c.query<{ id: string }>(
        "SELECT id FROM agent_runs WHERE account_id = $1 AND role = $2 AND status = 'pending' AND sandbox_requested_at < now() - make_interval(secs => $3) ORDER BY sandbox_requested_at LIMIT $4",
        [accountId, PLANE_PUBLISH_ROLE, PUBLISH_LOST_AFTER_MS / 1000, WAKE_LIST_LIMIT],
      )
    ).rows.map((r) => ({ accountId, runId: r.id })),
  );
}
