import { reportError } from "@fx/telemetry";
import { SubItemApprovalError } from "@fx/core/src/decisions/approveSubItem.js";
import { readChildLaunch, type ChildLaunchDeps } from "@fx/core/src/decisions/childLaunch.js";
import { announceNewRunAction, type RunActionSignal } from "@fx/core/src/runActions/index.js";
import { readsOwnSpecSql } from "@fx/core/src/work-items/stages.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import type { PoolClient } from "pg";
import type { RouteContext } from "../registry.js";

/**
 * A person's "Approve the Spec and build" on a split parent (a Spec that plans two or more pull requests) starts the planned PRs that can start now, in that
 * person's own name. The parent itself never builds: its workflow answers `children_launched` and ends.
 *
 * Without this the only thing that ever started a child was the auto-start pass's dial launch, and that pass lists a child only while the account's weekly
 * auto-start limit is confirmed (`planned_pr_child_list_due`, migration 0920). An account with automatic starts off got its parent approved and its children
 * left at Triaged with no start, no ask and no reason on any card.
 *
 * Each child goes through the same approval a person's Approve on its card makes (`approveSubItem`: the launch checks, a `launch_sub_item` receipt in the
 * person's name, the child's own advance request), so this adds no second way to start a child. Only children with no blocker on the dial's own reading are
 * offered: a child that waits on a sibling keeps waiting (the person's card Approve may still start it out of order, as before), and so does one held for any
 * other reason. A refused or failed launch never fails the parent's approval; the auto-start pass and the child's card are still there. A repeat click is a
 * replay at every step (a started child is `work_started` and is not offered again).
 *
 * Runs after the approval's transaction has committed (the children and the approval row must be visible to the receipt login).
 */

/** What starting one planned PR needs from the worker (the receipt login): `subItemApprovals.ts`'s approver. */
export type ChildApprover = (input: { principal: { accountId: string; userId: string; tokenId?: string }; workItemId: string; key: string; viaParentApproval?: boolean; pressed?: boolean }) => Promise<{ advanceActionId: string | null; childLaunchedId?: string | null }>;

export interface SplitChildLaunchCounts {
  offered: number;
  started: number;
  refused: number;
}

export async function startSplitParentChildren(ctx: RouteContext, workItemId: string, deps: { getApprover: () => Promise<ChildApprover | null>; signal: RunActionSignal; log?: (line: string) => void }): Promise<SplitChildLaunchCounts> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const { accountId, userId, tokenId } = ctx.principal;
  const counts: SplitChildLaunchCounts = { offered: 0, started: 0, refused: 0 };
  if (tokenId) return counts;
  const keys = await withTenant(ctx.pool, accountId, userId, tokenId, async (client) =>
    (
      await client.query<{ planned_pr_key: string }>(
        `SELECT c.planned_pr_key FROM work_items c
          WHERE c.parent_id = $1::uuid AND c.planned_pr_key IS NOT NULL AND c.stage = 'triaged'
            AND planned_pr_child_blocker(c.id, false, true) IS NULL
          ORDER BY c.created_at, c.id`,
        [workItemId],
      )
    ).rows.map((r) => r.planned_pr_key),
  );
  if (keys.length === 0) return counts;
  // Resolved only now: an approval with no ready planned PR never touches the worker.
  const approver = await deps.getApprover();
  if (approver === null) {
    log(JSON.stringify({ event: "approve.children_unavailable", work_item_id: workItemId, children: keys.length }));
    return counts;
  }
  for (const key of keys) {
    counts.offered += 1;
    try {
      const done = await approver({ principal: { accountId, userId }, workItemId, key, viaParentApproval: true, pressed: true });
      if (done.childLaunchedId && done.advanceActionId) {
        counts.started += 1;
        await announceNewRunAction({ signal: deps.signal }, { actionId: done.advanceActionId, accountId, kind: "advance_work_item" });
      }
    } catch (err) {
      // A refusal (its fixed code) or a fault: the child stays where it is, its card says why, and the approval stands. A fault is also reported.
      counts.refused += 1;
      if (!(err instanceof SubItemApprovalError)) reportError(err, { stage: "approve.split_children" });
      const code = (err as { code?: unknown } | null)?.code;
      log(JSON.stringify({ event: "approve.child_not_started", work_item_id: workItemId, code: typeof code === "string" ? code.slice(0, 64) : "error" }));
    }
  }
  log(JSON.stringify({ event: "approve.children_started", work_item_id: workItemId, ...counts }));
  return counts;
}

/** What a split parent's card says instead of "an agent is building this": the parent is never built, and these are its planned PRs. */
export interface SplitChildren {
  planned: number;
  made: number;
  started: number;
  closed: number;
  /** The planned PRs made and not started, grouped by what their own cards say to this person; null when a card says nothing to them. */
  held: { sentence: string | null; count: number }[];
}

/**
 * Null unless the item's newest Spec plans two or more pull requests. Read now from the rows, nothing stored. Only the planned PRs of that Spec count (not follow-ups,
 * not one a newer Spec dropped), so `made` = `started` + `closed` + the held counts and is never over `planned`. A PR still waiting at Triaged answers exactly as its
 * own card does (`readChildLaunch` as a person, and no "you can start it" for someone who may not). Must run in a tenant transaction; `room` must take no lock.
 */
export async function readSplitChildren(client: PoolClient, input: { accountId: string; workItemId: string; mayStart: boolean; room: ChildLaunchDeps["room"] }): Promise<SplitChildren | null> {
  const { accountId, workItemId, mayStart, room } = input;
  const spec = await client.query<{ keys: string[] }>(
    `SELECT ARRAY(SELECT e ->> 'key' FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.frontmatter -> 'planned_prs') = 'array' THEN s.frontmatter -> 'planned_prs' ELSE '[]'::jsonb END) e) AS keys
       FROM work_items w JOIN spec_versions s ON s.account_id = w.account_id AND s.work_item_id = w.id AND s.erased_at IS NULL
      WHERE w.id = $1::uuid AND w.account_id = $2::uuid AND ${readsOwnSpecSql("w")}
      ORDER BY s.version DESC LIMIT 1`,
    [workItemId, accountId],
  );
  const keys = spec.rows[0]?.keys ?? [];
  if (keys.length < 2) return null;
  const { rows: children } = await client.query<{ id: string; stage: string }>(
    "SELECT id, stage FROM work_items WHERE account_id = $1::uuid AND parent_id = $2::uuid AND planned_pr_key = ANY($3::text[]) AND follow_up_id IS NULL ORDER BY created_at, id",
    [accountId, workItemId, keys],
  );
  let started = 0;
  let closed = 0;
  const held = new Map<string | null, number>();
  for (const child of children) {
    if (child.stage === "closed" || child.stage === "closed_unmerged") {
      closed += 1;
      continue;
    }
    const launch = child.stage === "triaged" ? await readChildLaunch(client, { accountId, childId: child.id, person: true, deps: { room } }) : null;
    if (launch === null || launch.started) {
      started += 1;
      continue;
    }
    const own = launch.offers === "start" && !mayStart ? null : launch.sentence;
    const sentence = [own, launch.warning?.sentence].filter(Boolean).join(" ") || null;
    held.set(sentence, (held.get(sentence) ?? 0) + 1);
  }
  return { planned: keys.length, made: children.length, started, closed, held: [...held].map(([sentence, count]) => ({ sentence, count })) };
}
