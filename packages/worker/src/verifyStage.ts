import { fileBugItem } from "@fx/core/src/verify/bugItem.js";
import type { Pool, PoolClient } from "pg";
import { withTenant } from "@fx/db/src/withTenant.js";
import { expireOrder, placeDeployOrder, readOrderOfRow, type DeployOrder } from "@fx/core/src/verify/orders.js";
import { genuineSyncCommit, qualifyDeployedCommit, type CommitFacts, type CommitRelation } from "@fx/core/src/verify/qualify.js";
import { VERIFY_INTAKE_LOOKBACK_HOURS } from "@fx/core/src/work-items/itemVerify.js";
import { appWaitOver, clearAppWait,finishVerifyRow, noteDailyWait, openVerifyRow, readVerifyRow, startDeploying, type VerifyReasonCode, type VerifyRow } from "@fx/core/src/verify/rows.js";
import { readVerifySettings } from "@fx/core/src/verify/settings.js";
import { readVerifyTurn, signInWaitExpired } from "@fx/core/src/verify/queue.js";
import { PRODUCT_MERGE_KINDS_SQL, siblingGateOpenSql } from "@fx/core/src/verify/siblings.js";
import { recordDriverEvent } from "@fx/core/src/work-items/driverEvents.js";
import { reportError } from "@fx/telemetry";
import { markVerifyTransaction } from "@fx/db/src/verifyMark.js";

/**
 * D#749 V3a: the post-merge verify stage's sweep, a THIRD pass in the claim verifier's 15-minute tick (no cron and no sweep name of its own; a merge in a repository that
 * has verification on sets the tick's existing hint). Verification is off by default, so the list below names only the repositories that turned it on and the pass costs a
 * quiet deployment nothing. The pipeline decides everything here (R-597-1): nothing a page or a model wrote is read, and the pass imports no merge call site.
 *
 *  1. `verify_stage_list_enabled` (migration 1005) names the enabled repositories (account and repository ids, nothing else). Everything after runs under that account's tenant.
 *  2. Per repository, serially (one deploy and check at a time):
 *     - Bug 174, the sibling gate: a child of a split parent (planned pull requests, two or more) is not taken while any sibling is unfinished; when every sibling is finished
 *       (merged, closed or closed unmerged) the LAST-merged child alone gets the row, with the parent's whole criteria list, and the earlier ones mirror it (core's verify/siblings.ts).
 *     - Intake: a merged item the product merged (a `merged_by_gate` or `merged_via_queue` fact names its pull request) that merged after verification was last switched on
 *       (`verify_settings.enabled_since`, stamped on the off -> on move alone, never by another save) and within the lookback, and has no row, gets its row (`openVerifyRow`: V1's rules,
 *       replay-safe). The merge commit is read from the host. A merge whose commit the host does not name after INTAKE_HOST_TRIES asks is passed over for this pass (counted in
 *       `no_merge_commit`) and tried again next tick, and the pass goes on to the merges behind it, so one such merge never holds the others up.
 *     - The row at the head of the repository's line moves one step (core's verify/queue.ts: the oldest row, except that a row parked for a sign-in only a runner can report gives up its
 *       turn, so one parked row never holds up the merges behind it, and a running check or a deploy in flight always goes before a new deploy: two deploys, or a deploy and a check,
 *       never overlap). A parked row returns to the line when a runner reports a good sign-in newer than its park, and ends after SIGN_IN_WAIT_HOURS. `pending`: it starts deploying and ONE deploy order for its merge commit is placed, in one transaction (a runner on the
 *       repository's machine claims it and runs the command only that machine holds). `deploying`: the order's outcome decides. A failed, lapsed or called-off order ends the row
 *       `unverified: deploy_failed`; an order that lapsed unclaimed is first let go by the cloud. A succeeded order starts the readiness poll of the app's /api/health, and the
 *       reported commit must qualify for the merge commit (equal, or a genuine sync commit that names the merge commit or a descendant). After READINESS_CAP_MINUTES without
 *       it, the row ends `unverified` with `deployment_unreachable` (the app never answered) or `commit_not_deployed` (it answered with another commit). A qualified row is handed to
 *       `ready` (verifyRun.ts starts the tester job; with none, the row stays `deploying` and is read again next tick). A `running` row is the tester's: the pass only asks `settle` whether its job has ended (verifyRun.ts, D#749 V3b).
 *  3. The pass is one at a time (a try-lock held for the pass), and bounded in time. A repository that fails never holds up the rest.
 */

