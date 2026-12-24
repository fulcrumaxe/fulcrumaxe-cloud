import type { Pool } from "pg";
import { withTenant } from "@fx/db/src/withTenant.js";
import { BASE_SYNCED } from "@fx/core/src/work-items/baseSync.js";

/**
 * A push to the public repository that nobody pressed sends only a private head the platform can account for from its own records: the pushes the gh-proxy forwarded
 * for this item's own runs on this branch (`platform_ref_pushes`) and the merges its base sync made (`base_synced`), followed back to the branch's creation or to the
 * private head last published. Nothing an agent reports is read.
 *
 * `branch_changed`: a commit no record accounts for, although every run that could have pushed has records. `no_record`: a run has none (or the records could not be
 * read), so "someone else wrote this" cannot be told from "our record is missing". Neither is ever published.
 */
export type Unproven = "branch_changed" | "no_record";

/** A record is written after GitHub has answered the push, not with it: it is looked for again this many milliseconds apart before anything is decided. */
export const PROOF_WAITS_MS: readonly number[] = [1000, 2000, 4000];

export interface ProofInput {
  accountId: string;
  workItemId: string;
  /** The run whose end this publish is. */
  runId: string;
  repoId: string;
  branch: string;
  head: string;
  /** The private head the public branch was last built from, or null before the first publish. */
  published: string | null;
  /** Whether `from..head` is only the platform's base merges, as GitHub shows them: asked for merges on top of the newest push. */
  onlyMerges: (from: string, head: string) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
}

async function once(pool: Pool, i: ProofInput): Promise<Unproven | null> {
  const { pushes, merges, unrecorded } = await withTenant(pool, i.accountId, async (c) => ({
    pushes: (await c.query<{ old_sha: string | null; new_sha: string }>("SELECT old_sha, new_sha FROM platform_ref_pushes WHERE account_id = $1 AND repo_id = $2 AND work_item_id = $3 AND ref = $4", [i.accountId, i.repoId, i.workItemId, `refs/heads/${i.branch}`])).rows,
    merges: (await c.query<{ dedupe_key: string; head_sha: string }>("SELECT dedupe_key, head_sha FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'pr_head_pushed' AND code = $3 AND head_sha IS NOT NULL", [i.accountId, i.workItemId, BASE_SYNCED])).rows,
    // The run being published, or an earlier build of the item, that the recorder shows nothing for.
    unrecorded: (await c.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM agent_runs r WHERE r.account_id = $1 AND r.work_item_id = $2 AND r.role = 'executor' AND r.status = 'succeeded'
          AND NOT EXISTS (SELECT 1 FROM platform_ref_pushes p WHERE p.account_id = r.account_id AND p.run_id = r.id)`,
      [i.accountId, i.workItemId],
    )).rows[0]!.n,
  }));
  const mergedFrom = new Map(merges.map((m) => [m.head_sha, m.dedupe_key.slice(BASE_SYNCED.length + 1).split("..")[0]!]));
  const pushed = new Set(pushes.map((p) => p.new_sha));
  // The merges on top of the newest push are also held to what GitHub shows for them (the App's, signed, the right second parent).
  let below = i.head;
  while (below !== i.published && !pushed.has(below) && mergedFrom.has(below)) below = mergedFrom.get(below)!;
  const why: Unproven = unrecorded === 0 ? "branch_changed" : "no_record";
  if (below !== i.head && !(await i.onlyMerges(below, i.head))) return why;
  const seen = new Set<string>();
  const todo = [below];
  for (let at = todo.pop(); at !== undefined; at = todo.pop()) {
    if (at === i.published) return null;
    if (seen.has(at)) continue;
    seen.add(at);
    for (const p of pushes) {
      if (p.new_sha !== at) continue;
      if (p.old_sha === null) return null;
      todo.push(p.old_sha);
    }
    const first = mergedFrom.get(at);
    if (first !== undefined) todo.push(first);
  }
  return why;
}

/** Null when the head is accounted for; else why not, after looking again for a late record. A read that fails is `no_record`. */
export async function proveHead(pool: Pool, input: ProofInput): Promise<Unproven | null> {
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  let why: Unproven | null = "no_record";
  for (const wait of [0, ...PROOF_WAITS_MS]) {
    if (wait > 0) await sleep(wait);
    try {
      why = await once(pool, input);
    } catch {
      // fx-swallow-ok: the database or GitHub could not be asked; nothing is proven, and the cause can carry names
      why = "no_record";
    }
    if (why === null) return null;
  }
  return why;
}
