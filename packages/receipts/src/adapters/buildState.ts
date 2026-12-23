import { PUBLISH_ATTEMPT_LIMIT, RESTAMPABLE } from "@fx/core/src/repos/planePushRecord.js";
import { PRIVATE_PR_MARKER, readItemPull } from "@fx/core/src/work-items/stackParentPull.js";
import { withTenant } from "@fx/spend";
import type { BuildPr, BuildState, BuildStatePort } from "../ports.js";

type TenantPool = Parameters<typeof withTenant>[0];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA = /^[0-9a-f]{40}$/;

/**
 * The head of the item's own pull request, from the runs of its current attempt (`readItemPull`): the newest of
 *  - a runner run's done event that names this number (`headOid`, written by the platform);
 *  - a publish run of one of those executor runs. A paired sandbox build opens the private pull request on the executor run (`plane.private_pr`), and the head
 *    it was published from is written on the separate `plane_publish` run whose parent that is (packages/worker planePublish.ts `finishAttempt`).
 * A run that recorded another number contributes nothing. An executor run's envelope is never read here: it is the agent's own report.
 */
const HEAD_SQL = `WITH built AS (
    SELECT r.id, r.created_at,
           COALESCE(CASE WHEN ev.payload->>'prNumber' ~ '^[0-9]{1,9}$' THEN ev.payload->>'prNumber' END,
                    CASE WHEN opened.payload->>'pr' ~ '^[0-9]{1,9}$' THEN opened.payload->>'pr' END)::bigint AS pr_number,
           ev.payload->>'headOid' AS head_sha
      FROM agent_runs r
      LEFT JOIN LATERAL (
        SELECT e.payload FROM run_events e
         WHERE r.runtime = 'runner' AND r.status = 'succeeded' AND e.account_id = r.account_id AND e.run_id = r.id AND e.kind = 'run.status_changed'
           AND e.payload->>'viaRunnerDone' = 'true' AND e.payload ? 'prNumber'
         ORDER BY e.seq DESC LIMIT 1) ev ON true
      LEFT JOIN LATERAL (
        SELECT m.payload FROM run_events m
         WHERE m.account_id = r.account_id AND m.run_id = r.id AND m.kind = '${PRIVATE_PR_MARKER}'
         ORDER BY m.seq DESC LIMIT 1) opened ON true
     WHERE r.account_id = $1 AND r.work_item_id = $2 AND r.id = ANY($3::uuid[]))
  SELECT head_sha FROM (
    SELECT head_sha, created_at, id FROM built WHERE pr_number = $4
    UNION ALL
    SELECT p.envelope->'publish'->>'private_head', p.created_at, p.id
      FROM agent_runs p JOIN built b ON b.id = p.parent_run_id
     WHERE p.account_id = $1 AND p.work_item_id = $2 AND p.role = 'plane_publish' AND (b.pr_number IS NULL OR b.pr_number = $4)
  ) heads
  WHERE head_sha IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 1`;

/**
 * The head of an unpaired item whose runs record none (an ordinary sandbox build): number AND head from ONE platform event, the newest by the table's own
 * order (`seq`), written since the current attempt began. These kinds name a head the platform itself read from GitHub. A later push that wrote no event
 * leaves an older head here, and the close refuses it (`head_moved`). The head can include a person's commits (a review started on their push), which is
 * what the git port's commit check is for.
 */
const EVENT_HEAD_SQL = `SELECT e.pr_number, e.head_sha FROM work_item_driver_events e
  WHERE e.account_id = $1 AND e.work_item_id = $2 AND e.kind IN ('review_started', 'review_verdicts', 'head_refresh')
    AND e.pr_number IS NOT NULL AND e.head_sha IS NOT NULL
    AND e.created_at >= (SELECT min(r.created_at) FROM agent_runs r WHERE r.account_id = $1 AND r.work_item_id = $2 AND r.id = ANY($3::uuid[]))
  ORDER BY e.seq DESC LIMIT 1`;

/** Whether an item's code stays local, as SQL over its `work_items` and `repos` rows: the repository is local-only, or the item is placed on the local runner of one that is not verified. */
export const localOnlySql = (item: string, repo: string): string =>
  `COALESCE(${repo}.execution_mode = 'runner_local' OR (${item}.placement = 'runner' AND ${repo}.execution_mode IS DISTINCT FROM 'runner_verified'), false)`;
const LOCAL_ONLY_SQL = `SELECT ${localOnlySql("w", "r")} AS local FROM work_items w LEFT JOIN repos r ON r.id = w.repo_id AND r.account_id = w.account_id WHERE w.account_id = $1 AND w.id = $2`;

/** Whether an item's change is published through a pair: its events then carry the PUBLIC pull request's number, which is not the one acted on. */
const PAIRED_SQL = "SELECT 1 FROM plane_pushes WHERE account_id = $1 AND work_item_id = $2 LIMIT 1";
/** Whether a runner built any of these runs: its `done` report is where its head comes from, so "not reviewed" is not the reason it has none. */
const RUNNER_SQL = "SELECT 1 FROM agent_runs WHERE account_id = $1 AND id = ANY($2::uuid[]) AND runtime = 'runner' LIMIT 1";

const ANY_BUILD_SQL = "SELECT 1 FROM agent_runs WHERE account_id = $1 AND work_item_id = $2 AND role = 'executor' LIMIT 1";