export const VERIFY_LIST_PAGE = 100;
export const VERIFY_PASS_BUDGET_MS = 40_000;
/** The longest the app may take to report a qualifying commit after the deploy command succeeded. */
export const READINESS_CAP_MINUTES = 15;
/** Merges taken into rows per repository and pass. */
export const INTAKE_PER_PASS = 5;
/** Candidates looked at per repository and pass, oldest first: more than INTAKE_PER_PASS so a merge the host never names cannot hold the ones behind it. */
export const INTAKE_SCAN_MAX = 25;
/** Times the host is asked for one merge's commit in a pass before the merge is passed over until the next tick. */
export const INTAKE_HOST_TRIES = 2;
/** A merge older than this when verification is on is not verified late. */
export const INTAKE_LOOKBACK_HOURS = VERIFY_INTAKE_LOOKBACK_HOURS;
const SWEEP_LOCK = "fx:verify_stage_sweep";

export interface VerifyTarget {
  repoId: string;
  owner: string;
  name: string;
  /**
   * The paired public code repository (the repository's `repo_pairing.code_repo`), or absent/null for a single-plane repository. With one, the pull request, its merge
   * commit and the comparison of code-plane commits live there and the deployed sync commit lives in `owner`/`name` (the host adapter reads each from its plane).
   */
  codeRepo?: { owner: string; name: string } | null;
}
/** What the platform itself published for a paired item's public pull request: the branch and the head commits it may have been merged at. */
export interface PublishedPull {
  branch: string;
  headShas: readonly string[];
}
/** The host's answer for a merged pull request that is not the one published: another branch or head, or another repository. */
export const PULL_NOT_OURS = "pull_not_ours";
/** The `verify_unverified` code of a paired item's merge that could not be tied to its own public pull request: no check is made, and the card says so. */
export const MERGE_NOT_MATCHED = "merge_not_matched";

/** What the host (GitHub) says. Each call is one read; none writes. */
export interface VerifyHostPort {
  /**
   * The merge commit of a merged pull request, or null when the host does not name one yet. With `published` (a paired item) the pull request must also be the
   * published one, in the code repository on both sides: otherwise `PULL_NOT_OURS`, and its merge commit is never used.
   */
  mergeCommit(target: VerifyTarget, prNumber: number, published?: PublishedPull): Promise<string | null>;
  /** A commit's parents and message, or null when the host has no such commit. */
  commit(target: VerifyTarget, sha: string): Promise<CommitFacts | null>;
  /** How `head` relates to `base`, read from the host (`ahead`: head descends from base). */
  relation(target: VerifyTarget, base: string, head: string): Promise<CommitRelation>;
}
/** D#6 P5: read the deployed commit again: does the build on the app still hold the row's merge? */
export type Requalify = () => Promise<"qualified" | "commit_not_deployed" | "deployment_unreachable">;
export type ReadyOutcome = "started" | "held" | "ended";
export type HealthRead = { kind: "ok"; commit: string | null } | { kind: "unreachable" };

