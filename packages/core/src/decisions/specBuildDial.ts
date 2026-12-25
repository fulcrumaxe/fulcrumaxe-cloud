import type { Pool, PoolClient } from 'pg';
import { getCurrentDialSetting } from '@fx/db/src/decisions.js';
import { withTenant } from '../tenancy/withTenant.js';
import { approvalPointsIn } from '../verify/journeys.js';

/**
 * D#587: the `approve_spec_build` dial, read. After a Feature (or Critical) item's Spec is published, the build follows with no second click only when the
 * repository's dial for it is `act`. The dial is the person's standing decision (Autonomous writes it); every fixed rule below is checked first and no dial value
 * moves it:
 *
 *  - an item that is not internal (`external_needs_approval`) never goes on by itself, whatever the dial says;
 *  - the repository's own loop owns the item (`owned_by_internal_loop`);
 *  - a halted item and an item not at Spec ready. A Spec that plans two or more pull requests is `parent_splits` unless the caller asks with `allowSplit` (the dial's go then
 *    means "make the children, as the person's approval would", never a build of the parent).
 *
 * What the dial does NOT touch, because the build start reads them itself: the spend limits and reservation (`refused_spend` waits), the build slot, the
 * executor seat and the write installation. A go from here only means "the person's approval is not asked for a second time".
 *
 * No row is `ask` (the catalogue default): a repository that never chose Autonomous keeps "Approve the Spec and build". A stored value other than `act` is `ask`.
 */
export const SPEC_BUILD_DIAL = 'approve_spec_build';

export type SpecBuildDecision =
  | { go: true; dialVersion: number; split: boolean }
  | { go: false; why: 'dial_ask' | 'start_held' | 'external_needs_approval' | 'owned_by_internal_loop' | 'halted' | 'not_spec_ready' | 'parent_splits' | 'nothing_checked_by_browser' | 'no_item' | 'no_repo' };

/** Whether the repository's newest version of the dial is `act`. A read only; the caller holds a tenant transaction. */
export async function specBuildDialIsAct(client: PoolClient, repoId: string): Promise<{ act: boolean; version: number | null }> {
  const row = await getCurrentDialSetting(client, repoId, SPEC_BUILD_DIAL);
  return { act: row !== null && row.disposition === 'act', version: row?.version ?? null };
}

/**
 * The decision for one item, read in the caller's tenant transaction.
 *
 * A Spec that plans two or more pull requests is never a build of the parent: by default it answers `parent_splits`. A caller that passes `allowSplit` is the one that
 * makes the children (a person's approval of that Spec does exactly this), and gets `{ go: true, split: true }` once every other rule has passed; it must NOT start a build
 * from that answer. `split` is false for a one-pull-request Spec.
 */
export async function readSpecBuildDecision(client: PoolClient, accountId: string, workItemId: string, opts: { allowSplit?: boolean } = {}): Promise<SpecBuildDecision> {
  const item = (
    await client.query<{ stage: string; provenance: string; repo_id: string | null; halted: boolean; planned_count: number | null; spec_body: string | null; execution_mode: string | null }>(
      `SELECT w.stage, w.provenance, w.repo_id, w.halted_at IS NOT NULL AS halted,
              (SELECT r.execution_mode FROM repos r WHERE r.account_id = w.account_id AND r.id = w.repo_id) AS execution_mode,
              (SELECT s.body FROM spec_versions s WHERE s.account_id = w.account_id AND s.work_item_id = w.id AND s.erased_at IS NULL ORDER BY s.version DESC LIMIT 1) AS spec_body,
              (SELECT CASE WHEN jsonb_typeof(s.frontmatter -> 'planned_prs') = 'array' THEN jsonb_array_length(s.frontmatter -> 'planned_prs') ELSE 0 END
                 FROM spec_versions s WHERE s.account_id = w.account_id AND s.work_item_id = w.id AND s.erased_at IS NULL ORDER BY s.version DESC LIMIT 1) AS planned_count
         FROM work_items w WHERE w.id = $1::uuid AND w.account_id = $2::uuid`,
      [workItemId, accountId],
    )
  ).rows[0];
  if (!item) return { go: false, why: 'no_item' };
  // Fail closed: only the exact literal "internal" is internal.
  if (item.provenance !== 'internal') return { go: false, why: 'external_needs_approval' };
  if (item.repo_id === null) return { go: false, why: 'no_repo' };
  const owner = await client.query<{ owner_process: string }>('SELECT owner_process FROM proposals WHERE account_id = $1::uuid AND work_item_id = $2::uuid LIMIT 1', [accountId, workItemId]);
  const ownerProcess = owner.rows[0]?.owner_process ?? null;
  if (ownerProcess !== null && ownerProcess !== 'product') return { go: false, why: 'owned_by_internal_loop' };
  if (item.halted) return { go: false, why: 'halted' };
  if (item.stage !== 'spec_ready') return { go: false, why: 'not_spec_ready' };
  const split = Number(item.planned_count ?? 0) >= 2;
  if (split && opts.allowSplit !== true) return { go: false, why: 'parent_splits' };
  // D#6: a Spec that leaves nothing to the browser check is a person's to approve, so they see that before anything is spent.
  if (approvalPointsIn(item.spec_body, item.execution_mode).nothing_by_browser)return { go: false, why: 'nothing_checked_by_browser' };
  // A hold a person put on the start (`declined`), or a start question still open, stands: the dial does not override it.
  const held = await client.query('SELECT 1 FROM start_gate WHERE account_id = $1::uuid AND work_item_id = $2::uuid AND outcome IN (\'declined\', \'asked\') LIMIT 1', [accountId, workItemId]);
  if (held.rows.length > 0) return { go: false, why: 'start_held' };
  const dial = await specBuildDialIsAct(client, item.repo_id);
  return dial.act ? { go: true, dialVersion: dial.version!, split } : { go: false, why: 'dial_ask' };
}

export async function decideSpecBuild(pool: Pool, accountId: string, workItemId: string, opts: { allowSplit?: boolean } = {}): Promise<SpecBuildDecision> {
  return withTenant(pool, accountId, (client) => readSpecBuildDecision(client, accountId, workItemId, opts));
}