/**
 * A paired item (it has a push record) can be rebuilt AND published only while its newest record is one a new build re-stamps (RESTAMPABLE), has a push attempt left
 * and the repository is still paired with the same public one. From any other record the publish step skips the new run or refuses it: the public side keeps what it
 * has and the build is paid for and goes nowhere. An item with no push record is not paired.
 */
const BLOCKED_SQL = `SELECT NOT (p.state = ANY($3::text[])
      AND (SELECT count(*) FROM plane_push_attempts a WHERE a.account_id = p.account_id AND a.plane_push_id = p.id AND a.kind = 'push') < $4
      AND EXISTS (SELECT 1 FROM repo_pairing rp JOIN work_items w ON w.account_id = rp.account_id AND w.repo_id = rp.repo_id
                   WHERE rp.account_id = p.account_id AND w.id = p.work_item_id AND lower(rp.code_repo) = lower(p.code_repo))) AS blocked
    FROM plane_pushes p WHERE p.account_id = $1 AND p.work_item_id = $2 ORDER BY p.created_at DESC, p.id DESC LIMIT 1`;

/** The build state cannot name the item's own pull request and the commit it was built at, so nothing may be done to any pull request. */
export class BuildStateUnreadableError extends Error {
  /** True when the reason is that the change never reached review, so the platform has read no head for it. */
  readonly neverReviewed: boolean;
  override readonly name = "BuildStateUnreadableError";
  constructor(message: string, neverReviewed = false) {
    super(message);
    this.neverReviewed = neverReviewed;
  }
}

/**
 * The stage -> build stage map. `merged` is merged; `pr_opened`, `changes_requested` and `review_passed` are built; `in_progress` is building;
 * `triaged`, `discussing` and `spec_ready` have not started. `needs_human`, `closed_unmerged` and `closed` can be reached from either side of the
 * build, so they read the runs: a recorded pull request means built, an executor run without one means building, no run means not started.
 */
const FIXED: Record<string, BuildState["stage"]> = {
  triaged: "not_started",
  discussing: "not_started",
  spec_ready: "not_started",
  in_progress: "building",
  pr_opened: "built",
  changes_requested: "built",
  review_passed: "built",
  merged: "merged",
};

/** The real BuildStatePort (D#7 DP7-2c). It reads on every call: a reversal asks when it runs, not when it was requested. */
export function createBuildStatePort(pool: TenantPool): BuildStatePort {
  return {
    async stateOf(accountId, workItemId): Promise<BuildState> {
      if (!UUID.test(accountId)) throw new TypeError("accountId is not a UUID");
      if (!UUID.test(workItemId)) throw new TypeError("workItemId is not a UUID");
      return withTenant(pool, accountId, async (client) => {
        const item = await client.query<{ stage: string | null }>("SELECT stage FROM work_items WHERE account_id = $1 AND id = $2", [accountId, workItemId]);
        if (item.rows.length === 0) throw new Error("work item not found for this account");
        const stage = item.rows[0]!.stage ?? "triaged";
        const fixed = FIXED[stage];
        // Before the build there is no pull request to name, so none is looked for.
        if (fixed === "not_started") return { stage: "not_started", pr: null };
        const own = await readItemPull(client, workItemId);
        // A merged item has nothing a fresh build or a revert here could change on the public side.
        const push = (await client.query<{ blocked: boolean }>(BLOCKED_SQL, [accountId, workItemId, RESTAMPABLE, PUBLISH_ATTEMPT_LIMIT])).rows[0];
        const blocked = push !== undefined && (push.blocked || fixed === "merged") ? { publishBlocked: true } : {};
        const local = (await client.query<{ local: boolean }>(LOCAL_ONLY_SQL, [accountId, workItemId])).rows[0]?.local === true ? { localOnly: true } : {};
        let pr: BuildPr | null = null;
        if (own.branch !== null) {
          let number = own.prNumber;
          let head = number === null ? undefined : (await client.query<{ head_sha: string }>(HEAD_SQL, [accountId, workItemId, own.attemptRuns, number])).rows[0]?.head_sha;
          let unreviewed = false;
          if (head === undefined && (await client.query(PAIRED_SQL, [accountId, workItemId])).rows.length === 0) {
            const event = (await client.query<{ pr_number: number; head_sha: string }>(EVENT_HEAD_SQL, [accountId, workItemId, own.attemptRuns])).rows[0];
            if (event) ({ pr_number: number, head_sha: head } = event);
            else unreviewed = (await client.query(RUNNER_SQL, [accountId, own.attemptRuns])).rows.length === 0;
          }
          if (number !== null) {
            if (!head || !SHA.test(head)) throw new BuildStateUnreadableError("build state unreadable: the pull request has no recorded head", unreviewed && fixed !== "merged");
            pr = { number, headSha: head, branch: own.branch };
          }
        }
        if (fixed === "building") return { stage: "building", pr, ...blocked, ...local };
        if (fixed === "built" || fixed === "merged") {
          if (!pr) throw new BuildStateUnreadableError("build state unreadable: the item is built but no pull request is recorded");
          return { stage: fixed, pr, ...blocked, ...local };
        }
        // needs_human, closed_unmerged, closed
        if (pr) return { stage: "built", pr, ...blocked, ...local };
        const built = (await client.query(ANY_BUILD_SQL, [accountId, workItemId])).rows.length > 0;
        return built ? { stage: "building", pr: null, ...blocked } : { stage: "not_started", pr: null };
      });
    },
  };
}