export interface VerifyStageDeps {
  /** The runner login's pool (it holds EXECUTE on the list and, as a member of app_user, works under a tenant). */
  pool: Pool;
  host: VerifyHostPort;
  /** One read of the app's /api/health at the base URL the settings name (the production reader pins the host and caps the body). */
  health: (baseUrl: string, who: { accountId: string }) => Promise<HealthRead>;
  /**
   * The next stage's entry: called once a deployed commit qualifies for a row (verifyRun.ts). Absent: the row stays `deploying`. It answers what it did:
   * `started` (the tester job is running and the row is `running`), `held` (the repository's daily cap, or no seat yet: read again next tick), `ended` (it ended the row `unverified`).
   */
  ready?: (input: { accountId: string; repoId: string; row: VerifyRow; deployedCommit: string }) => Promise<ReadyOutcome | void>;
  /** The daily limit that would keep this row's check from starting today, or null. Asked before a deploy is made for it. */
  dailyHold?: (input: { accountId: string; repoId: string; row: VerifyRow }) => Promise<"daily_cap" | "daily_count" | null>;
  /** D#6: asked of a row that waits to start, before its deploy is ordered; `ended` when it ended the row. */
  opened?: (input: { accountId: string; repoId: string; row: VerifyRow }) => Promise<"ended" | undefined>;
  /** Reads a `running` row's tester job and, when it ended, writes the row's outcome (verifyRun.ts). Absent: a running row is left alone. `settled`: the row is finished. */
  settle?: (input: { accountId: string; repoId: string; row: VerifyRow; requalify?: Requalify }) => Promise<"settled" | "waiting">;
  /** Tests only: replaces the cross-account list. */
  list?: () => Promise<Array<{ account_id: string; repo_id: string }>>;
  now?: () => number;
}

export interface VerifyStageCounts {
  /** Why the pass did nothing: another pass holds the lock (`busy`). */
  idle?: string;
  listed: number;
  opened: number;
  ordered: number;
  /** Rows waiting on a runner, on the app, or on the tester. */
  waiting: number;
  ready: number;
  /** Tester jobs started by this pass. */
  started: number;
  /** Rows held back by the repository's daily cap or a missing seat (tried again next tick). */
  held: number;
  /** Running rows whose tester job had ended and whose outcome this pass wrote. */
  settled: number;
  /** Rows ended `unverified` by this pass. */
  unverified: number;
  /** Readiness reads whose commit did not qualify (yet), by the step that said no (`QualifyStep`). */
  not_qualified?: Partial<Record<QualifyStep, number>>;
  /** Merges the host could not name a commit for (tried again next tick). */
  no_merge_commit: number;
  failed: number;
  /** Rows still unfinished after the pass: the tick keeps coming while this is above zero. */
  active: number;
}
/**
 * Which step of the readiness check decided, a closed set. Qualified: `same_commit`, `sync_identical`, `sync_descends`. Not (yet): the app did not answer (`unreachable`) or
 * named no commit (`no_commit_reported`); the host had no such commit or could not read it (`no_commit`); the commit is not a genuine sync commit (`not_sync_commit`); the
 * host's relation of the merge commit to the commit the sync names was not `ahead` (`relation_<status>`, `relation_unknown` when it could not be read); the host threw
 * (`host_error`); an id that is not a full commit id (`not_a_commit_id`).
 */
export type QualifyStep =
  | "same_commit"
  | "sync_identical"
  | "sync_descends"
  /** Between parts only: a later commit that holds the merge (`holdsMerge`). */
  | "later_commit"
  | "unreachable"
  | "no_commit_reported"
  | "no_commit"
  | "not_sync_commit"
  | `relation_${CommitRelation}`
  | "host_error"
  | "not_a_commit_id";
const QUALIFIED: ReadonlySet<QualifyStep> = new Set<QualifyStep>(["same_commit", "sync_identical", "sync_descends", "later_commit"]);
const emptyCounts = (): VerifyStageCounts => ({ listed: 0, opened: 0, ordered: 0, waiting: 0, ready: 0, started: 0, held: 0, settled: 0, unverified: 0, not_qualified: {}, no_merge_commit: 0, failed: 0, active: 0 });

interface RepoInfo {
  owner: string;
  name: string;
}

export function createVerifyStageSweep(deps: VerifyStageDeps): () => Promise<VerifyStageCounts> {
  const tenant = <T>(accountId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> => withTenant(deps.pool, accountId, fn);

  /** Ends a row `unverified`; true when this call did. */
  async function endRow(accountId: string, rowId: string, reason: VerifyReasonCode, counts: VerifyStageCounts): Promise<boolean> {
    const r = await tenant(accountId, async (client) => {
      const done = await finishVerifyRow(client, accountId, rowId, { status: "unverified", reason });
      // A check made in parts may end `failed` here, on what an earlier part found.
      if (done.moved && done.row.status === "failed") await fileBugItem(client, accountId, rowId, (done.row.result ?? []).filter((j) => j.result === "fail").map((j) => j.id));
      return done;
    });
    if (r.moved) counts.unverified += 1;
    return r.moved;
  }

  /**
   * The merged, product-merged items of the repository that have no row yet, oldest first, merged since verification was switched on (and within the lookback).
   *
   * A repository's two pull requests do not share a number, and the merge facts name the item's own one. For a paired item the code repository is therefore asked
   * under the number in the platform's publish record (`plane_pushes`), read on every pass, never derived from the item's number; and what it answers must be the
   * published pull request. The row keeps the item's own number, as the card and the other readers of a row do.
   */
  async function intake(accountId: string, repoId: string, target: VerifyTarget, counts: VerifyStageCounts): Promise<void> {
    const due = await tenant(accountId, async (client) =>
      (await client.query<{ work_item_id: string; pr_number: number; code_repo: string | null; branch: string | null; public_number: number | null; heads: string[] | null }>(
        `SELECT w.id AS work_item_id, e.pr_number, pub.code_repo, pub.branch, pub.pr_number AS public_number,
                -- The head the platform last pushed, and the heads its own merge gate or merge order sent to GitHub. The gate's fact carries the public head in its key; a
                -- merge_enqueued fact is no evidence, as the webhook writes one for a person's own queue entry too.
                array_remove(ARRAY[pub.head_sha]
                  || ARRAY(SELECT split_part(g.dedupe_key, ':', 2) FROM work_item_driver_events g
                            WHERE g.account_id = w.account_id AND g.work_item_id = w.id AND g.kind = 'merge_gate' AND g.code IN ('merge_enqueued', 'merged'))
                  || ARRAY(SELECT o.expected_public_head FROM plane_merge_orders o
                            WHERE o.account_id = w.account_id AND o.work_item_id = w.id AND o.state IN ('enqueued', 'merged')), NULL) AS heads
           FROM verify_settings s
           JOIN work_items w ON w.account_id = s.account_id AND w.repo_id = s.repo_id AND w.stage = 'merged'
           JOIN LATERAL (SELECT t.created_at FROM work_item_transitions t WHERE t.account_id = w.account_id AND t.work_item_id = w.id AND t.to_stage = 'merged' ORDER BY t.created_at DESC LIMIT 1) m ON true
           JOIN LATERAL (SELECT d.pr_number FROM work_item_driver_events d WHERE d.account_id = w.account_id AND d.work_item_id = w.id AND d.kind IN (${PRODUCT_MERGE_KINDS_SQL}) AND d.pr_number IS NOT NULL ORDER BY d.created_at DESC, d.seq DESC LIMIT 1) e ON true
           LEFT JOIN LATERAL (SELECT p.code_repo, p.branch, p.pr_number, p.head_sha FROM plane_pushes p
              WHERE p.account_id = w.account_id AND p.work_item_id = w.id AND p.repo_id = w.repo_id AND p.pr_number IS NOT NULL AND p.state NOT IN ('pr_closed', 'scope_refused')
              ORDER BY p.created_at DESC, p.id DESC LIMIT 1) pub ON true
          WHERE s.account_id = $1 AND s.repo_id = $2 AND s.enabled AND m.created_at >= GREATEST(s.enabled_since, now() - make_interval(hours => $3::int))
            AND NOT EXISTS (SELECT 1 FROM verify_rows r WHERE r.account_id = w.account_id AND r.work_item_id = w.id)
            AND ${siblingGateOpenSql("w")}
          -- A merge already found not to match goes to the back: it must not fill the scan for as long as it is looked back at.
          ORDER BY EXISTS (SELECT 1 FROM work_item_driver_events n WHERE n.account_id = w.account_id AND n.work_item_id = w.id AND n.kind = 'verify_unverified' AND n.code = $5), m.created_at, w.id LIMIT $4::int`,
        [accountId, repoId, INTAKE_LOOKBACK_HOURS, INTAKE_SCAN_MAX, MERGE_NOT_MATCHED],
      )).rows,
    );
    let taken = 0;
    for (const item of due) {
      if (taken >= INTAKE_PER_PASS) break;
      let sha: string | null = null;
      const codeRepo = target.codeRepo == null ? null : `${target.codeRepo.owner}/${target.codeRepo.name}`.toLowerCase();
      const record = item.code_repo === null || item.branch === null || item.public_number === null ? null : { codeRepo: item.code_repo.toLowerCase(), branch: item.branch, number: item.public_number };
      // Either side alone says the item had two repositories: both must say so, and about the same code repository.
      const paired = codeRepo !== null || record !== null;
      if (paired && (record === null || record.codeRepo !== codeRepo)) sha = PULL_NOT_OURS;
      for (let tries = 0; tries < INTAKE_HOST_TRIES && sha === null; tries++) {
        sha = record === null ? await deps.host.mergeCommit(target, item.pr_number) : await deps.host.mergeCommit(target, record.number, { branch: record.branch, headShas: item.heads ?? [] });
      }
      if (sha === PULL_NOT_OURS) {
        await tenant(accountId, (client) => recordDriverEvent(client, accountId, { workItemId: item.work_item_id, kind: "verify_unverified", code: MERGE_NOT_MATCHED, dedupeKey: `${MERGE_NOT_MATCHED}:${item.pr_number}` }));
      }
      if (sha === null ||!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) {
        counts.no_merge_commit += 1;
        continue;
      }
      const opened = await tenant(accountId, (client) => openVerifyRow(client, accountId, { workItemId: item.work_item_id, prNumber: item.pr_number, mergeSha: sha }));
      if (opened.opened) {
        counts.opened += 1;
        const row = deps.opened === undefined ? null : await tenant(accountId, (client) => readVerifyRow(client, accountId, opened.rowId));
        if (row?.status === "pending" && (await deps.opened!({ accountId, repoId, row })) === "ended") counts.unverified += 1;
      }
      taken += 1;
    }
  }

  /**
   * Does the commit the app reports qualify for the row's merge commit? The host's answers only: a message alone is never trusted. The answer is the step that decided
   * (`QualifyStep`), so a row that ends `commit_not_deployed` says which one said no.
   */
  async function qualifies(target: VerifyTarget, row: VerifyRow, deployed: string): Promise<QualifyStep> {
    if (deployed === row.merge_sha) return qualifyDeployedCommit({ deployed, mergeSha: row.merge_sha, twoPlane: false }).qualifies ? "same_commit" : "not_a_commit_id";
    const facts = await deps.host.commit(target, deployed);
    if (facts === null) return "no_commit";
    const sync = genuineSyncCommit(facts);
    if (sync === null) return "not_sync_commit";
    // The host's second parent equal to the merge commit IN FULL is the answer, and costs no second call. Only when the ids differ (a descendant, or a colliding 12-hex prefix)
    // is the host asked how they relate: never accepted on the prefix the message names.
    const input = { deployed, mergeSha: row.merge_sha, twoPlane: true, deployedMessage: facts.message, namedCommit: sync.named };
    if (sync.named === row.merge_sha) return qualifyDeployedCommit(input).qualifies ? "sync_identical" : "not_a_commit_id";
    const relation = await deps.host.relation(target, row.merge_sha, sync.named);
    return qualifyDeployedCommit({ ...input, namedRelation: relation }).qualifies ? "sync_descends" : `relation_${relation}`;
  }

  /** The same commit as the one checked, a sync that holds the merge, or a later commit of the merge's own repository: all of them hold the merge. */
  async function holdsMerge(target: VerifyTarget, row: VerifyRow, deployed: string): Promise<boolean> {
    return deployed === row.deployed_commit || QUALIFIED.has(await qualifies(target, row, deployed)) || (!target.codeRepo && (await deps.host.relation(target, row.merge_sha, deployed)) === "ahead");
  }

  async function requalified(accountId: string, target: VerifyTarget, baseUrl: string, row: VerifyRow): ReturnType<Requalify> {
    const health = await deps.health(baseUrl, { accountId });
    const deployed = health.kind === "ok" ? health.commit?.toLowerCase() : null;
    if (!deployed) return "deployment_unreachable";
    try {
      if (await holdsMerge(target, row, deployed)) return "qualified";
    } catch (err) {
      reportError(err, { stage: "verify_stage.requalify" });
    }
    return "commit_not_deployed";
  }

  /**
   * "Verify again" (attempt 2 and up) of a merge the app already runs needs no deploy. True only when the repository's newest deploy order succeeded, the verify settings
   * have not been saved since it finished, and the commit the app reports holds the row's merge. Anything that cannot be read, or does not compare, answers false: deploy.
   * A first check always deploys: the streak counts only a check the stage's own order deployed (`nextStreak`), and a second try is a person step already.
   */
  async function alreadyLive(accountId: string, repoId: string, target: VerifyTarget, baseUrl: string, row: VerifyRow): Promise<boolean> {
    if (row.attempt <= 1) return false;
    const last = await tenant(accountId, async (client) =>
      (await client.query<{ usable: boolean }>(
        `SELECT (o.state = 'succeeded' AND o.finished_at >= s.updated_at) AS usable
           FROM verify_deploy_orders o JOIN verify_settings s ON s.account_id = o.account_id AND s.repo_id = o.repo_id
          WHERE o.account_id = $1 AND o.repo_id = $2 ORDER BY o.created_at DESC, o.id DESC LIMIT 1`,
        [accountId, repoId],
      )).rows[0],
    );
    if (last?.usable !== true) return false;
    const health = await deps.health(baseUrl, { accountId });
    const deployed = health.kind === "ok" ? health.commit?.toLowerCase() : null;
    if (!deployed) return false;
    try {
      return await holdsMerge(target, row, deployed);
    } catch (err) {
      reportError(err, { stage: "verify_stage.already_live" });
      return false;
    }
  }

  /** `order` is null for a check that started without a deploy (`alreadyLive`). */
  async function readiness(accountId: string, repoId: string, target: VerifyTarget, baseUrl: string, row: VerifyRow, order: DeployOrder | null, counts: VerifyStageCounts): Promise<boolean> {
    // The wait is counted from the deploy; between parts, and with no deploy at all, from the first read that did not qualify (below), however long the row was held before it.
    const later = row.parts.length > 0 || order === null;
    let capped = !later && order !== null && order.finished_at !== null && order.db_now.getTime() - order.finished_at.getTime() > READINESS_CAP_MINUTES * 60_000;
    const health = await deps.health(baseUrl, { accountId });
    const deployed = health.kind === "ok" ? health.commit : null;
    let step: QualifyStep = health.kind === "unreachable" ? "unreachable" : "no_commit_reported";
    if (deployed !== null) {
      try {
        step = await qualifies(target, row, deployed.toLowerCase());
        // Between parts a later merge may have been deployed: what keeps a finished check's verdict lets the next part start.
        if (later && !QUALIFIED.has(step) && (await holdsMerge(target, row, deployed.toLowerCase()))) step = "later_commit";
      } catch (err) {
        // The host could not answer: the app may well be right, so this tick learns nothing and the poll goes on until the cap.
        reportError(err, { stage: "verify_stage.qualify" });
        step = "host_error";
      }
      if (QUALIFIED.has(step)) {
        counts.ready += 1;
        if (later) await tenant(accountId, (client) => clearAppWait(client, accountId, row.id));
        const outcome = await deps.ready?.({ accountId, repoId, row, deployedCommit: deployed.toLowerCase() });
        if (outcome === "started") counts.started += 1;
        if (outcome === "held") counts.held += 1;
        if (outcome === "ended") {
          counts.unverified += 1;
          return true;
        }
        return false;
      }
    }
    // The app no longer holds the merge (or cannot say), and nothing was deployed for this row: deploy after all. Never between parts, which must keep seeing one version.
    if (order === null && row.parts.length === 0) {
      const placed = await tenant(accountId, (client) => placeDeployOrder(client, accountId, { rowId: row.id, repoId, mergeSha: row.merge_sha }));
      if (placed.placed) counts.ordered += 1;
      return false;
    }
    const tally = (counts.not_qualified ??= {});
    tally[step] = (tally[step] ?? 0) + 1;
    if (later) capped = await tenant(accountId, (client) => appWaitOver(client, accountId, row.id, READINESS_CAP_MINUTES));
    if (!capped) {
      counts.waiting += 1;
      return false;
    }
    const ended = await endRow(accountId, row.id, health.kind === "unreachable" ? "deployment_unreachable" : "commit_not_deployed", counts);
    // The step that said no on the last read, as a closed label (no commit id, no host text): without it a row that ended `commit_not_deployed` looks the same whichever read failed.
    if (ended) reportError(null, { stage: `verify_stage.nq.${step}` });
    return ended;
  }

  /**
   * Rows parked for a sign-in give up their turn (core's verify/queue.ts), so the rows behind them go on. A parked row's wait is still the stage's to end: one that stood past
   * SIGN_IN_WAIT_HOURS ends `unverified: sign_in_expired` here (a parked `deploying` row never reaches the starter, which used to be the only place that ended it). Stays counted as active.
   */
  async function settleParked(accountId: string, repoId: string, counts: VerifyStageCounts): Promise<void> {
    const { parked } = await tenant(accountId, (client) => readVerifyTurn(client, accountId, repoId));
    for (const p of parked) {
      if (signInWaitExpired(p, (deps.now ?? Date.now)()) && (await endRow(accountId, p.id, "sign_in_expired", counts))) continue;
      counts.active += 1;
      counts.waiting += 1;
    }
  }

  async function advance(accountId: string, repoId: string, target: VerifyTarget, baseUrl: string, counts: VerifyStageCounts): Promise<boolean> {
    const row = await tenant(accountId, async (client) => {
      // The head of the repository's line (queue.ts): a running check, else a deploy in flight, else a deployed row, else the oldest pending one. A row parked for a sign-in is not in it.
      const head = (await readVerifyTurn(client, accountId, repoId)).line[0];
      return head === undefined ? null : readVerifyRow(client, accountId, head.id);
    });
    if (row === null) return false;
    counts.active += 1;
    if (row.status === "running") {
      if (deps.settle !== undefined && (await deps.settle({ accountId, repoId, row, requalify: () => requalified(accountId, target, baseUrl, row) })) === "settled") {
        counts.settled += 1;
        return true;
      }
      counts.waiting += 1;
      return false;
    }
    if (row.status === "pending" && deps.opened !== undefined && (await deps.opened({ accountId, repoId, row })) === "ended") {
      counts.unverified += 1;
      return true;
    }
    if (row.status === "pending") {
      // D#749 VERIFY-SIGNIN-EXPIRY: a check parked for a new sign-in (it was running) is out of the line (queue.ts) until a runner reports a good one newer than the park; once it is the head
      // again it deploys. After 24 hours the wait ends the row (settleParked).
      // The move and the order are one transaction: a row never deploys without its order, and a replay of the pass places no second one.
      // No deploy for a check that cannot start today: the row says so, and steps behind the others until tomorrow (queue.ts).
      const limit = await deps.dailyHold?.({ accountId, repoId, row });
      if (limit) {
        await tenant(accountId, (client) => noteDailyWait(client, accountId, row.id, limit));
        counts.held += 1;
        return false;
      }
      // A row that already has its order (a check between parts, or parked for a sign-in) keeps the path it began on.
      const ordered = (await tenant(accountId, (client) => readOrderOfRow(client, accountId, row.id))) !== null;
      // A further part of a check that never deployed does not deploy now: it must see the version the earlier parts saw.
      if (!ordered && row.attempt > 1 && (row.parts.length > 0 || (await alreadyLive(accountId, repoId, target, baseUrl, row)))) {
        await tenant(accountId, (client) => startDeploying(client, accountId, row.id, false));
        return false;
      }
      const placed = await tenant(accountId, async (client) => {
        const moved = await startDeploying(client, accountId, row.id, true);
        if (!moved.moved) return false;
        return (await placeDeployOrder(client, accountId, { rowId: row.id, repoId, mergeSha: row.merge_sha })).placed;
      });
      if (placed) counts.ordered += 1;
      return false;
    }
    const order = await tenant(accountId, async (client) => {
      const found = await readOrderOfRow(client, accountId, row.id);
      if (found !== null && (found.state === "pending" || found.state === "claimed") && found.deadline_at.getTime() <= found.db_now.getTime() && (await expireOrder(client, accountId, found.id))) return readOrderOfRow(client, accountId, row.id);
      return found;
    });
    // No order and `deploy_by_order` false: this check started on what was already live.
    if (order === null && !row.deploy_by_order) return readiness(accountId, repoId, target, baseUrl, row, null, counts);
    if (order === null || order.state === "failed" || order.state === "expired" || order.state === "cancelled") {
      return endRow(accountId, row.id, "deploy_failed", counts);
    }
    if (order.state !== "succeeded") {
      counts.waiting += 1;
      return false;
    }
    return readiness(accountId, repoId, target, baseUrl, row, order, counts);
  }

  async function repoPass(accountId: string, repoId: string, counts: VerifyStageCounts): Promise<void> {
    const state = await tenant(accountId, async (client) => {
      const settings = await readVerifySettings(client, repoId);
      const repo = await client.query<{ gh_owner: string | null; gh_name: string | null }>(`SELECT gh_owner, gh_name FROM repos WHERE id = $1 AND account_id = $2`, [repoId, accountId]);
      // No pairing row means a single-plane repository (the pairing is derived from the current row, never stamped).
      const pairing = await client.query<{ code_repo: string }>(`SELECT code_repo FROM repo_pairing WHERE repo_id = $1 AND account_id = $2`, [repoId, accountId]);
      return { settings, repo: repo.rows[0], codeRepo: pairing.rows[0]?.code_repo ?? null };
    });
    const info: RepoInfo | null = state.repo?.gh_owner && state.repo.gh_name ? { owner: state.repo.gh_owner, name: state.repo.gh_name } : null;
    // Switched off (or never given an address) since the list was read: nothing to do. The switch itself ends its unstarted rows, with their orders; the closing sweep (verifyCloser.ts) ends whatever else is left.
    if (!state.settings.enabled || state.settings.baseUrl === null || info === null) return;
    const [codeOwner, codeName] = state.codeRepo === null ? [] : state.codeRepo.split("/");
    const target: VerifyTarget = { repoId, ...info, ...(codeOwner && codeName ? { codeRepo: { owner: codeOwner, name: codeName } } : {}) };
    await intake(accountId, repoId, target, counts);
    await settleParked(accountId, repoId, counts);
    // A row that ended frees the repository for the next one in this same pass (each still takes one step per pass otherwise).
    for (let i = 0; i <= INTAKE_PER_PASS; i++) {
      if (!(await advance(accountId, repoId, target, state.settings.baseUrl, counts))) break;
      counts.active -= 1;
    }
  }

  return async function sweepVerifyStage(): Promise<VerifyStageCounts> {
    const counts = emptyCounts();
    const lock = await deps.pool.connect();
    try {
      await lock.query("BEGIN");
      await markVerifyTransaction(lock);
      const got = await lock.query<{ ok: boolean }>("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS ok", [SWEEP_LOCK]);
      if (got.rows[0]?.ok !== true) return { ...counts, idle: "busy" };
      const now = deps.now ?? Date.now;
      const startedAt = now();
      let after: string | null = null;
      for (;;) {
        const page: Array<{ account_id: string; repo_id: string }> = deps.list
          ? await deps.list()
          : (await deps.pool.query<{ account_id: string; repo_id: string }>("SELECT account_id, repo_id FROM verify_stage_list_enabled($1::integer, $2::uuid)", [VERIFY_LIST_PAGE, after])).rows;
        counts.listed += page.length;
        for (const r of page) {
          if (now() - startedAt > VERIFY_PASS_BUDGET_MS) return counts;
          try {
            await repoPass(r.account_id, r.repo_id, counts);
          } catch (err) {
            // One repository that cannot be advanced never holds up the rest; it is listed again next pass.
            reportError(err, { stage: "verify_stage.repo" });
            counts.failed += 1;
          }
        }
        if (deps.list || page.length < VERIFY_LIST_PAGE) return counts;
        after = page[page.length - 1]!.repo_id;
      }
    } finally {
      await lock.query("COMMIT").catch((err: unknown) => reportError(err, { stage: "verify_stage.unlock" }));
      lock.release();
    }
  };
}
