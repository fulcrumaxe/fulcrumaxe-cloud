import type { Pool, PoolClient } from "pg";
import { evaluateRules, platformAskRequest, tightenAskDisposition, usdCeilCents, type PresetName } from "@fx/decisions";
import { resolveActionRules } from "@fx/db/src/actionRules.js";
import { DIAL_DEFAULT_MARKER, getCurrentDialSetting } from "@fx/db/src/decisions.js";
import { writeReceipt } from "@fx/db/src/receiptWriter.js";
import { attachStartGate, claimStartGate, writeStartReceipt } from "@fx/db/src/startGate.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { resolveStart, type StartCategory, type StartInput } from "@fx/core/src/autonomy/resolveStart.js";
import { cleanWorkItemTitle } from "@fx/core/src/work-items/title.js";
import { childGateOutcomeOfError, gateChildLaunch, type ChildGateOutcome, type ChildGateResult, type ChildLaunchCode, type ChildLaunchDeps } from "@fx/core/src/decisions/childLaunch.js";
import { approveSubItemIn, SubItemApprovalError } from "@fx/core/src/decisions/approveSubItem.js";
import { autostartRoom, weekStartUtc } from "@fx/spend";
import { reportError } from "@fx/telemetry";
import { createEnvelopeAsk } from "./envelopeAsk.js";
import { closePrivateIssue, issueCloseIsFinal, type IssueCloseOpen } from "./privateIssueClose.js";
import { closeSplitParent, readSplitState } from "@fx/core/src/work-items/splitComplete.js";
import { markWorkPending } from "@fx/core/src/pendingWork.js";
import { jobFailuresSpentSql } from "@fx/core/src/work-items/jobFailed.js";

/**
 * D#483 S5-b1a-2 (also D#7 R1b): the auto-start sweep. A verified proposal of a small, bug or doc item starts with no click, only while ALL of these hold:
 *
 *  - the repo's dial for that start type is `act` or `announce` (an `ask` row, an unknown disposition or NO row asks: the definer needs a dial version to name,
 *    and "no row" has no version; the catalogue default is ask);
 *  - `resolveStart` says go with the proposal's REAL facts (this sweep is unattended, so the hard rules apply: the repo's own loop, outside text, no check, an
 *    unknown category, the free preview, no write install). The proposal's category is the discovery hint; a feature, project, critical or unknown one asks;
 *  - the customer's approval rules, which here can only tighten: a matching `deny` or `ask` rule stops the start, an `approve` rule changes nothing, and a rule set
 *    that cannot be read asks (`tightenAskDisposition`);
 *  - the confirmed weekly auto-start limit has room for one more first run (`autostartRoom`), decided UNDER the envelope's lock in the SAME transaction as the start.
 *
 * Then, in that one transaction on the receipt login (no person, no token: the actor is `policy`): the work item, the class-2 receipt anchored on the verifier run,
 * `approve_proposal_by_dial` (0901: re-checks the hard rules, attaches the weekly envelope) and `run_action_request_by_dial` (files the start). Any refusal rolls
 * all of it back. A replay finds the proposal no longer `new` and writes nothing. Nothing here is a person's click: `personFiled` and the stage driver's
 * `person_click` origin are never set by this file.
 *
 * D#483 S5-b2c-1: after the proposals, in the same pass and the same time budget, a child pass looks at the planned PR children that wait to be launched
 * (`planned_pr_child_list_due`; an orphan is never listed). Each child is one transaction on the same login: the launch rule (the database's `planned_pr_child_blocker`,
 * which the definer `dial_launch_child` runs again), the repo's `launch_sub_item` dial, the parent's envelope, then the keyed policy receipt and the definer, or one
 * ask per (parent, key). A start it files is keyed `dial:<receipt>`, so the driver reads it as the dial's (`dialFiled`) and never a person's click. Until the build
 * supports a child (`CHILD_BUILD_SUPPORTED`, injected as `child.buildSupported`) the pass derives every reason and files nothing.
 *
 * D#483 S5-b2d-2a: then a follow-up pass makes a work item of each recorded follow-up whose parent a person approved and that is not closed
 * (`follow_up_child_list_due`, then `follow_up_child_create` in the tenant's own transaction on this same login). Only while the pipeline's
 * `FOLLOW_UP_CHILD_START_SUPPORTED` (injected as `followUp.childStartSupported`) is true: otherwise it does not even list. A child it makes is launched by the launch pass below (D#483 S5-b2d-2b).
 *
 * D#483 S5-b2d-2b: then a launch pass for the follow-up children (`follow_up_child_launch_list_due`), one transaction each through the same gate as a planned PR child
 * (`gateChildLaunch` with `followUp`): the follow-up launch rule (`follow_up_child_blocker`), the repo's `launch_sub_item` dial, the parent's envelope, then the keyed policy receipt
 * on the PARENT and `dial_launch_follow_up_child`, or one ask. Same flag as the producer, and the same pairing guard on the build.
 *
 * Every number and state that is unknown fails closed to "no start". The proposal stays `new`, and the Inbox says why (the off sentence, or the person's own
 * Approve). Writes happen only inside the gate transaction, so a pass that stops half way leaves nothing half done.
 */

export const AUTOSTART_LIST_PAGE = 50;
/** A pass stops starting proposals after this long, leaving the rest to the next tick. */
export const AUTOSTART_PASS_BUDGET_MS = 40_000;

/** What one pass remembers about its reads of GitHub for arrivals: which pushes it has asked about, and when its time is up. */
interface ArrivalPass { read: Set<string>; until: number }
const arrivalPass = (startedAt: number): ArrivalPass => ({ read: new Set<string>(), until: startedAt + AUTOSTART_PASS_BUDGET_MS });

const SMALL = ["small", "bug", "doc"] as const;
type SmallKind = (typeof SMALL)[number];
const PRESET_OF_DISPOSITION: Readonly<Record<string, PresetName>> = { ask: "cautious", announce: "balanced", act: "autonomous" };
/** The definer's refusals (SQLSTATE 55000, the code as the message) that mean "not this one", not a fault. `not_new` is a replay. */
const DEFINER_REFUSALS = new Set([
  "account_not_active", "dial_withdrawn", "owned_by_internal_loop", "external_needs_approval", "not_checked", "repo_not_connected", "receipt_wrong_anchor",
  "dial_not_open", "autostart_off", "autostart_confirmer_not_admin", "envelope_already_set", "work_started", "work_item_wrong_stage",
]);

export interface AutoStartCounts {
  listed: number;
  started: number;
  /** Left waiting for a person: the dial, a rule, a hard rule or the item's kind says ask. */
  asked: number;
  /** A customer rule said not to start it. */
  held_by_rule: number;
  /** The weekly limit has no room for another first run. */
  no_room: number;
  /** Not startable now (no dial row, a refusal at the data, nothing to price). */
  not_ready: number;
  /** Another pass or a person got there first. */
  replayed: number;
  failed: number;
  idle?: "not_configured";
  /** D#587 bug 169: proposals the pass did not reach because its time budget ran out (at least: later pages were not read). Absent when it finished. */
  cut_short?: number;
  /** D#483 S5-b2c-1: the child pass (absent when the proposal pass used the whole time budget). */
  children?: ChildPassCounts;
  /** D#587 bug 163: the pass for planned PR children of an account with no confirmed weekly limit, launched in the name of the person who approved the parent (absent when the time budget was used up). */
  released?: ReleasedPassCounts;
  /** D#483 S5-b2d-2a: the follow-up pass (absent while the flag is off or the time budget is used up). */
  follow_ups?: FollowUpPassCounts;
  /** D#483 S5-b2d-2b: the launch pass for follow-up children, counted like the child pass (absent while the flag is off or the time budget is used up). */
  follow_up_launches?: ChildPassCounts;
  /** Split items closed because they are done (absent when no item was worth looking at). */
  split_done?: SplitDonePassCounts;
  /** When some proposal waits only for room: the Monday 00:00 UTC the weekly limit renews. */
  renews_at?: string;
}
export type AutoStartOutcome = "started" | "asked" | "held_by_rule" | "no_room" | "not_ready" | "replayed";

/** The child pass's counts. `held` says why, by the section 2 code, for the children a rule held or an envelope had no room for. */
export interface ChildPassCounts {
  listed: number;
  started: number;
  asked: number;
  held_by_rule: number;
  no_room: number;
  not_ready: number;
  replayed: number;
  failed: number;
  held: Partial<Record<ChildLaunchCode, number>>;
  /** D#587 bug 169: children the pass had listed but did not get to because its time budget ran out (0 when it finished the list). */
  cut_short?: number;
}
/** The split-parent pass's counts. `not_done` is a listed item that is not done yet; `failed` includes one left open for another try at its issue; `issue_left` is one closed although GitHub will not close its issue. */
export interface SplitDonePassCounts { listed: number; closed: number; not_done: number; issue_left: number; failed: number; cut_short?: number }

export const AUTOSTART_CHILD_LIST_PAGE = 50;
/** The most children one pass reads from a lister (names only). More than this and the rest wait for a pass that starts elsewhere in the list. */
export const AUTOSTART_CHILD_LIST_CAP = 2000;

/** D#587 bug 163: the released-children pass's counts. `held` is a child that still has a blocker (a sibling not merged, the Spec changed, no envelope room, the approver is no longer an admin). */
export interface ReleasedPassCounts { listed: number; started: number; asked: number; held: number; not_ready: number; failed: number; cut_short?: number }

/** D#483 S5-b2d-2a: the follow-up pass's counts. `made` is children created now; `existing` is a follow-up whose child was already there (a replay). */
export interface FollowUpPassCounts { listed: number; made: number; existing: number; not_ready: number; failed: number; cut_short?: number }

export interface AutoStartDeps {
  /** The RECEIPT login's pool: the only login that can call the list and the two dial definers. */
  receiptPool: Pool;
  /** The price of an item's first run (pipeline's `firstRunReservationUsd`; this package cannot import @fx/pipeline). Must run inside the given tenant client. */
  firstRunUsd(client: PoolClient, input: { accountId: string; repoId: string }): Promise<number>;
  /** D#483 S5-b2c-1: the child pass's outside pieces (pipeline's `CHILD_BUILD_SUPPORTED` and the parent envelope's room for p(executor)). Absent, the child pass files nothing (`not_ready`). */
  child?: ChildLaunchDeps;
  /** D#483 S5-b2d-2a: pipeline's `FOLLOW_UP_CHILD_START_SUPPORTED`. False or absent: the follow-up pass lists and makes nothing. */
  followUp?: { childStartSupported: boolean };
  /** Opens the client that closes a done split item's own issue (apps/web binds it). Absent: the item closes and its issue is left as it is. */
  closeIssue?: IssueCloseOpen;
  now?(): Date;
  warn?(line: string): void;
  /** D#587 bug 169: where in a lister's list a pass starts (0 up to just under 1). Absent: random, so held children at the front of the list cannot keep the later ones out of every pass's time budget. */
  random?(): number;
  /** D#587 bug 164: raises the parent's "raise the limit or stop it" ask (default: the real one, on the receipt pool). */
  /**
   * Whether the private default branch of a paired repository now holds what a merged public change did (the pipeline's `mainCarries`). Absent, or anything it cannot read, is "not yet": a part that
   * waits for that change stays held.
   */
  mainCarries?(input: { repo: { id: string; owner: string; name: string }; publicRepoId: string; codeRepo: string; overlayGlobs: readonly string[]; tip: string; head: string; accountId: string; prNumber: number }): Promise<boolean>;
  /** D#587 bug 164: records the anchor run of a Spec version that has none (an amendment published before it recorded one). Absent, such a child is held and logged. */
  ensureAnchor?(input: { accountId: string; workItemId: string; specVersionId: string }): Promise<void>;
  raiseEnvelopeAsk?(input: { accountId: string; workItemId: string; runUsd: number; childId?: string; room?: ChildLaunchDeps["room"] }): Promise<string>;
}

export interface Facts {
  id: string; repo_id: string; state: string; title: string | null; gh_number: number | null; owner_process: string; provenance: string; verification: string;
  verified_run_id: string | null; category_hint: string | null; verifier_category: string | null; dial_withdrawn_at: Date | null; account_status: string | null; connected: boolean; owner: string | null; name: string | null;
}

const FACTS_SQL = `SELECT p.id, p.repo_id, p.state, p.title, p.gh_number, p.owner_process, p.provenance, p.verification, p.verified_run_id, p.category_hint, p.verifier_category, p.dial_withdrawn_at,
       a.status AS account_status, (r.installation_id IS NOT NULL) AS connected, r.gh_owner AS owner, r.gh_name AS name
  FROM proposals p
  LEFT JOIN accounts a ON a.id = p.account_id
  LEFT JOIN repos r ON r.account_id = p.account_id AND r.id = p.repo_id
 WHERE p.account_id = $1::uuid AND p.id = $2::uuid`;

const smallKind = (hint: string | null): SmallKind | null => (SMALL as readonly string[]).includes(hint ?? "") ? (hint as SmallKind) : null;

/**
 * D#483 S5-b1a-3: the proposal's category for the gate: the verifier's stored category, else the discovery hint. The verifier's category counts ONLY for an
 * internal proposal that names a verified run; for any other proposal it is not read at all (an external one asks whatever the model said, and `resolveStart`
 * refuses it a second time). The model's word is never trusted beyond the fixed kinds: whatever it is, only small, bug and doc can start (`smallKind`).
 */
export function gateCategory(p: Pick<Facts, "provenance" | "verified_run_id" | "verifier_category" | "category_hint">): string | null {
  const trusted = p.provenance === "internal" && p.verified_run_id !== null && p.verifier_category !== null;
  return trusted ? p.verifier_category : p.category_hint;
}

async function gateOne(deps: AutoStartDeps, client: PoolClient, accountId: string, proposalId: string): Promise<AutoStartOutcome> {
  const p = (await client.query<Facts>(FACTS_SQL, [accountId, proposalId])).rows[0];
  if (p === undefined || p.state !== "new") return "replayed";
  // A person withdrew an earlier dial approval of this proposal: only a person approves it again (the lister and the definer say the same).
  if (p.dial_withdrawn_at !== null) return "not_ready";
  const kind = smallKind(gateCategory(p));
  if (kind === null || p.verified_run_id === null) return resolveStart(startInput(p, "cautious")).outcome === "refused" ? "not_ready" : "asked";
  const decisionType = `start_work_${kind}` as const;
  // The dial: only a row a person wrote starts anything. No row, and the "use the default" marker row a Reset writes, start nothing (the settings page reads
  // both as Balanced without turning unattended starts on). An unknown disposition reads as Cautious.
  const dial = await getCurrentDialSetting(client, p.repo_id, decisionType);
  if (dial === null || dial.preset === DIAL_DEFAULT_MARKER) return "not_ready";
  const resolved = resolveStart(startInput(p, PRESET_OF_DISPOSITION[dial.disposition] ?? "cautious"));
  if (resolved.outcome === "refused") return "not_ready";
  if (resolved.outcome !== "act" && resolved.outcome !== "announce") return "asked";

  // The weekly limit, under the envelope's lock; the start below is in this same transaction.
  const firstRunUsd = await deps.firstRunUsd(client, { accountId, repoId: p.repo_id });
  const room = await autostartRoom(client, { accountId, firstRunUsd, ...(deps.now ? { now: deps.now() } : {}) });
  // The lock may have been waited for: another pass or a person may have decided this proposal meanwhile, so its state is read again, now.
  const fresh = (await client.query<{ state: string }>("SELECT state FROM proposals WHERE account_id = $1::uuid AND id = $2::uuid", [accountId, proposalId])).rows[0];
  if (fresh?.state !== "new") return "replayed";
  if (!room.fits) return room.reason === "exhausted" ? "no_room" : "not_ready";

  // The customer's rules may only make this stricter. A rule that matched decides; a set that could not be read (a reason with no rule) asks; no match changes nothing.
  const rules = await resolveActionRules(client, p.repo_id);
  const facts = { repo: p.owner && p.name ? `${p.owner}/${p.name}` : "", category: kind, remaining_usd: usdCeilCents(room.remainingUsd), first_run_usd: usdCeilCents(firstRunUsd) };
  const verdict = evaluateRules(rules.rules, platformAskRequest(decisionType), facts);
  const ruleOutcome = verdict.ruleId !== null || verdict.reason !== undefined ? verdict.outcome : "approve";
  const final = tightenAskDisposition(decisionType, resolved.outcome, ruleOutcome);
  if (final === "deny") return "held_by_rule";
  if (final !== "act" && final !== "announce") return "asked";

  // A work item already open for this issue is somebody's: the dial does not take it over.
  if (p.gh_number !== null) {
    const open = await client.query(`SELECT 1 FROM work_items WHERE account_id = $1::uuid AND repo_id = $2::uuid AND gh_number = $3 AND stage <> 'closed' LIMIT 1`, [accountId, p.repo_id, p.gh_number]);
    if (open.rows.length > 0) return "not_ready";
  }
  const title = cleanWorkItemTitle(p.title);
  if (title === null) return "not_ready";
  const item = await client.query<{ id: string }>(
    `INSERT INTO work_items (account_id, repo_id, kind, gh_number, provenance, title) VALUES ($1::uuid, $2::uuid, 'issue', $3, 'internal', $4) RETURNING id`,
    [accountId, p.repo_id, p.gh_number, title],
  );
  const workItemId = item.rows[0]!.id;
  const receipt = await writeReceipt(client, {
    class: "human_over_the_loop",
    runId: p.verified_run_id,
    workItemId,
    decisionType,
    chosen: "start",
    rejectedAlternative: "wait_for_approval",
    dialVersion: dial.version,
    quotedInputs: [{ trust: "trusted", storedBody: p.verification }],
    ...(rules.version > 0 ? { ruleSetVersion: rules.version } : {}),
  });
  if (receipt.store !== "decision_receipts") throw new Error("auto-start receipt was not durable");
  // The item's one start decision, for its card ("Started automatically under your ... setting") and for the stage driver: a `started` row decided by the
  // dial (`policy`). It exists before the driver's first look at the item, so a later person-filed advance finds it started and records no receipt of its own.
  const preset = PRESET_OF_DISPOSITION[dial.disposition] ?? "cautious";
  const gateRow = await claimStartGate(client, { workItemId, decisionType, preset, dialVersion: dial.version, outcome: "started" });
  if (!gateRow.claimed) throw new Error("auto-start gate row already existed for a new work item");
  await attachStartGate(client, { gateId: gateRow.id, receiptId: await writeStartReceipt(client, { workItemId, decisionType, chosen: "start", dialVersion: dial.version }) });
  await client.query("SELECT * FROM approve_proposal_by_dial($1::uuid, $2::uuid, $3::uuid)", [proposalId, workItemId, receipt.id]);
  await client.query("SELECT * FROM run_action_request_by_dial($1::uuid, $2::uuid)", [workItemId, receipt.id]);
  return "started";
}

function startInput(p: Facts, preset: PresetName): StartInput {
  const hint = gateCategory(p);
  return {
    preset,
    ownerProcess: p.owner_process as StartInput["ownerProcess"],
    // Discovery stores the loop-repo fact as the proposal's owner (decideOwnerProcess), which the line above already reads.
    engineLoopRepo: false,
    provenance: p.provenance as StartInput["provenance"],
    verification: p.verification as StartInput["verification"],
    category: hint as StartCategory | null,
    freePreview: p.account_status !== "active",
    hasWriteInstall: p.connected === true,
  };
}

export function createAutoStartSweep(deps: AutoStartDeps) {
  const warn = deps.warn ?? ((line: string) => console.warn(line));
  const now = deps.now ?? (() => new Date());
  const raiseLimitAsk = deps.raiseEnvelopeAsk ?? createEnvelopeAsk(deps.receiptPool);

  /** One proposal through the gate, in one transaction. The sweep calls it for what the lister names; tests call it for rows the lister would never name. */
  async function gateProposal(accountId: string, proposalId: string): Promise<AutoStartOutcome> {
    try {
      return await withTenant(deps.receiptPool, accountId, (client) => gateOne(deps, client, accountId, proposalId));
    } catch (err) {
      const e = err as { code?: string; message?: string } | null;
      // The definers' fixed refusals leave nothing behind (the whole transaction rolled back); a replay is `not_new` or a used work item or receipt.
      if (e?.code === "55000" && e.message === "not_new") return "replayed";
      if (e?.code === "23505") return "replayed";
      if (e?.code === "42501" || (e?.code === "55000" && DEFINER_REFUSALS.has(e.message ?? ""))) return "not_ready";
      throw err;
    }
  }

  /**
   * D#587 bugs 164 and 166: what a pass does with a decision that is not a start. Every one says so with a fixed reason word (never an id or a value); a child the parent's
   * spending limit has no room for raises the item's one "raise the limit or stop it" ask (once per limit version). Shared by the released pass and the dial pass.
   */
  async function reportHold(event: string, accountId: string, childId: string, decided: ChildGateResult): Promise<void> {
    if (decided.outcome !== "asked") warn(JSON.stringify({ event, outcome: decided.outcome, reason: decided.why ?? decided.code ?? null }));
    if (decided.outcome === "no_room" && decided.parentId !== undefined && decided.priceUsd !== undefined) {
      const asked = await raiseLimitAsk({ accountId, workItemId: decided.parentId, runUsd: decided.priceUsd, childId, ...(deps.child ? { room: deps.child.room } : {}) });
      warn(JSON.stringify({ event: "auto_start.released_limit_ask", result: asked }));
    }
  }

  /**
   * In a paired repository a merged part counts only once the private default branch holds its work (migration 1261). Before a part is gated, each merged part it needs that has no
   * arrival recorded is looked up once and stamped when it has arrived. Every pass asks again, so a lost webhook or kick costs only time. A read that fails is "not yet".
   */
  async function noteArrivals(accountId: string, childId: string, pass: ArrivalPass): Promise<void> {
    if (!deps.mainCarries) return;
    const { rows } = await withTenant(deps.receiptPool, accountId, (client) =>
      client.query<{ push_id: string; repo_id: string; owner: string; name: string; code_repo: string; overlay_globs: string[]; tip_sha: string; head_sha: string; pr_number: number; public_repo_id: string }>(
        `SELECT p.id AS push_id, r.id AS repo_id, r.gh_owner AS owner, r.gh_name AS name, p.code_repo, g.overlay_globs, p.tip_sha, p.head_sha, p.pr_number,
                (SELECT x.id FROM repos x WHERE x.account_id = c.account_id AND x.id <> c.repo_id AND lower(x.gh_owner || '/' || x.gh_name) = lower(p.code_repo) ORDER BY x.id LIMIT 1) AS public_repo_id
           FROM work_items c
           CROSS JOIN LATERAL (SELECT planned_pr_child_open_deps(c.id) AS deps) d
           JOIN work_items s ON s.account_id = c.account_id AND s.parent_id = c.parent_id AND s.planned_pr_key = ANY (d.deps) AND s.stage = 'merged'
           JOIN plane_pushes p ON p.account_id = s.account_id AND p.work_item_id = s.id AND p.private_arrived_at IS NULL AND p.pr_number IS NOT NULL AND p.head_sha IS NOT NULL AND p.tip_sha IS NOT NULL
                AND p.state NOT IN ('pr_closed', 'scope_refused')
           JOIN repo_pairing g ON g.account_id = p.account_id AND g.repo_id = p.repo_id AND lower(g.code_repo) = lower(p.code_repo)
           JOIN repos r ON r.account_id = c.account_id AND r.id = c.repo_id
          WHERE c.account_id = $1::uuid AND c.id = $2::uuid`, [accountId, childId]));
    for (const row of rows) {
      try {
        // Several parts may wait for one: it is read once in a pass. And a read takes the pass's time like any other work, so none is begun once it is used up.
        if (row.public_repo_id === null || pass.read.has(row.push_id) || now().getTime() > pass.until) continue;
        pass.read.add(row.push_id);
        const carried = await deps.mainCarries({ repo: { id: row.repo_id, owner: row.owner, name: row.name }, publicRepoId: row.public_repo_id, codeRepo: row.code_repo, overlayGlobs: row.overlay_globs, tip: row.tip_sha, head: row.head_sha, accountId, prNumber: row.pr_number });
        if (carried) await withTenant(deps.receiptPool, accountId, (client) => client.query("UPDATE plane_pushes SET private_arrived_at = now() WHERE account_id = $1 AND id = $2 AND private_arrived_at IS NULL", [accountId, row.push_id]));
      } catch (err) {
        // fx-swallow-ok: GitHub could not be asked, so the work is not shown to have arrived and the part stays held; the next pass asks again
        reportError(err, { stage: "auto_start.arrival" });
        warn(JSON.stringify({ event: "auto_start.arrival_unread" }));
      }
    }
  }

  /** One planned PR child through the dial, in one transaction. Tests call it for children the lister would not name. */
  async function gateChild(accountId: string, childId: string, followUp = false, pass: ArrivalPass = arrivalPass(now().getTime())): Promise<{ outcome: ChildGateOutcome; code?: ChildLaunchCode }> {
    if (!followUp) await noteArrivals(accountId, childId, pass);
    const attempt = async (): Promise<ChildGateResult> => {
      try {
        return await withTenant(deps.receiptPool, accountId, (client) => gateChildLaunch(client, { accountId, childId, deps: deps.child, followUp, withReasons: true }));
      } catch (err) { // fx-swallow-ok: a definer's fixed refusal is an outcome (rolled back, nothing left); anything else is rethrown by childGateOutcomeOfError
        // The definers' fixed refusals leave nothing behind (the whole transaction rolled back); anything else is a fault and is rethrown. A refusal that means
        // "not ready" is logged as a fixed line (its SQLSTATE and the definer's fixed code, never a value), so a missing grant shows up.
        const result = childGateOutcomeOfError(err);
        if (result.outcome === "not_ready") warn(JSON.stringify({ event: "auto_start.child_refused", sqlstate: (err as { code?: string } | null)?.code ?? null, reason: (err as { message?: string } | null)?.message?.slice(0, 64) ?? null }));
        return result;
      }
    };
    let res = await attempt();
    // An amended Spec recorded no anchor run of its own: record it, then decide again, once (as the released pass does).
    if (!followUp && res.why === "no_anchor_run" && res.parentId !== undefined && res.specVersionId !== undefined && deps.ensureAnchor) {
      await deps.ensureAnchor({ accountId, workItemId: res.parentId, specVersionId: res.specVersionId });
      res = await attempt();
    }
    // D#587 bug 171: the receipt of an earlier start answered "replayed" for a start that was refused before any run began. The gate now says so (and, when the refusal may have cleared,
    // that one fresh start is due): file it in the approver's name, as the released pass does. A refusal that still holds is logged by its code and holds, never loops.
    if (!followUp && res.retryRefused === true) {
      const started = await startInApproversName(accountId, childId, "auto_start.child_held");
      warn(JSON.stringify({ event: "auto_start.refused_start_retried", result: started, reason: res.why ?? null }));
      if (started === "started") return { outcome: "started" };
    }
    if (res.outcome !== "started" && res.outcome !== "replayed" && res.why !== undefined) await reportHold("auto_start.child_held", accountId, childId, res);
    return res.code === undefined ? { outcome: res.outcome } : { outcome: res.outcome, code: res.code };
  }

  /**
   * D#587 bug 169: reads a lister to the end (names only; bounded by the cap) and returns the rows starting at a random place, wrapping round. A pass has a time budget and
   * every held child costs part of it each pass, so a fixed order let the same earliest children use the whole budget and keep a later one out of every pass, with no line
   * in the log (the budget stop was silent). Starting elsewhere each pass gives every child a turn.
   */
  async function listChildren<T extends { child_id: string }>(sql: string): Promise<T[]> {
    const all: T[] = [];
    let after: [string | null, string | null] = [null, null];
    for (;;) {
      const { rows } = await deps.receiptPool.query<T & { created_at: Date }>(sql, [AUTOSTART_CHILD_LIST_PAGE, ...after]);
      all.push(...rows);
      if (rows.length < AUTOSTART_CHILD_LIST_PAGE || all.length >= AUTOSTART_CHILD_LIST_CAP) break;
      const last = rows[rows.length - 1]!;
      after = [last.created_at.toISOString(), last.child_id];
    }
    const offset = all.length === 0 ? 0 : Math.min(all.length - 1, Math.floor((deps.random ?? Math.random)() * all.length));
    return [...all.slice(offset), ...all.slice(0, offset)];
  }

  /** The line a pass that ran out of time leaves: how many it did not reach, and never an id. */
  const reportCutShort = (pass: string, left: number): void => warn(JSON.stringify({ event: "auto_start.pass_cut_short", pass, not_reached: left }));

  /** The child pass; with `followUp`, the launch pass for follow-up children (its own lister, the same gate). Its time budget is its own: the proposal pass before it cannot use it up. */
  async function sweepChildren(counts: AutoStartCounts, followUp = false): Promise<void> {
    if (followUp && deps.followUp?.childStartSupported !== true) return;
    const c: ChildPassCounts = { listed: 0, started: 0, asked: 0, held_by_rule: 0, no_room: 0, not_ready: 0, replayed: 0, failed: 0, held: {}, cut_short: 0 };
    counts[followUp ? "follow_up_launches" : "children"] = c;
    const list = followUp ? "follow_up_child_launch_list_due" : "planned_pr_child_list_due";
    const rows = await listChildren<{ account_id: string; child_id: string }>(`SELECT account_id, child_id, created_at FROM ${list}($1::integer, $2::timestamptz, $3::uuid)`);
    c.listed = rows.length;
    const passStart = now().getTime();
    const pass = arrivalPass(passStart);
    for (const [i, r] of rows.entries()) {
      if (now().getTime() - passStart > AUTOSTART_PASS_BUDGET_MS) {
        c.cut_short = rows.length - i;
        reportCutShort(followUp ? "follow_up_launches" : "children", c.cut_short);
        return;
      }
      try {
        const res = await gateChild(r.account_id, r.child_id, followUp, pass);
        c[res.outcome] += 1;
        if (res.code !== undefined) c.held[res.code] = (c.held[res.code] ?? 0) + 1;
      } catch (err) {
        // One child that cannot be gated never holds up the rest; it is listed again next pass.
        reportError(err, { stage: "auto_start.child" });
        warn(JSON.stringify({ event: "auto_start.child_failed" }));
        c.failed += 1;
      }
    }
  }

  /**
   * D#587 bug 163: a planned PR child of an account WITHOUT a confirmed weekly auto-start limit is never listed by the dial's pass (0920), and the dial's definer would refuse it.
   * Its parent was approved by a person ("Approve the Spec and build"), which was meant for every planned PR, but that click only started the ones free at that moment. So once
   * the rule (`planned_pr_child_blocker`, siblings included) lets it go, it is launched through a person's own approval of the planned PR (`viaParentApproval`) in the name of the
   * person who approved the parent: the same launch rules, receipt and request as a click, never the dial's. A refusal rolls back and leaves the child as it was.
   */
  async function sweepReleased(counts: AutoStartCounts): Promise<void> {
    const c: ReleasedPassCounts = { listed: 0, started: 0, asked: 0, held: 0, not_ready: 0, failed: 0, cut_short: 0 };
    counts.released = c;
    const rows = await listChildren<{ account_id: string; child_id: string }>("SELECT account_id, child_id, created_at FROM planned_pr_child_list_released($1::integer, $2::timestamptz, $3::uuid)");
    c.listed = rows.length;
    const passStart = now().getTime();
    const pass = arrivalPass(passStart);
    for (const [i, r] of rows.entries()) {
      if (now().getTime() - passStart > AUTOSTART_PASS_BUDGET_MS) {
        c.cut_short = rows.length - i;
        reportCutShort("released", c.cut_short);
        return;
      }
      try {
        c[await releaseChild(r.account_id, r.child_id, pass)] += 1;
      } catch (err) {
        reportError(err, { stage: "auto_start.released" });
        warn(JSON.stringify({ event: "auto_start.released_failed" }));
        c.failed += 1;
      }
    }
  }

  /**
   * One child. First the dial's own decision (`gateChildLaunch` with `decideOnly`: the launch rule, the parent's `owner_process` and the repo's `launch_sub_item` setting):
   * a setting that asks raises the Needs-you ask and starts nothing, a refusal does nothing, and only act or announce goes on. Then, in ONE transaction in the approver's
   * session, the person's own approval path starts it and the audit row says an automated pass did it on their behalf. Tests call it for children the lister would not name.
   */
  async function releaseChild(accountId: string, childId: string, pass: ArrivalPass = arrivalPass(now().getTime())): Promise<keyof Omit<ReleasedPassCounts, "listed" | "failed">> {
    if (deps.child?.buildSupported !== true) {
      warn(JSON.stringify({ event: "auto_start.released_held", outcome: "not_ready", reason: "build_unsupported" }));
      return "not_ready";
    }
    await noteArrivals(accountId, childId, pass);
    const decide = async (): Promise<ChildGateResult> => {
      try {
        return await withTenant(deps.receiptPool, accountId, (client) => gateChildLaunch(client, { accountId, childId, deps: deps.child, decideOnly: true }));
      } catch (err) { // fx-swallow-ok: a definer's fixed refusal is an outcome; anything else is rethrown by childGateOutcomeOfError
        return childGateOutcomeOfError(err);
      }
    };
    let decided = await decide();
    // An amended Spec recorded no anchor run of its own (before this fix): record it, then decide again, once.
    if (decided.why === "no_anchor_run" && decided.parentId !== undefined && decided.specVersionId !== undefined && deps.ensureAnchor) {
      await deps.ensureAnchor({ accountId, workItemId: decided.parentId, specVersionId: decided.specVersionId });
      decided = await decide();
    }
    if (decided.go !== true) {
      const result = decided.outcome === "asked" ? "asked" : decided.outcome === "not_ready" ? "not_ready" : "held";
      await reportHold("auto_start.released_held", accountId, childId, decided);
      return result;
    }
    return startInApproversName(accountId, childId, "auto_start.released_held");
  }

  /**
   * The person's own approval path, in the name of the person who approved the parent, in ONE transaction (the released pass, and the dial's one retry of a start refused before any
   * run began). A refusal rolls back and leaves the child as it was.
   */
  async function startInApproversName(accountId: string, childId: string, heldEvent: string): Promise<"started" | "not_ready" | "held"> {
    const who = await withTenant(deps.receiptPool, accountId, async (client) =>
      (await client.query<{ parent_id: string; key: string; user_id: string | null; spent: boolean }>(
        `SELECT w.parent_id, w.planned_pr_key AS key, ${jobFailuresSpentSql("w.account_id", "w.id")} AS spent,
                (SELECT a.approved_by FROM work_item_approvals a WHERE a.account_id = w.account_id AND a.work_item_id = w.parent_id ORDER BY a.created_at DESC, a.id DESC LIMIT 1) AS user_id
           FROM work_items w WHERE w.account_id = $1::uuid AND w.id = $2::uuid`, [accountId, childId])).rows[0]);
    if (who === undefined || who.user_id === null) {
      warn(JSON.stringify({ event: heldEvent, outcome: "not_ready", reason: who === undefined ? "child_not_found" : "no_approver" }));
      return "not_ready";
    }
    // A part whose job keeps failing is a person's: this pass would otherwise start it again for ever (jobFailed.ts).
    if (who.spent) {
      warn(JSON.stringify({ event: heldEvent, outcome: "held", reason: "job_keeps_failing" }));
      return "held";
    }
    const userId = who.user_id;
    try {
      const done = await withTenant(deps.receiptPool, accountId, userId, undefined, async (client) => {
        const r = await approveSubItemIn(client, { accountId, userId }, { workItemId: who.parent_id, key: who.key, viaParentApproval: true, automatic: true }, deps.child);
        // The request stands in the person's name; its key and this row say a pass filed it for them.
        if (r.childLaunchedId && r.advanceActionId) await client.query("SELECT child_launch_release_audit($1::uuid, $2::uuid)", [childId, r.advanceActionId]);
        return r;
      });
      if (!done.childLaunchedId) warn(JSON.stringify({ event: heldEvent, outcome: "not_ready", reason: "approval_started_nothing" }));
      return done.childLaunchedId ? "started" : "not_ready";
    } catch (err) {
      // A fixed refusal ("not this one, not now"; the transaction rolled back) is an outcome; anything else is a fault for the caller to report.
      if (err instanceof SubItemApprovalError) {
        warn(JSON.stringify({ event: "auto_start.released_refused", code: err.code }));
        return "held";
      }
      throw err;
    }
  }


  /** One follow-up becomes a work item, in the tenant's own transaction. A refusal of the definer ("not this one now") is an outcome; anything else is a fault. */
  async function makeFollowUpChild(accountId: string, followUpId: string): Promise<"made" | "existing" | "not_ready"> {
    try {
      const res = await withTenant(deps.receiptPool, accountId, (client) => client.query<{ o_created: boolean }>("SELECT o_created FROM follow_up_child_create($1::uuid)", [followUpId]));
      return res.rows[0]?.o_created === true ? "made" : "existing";
    } catch (err) {
      const e = err as { code?: string; message?: string } | null;
      // 55000 carries the code as the message (a parent closed, or not approved, since the list was read); 42501 and P0002 are a row or a right that is gone.
      if (e?.code === "55000" || e?.code === "42501" || e?.code === "P0002") {
        warn(JSON.stringify({ event: "auto_start.follow_up_refused", sqlstate: e.code, reason: e.message?.slice(0, 64) ?? null }));
        return "not_ready";
      }
      throw err;
    }
  }

  async function sweepFollowUps(counts: AutoStartCounts): Promise<void> {
    if (deps.followUp?.childStartSupported !== true) return;
    const c: FollowUpPassCounts = { listed: 0, made: 0, existing: 0, not_ready: 0, failed: 0, cut_short: 0 };
    counts.follow_ups = c;
    // The lister names the follow-up as `follow_up_id`; the shared reader keys on `child_id`.
    const rows = await listChildren<{ account_id: string; child_id: string }>("SELECT account_id, follow_up_id AS child_id, created_at FROM follow_up_child_list_due($1::integer, $2::timestamptz, $3::uuid)");
    c.listed = rows.length;
    const passStart = now().getTime();
    for (const [i, r] of rows.entries()) {
      if (now().getTime() - passStart > AUTOSTART_PASS_BUDGET_MS) {
        c.cut_short = rows.length - i;
        reportCutShort("follow_ups", c.cut_short);
        return;
      }
      try {
        c[await makeFollowUpChild(r.account_id, r.child_id)] += 1;
      } catch (err) {
        // One follow-up that cannot be made never holds up the rest; it is listed again next pass.
        reportError(err, { stage: "auto_start.follow_up" });
        warn(JSON.stringify({ event: "auto_start.follow_up_failed" }));
        c.failed += 1;
      }
    }
  }

  async function sweepAutoStart(): Promise<AutoStartCounts> {
    const counts: AutoStartCounts = { listed: 0, started: 0, asked: 0, held_by_rule: 0, no_room: 0, not_ready: 0, replayed: 0, failed: 0 };
    const startedAt = now().getTime();
    const full = new Set<string>();
    let after: [string | null, string | null] = [null, null];
    let cut = false;
    // Every page is read until a short one comes back or the pass budget runs out: a fixed number of pages would let one account's old rows that always
    // ask keep every later account out of reach. (No cursor is kept between passes: the cron is stateless, and the budget bounds the work.)
    // D#587 bug 169: running out of time here says so, and never skips the child passes below: each has its own budget.
    for (;;) {
      const { rows } = await deps.receiptPool.query<{ account_id: string; proposal_id: string; verified_at: Date }>("SELECT account_id, proposal_id, verified_at FROM proposal_gate_list_due($1::integer, $2::timestamptz, $3::uuid)", [AUTOSTART_LIST_PAGE, ...after]);
      for (const [i, r] of rows.entries()) {
        if (now().getTime() - startedAt > AUTOSTART_PASS_BUDGET_MS) {
          // At least the rest of this page: later pages were not read.
          counts.cut_short = rows.length - i;
          reportCutShort("proposals", counts.cut_short);
          cut = true;
          break;
        }
        counts.listed += 1;
        // An account whose limit has no room has none for the rest of this pass either.
        if (full.has(r.account_id)) { counts.no_room += 1; continue; }
        try {
          const outcome = await gateProposal(r.account_id, r.proposal_id);
          counts[outcome] += 1;
          if (outcome === "no_room") full.add(r.account_id);
        } catch (err) {
          // One proposal that cannot be gated never holds up the rest; it is listed again next pass.
          reportError(err, { stage: "auto_start.item" });
          warn(JSON.stringify({ event: "auto_start.item_failed" }));
          counts.failed += 1;
        }
      }
      if (cut || rows.length < AUTOSTART_LIST_PAGE) break;
      const last = rows[rows.length - 1]!;
      after = [last.verified_at.toISOString(), last.proposal_id];
    }
    await sweepChildren(counts);
    await sweepReleased(counts);
    await sweepFollowUps(counts);
    await sweepChildren(counts, true);
    await sweepSplitDone(counts);
    return finish(counts);
  }

  /**
   * Closes the split items that are done (splitComplete.ts says what that is). The item's issue is closed first: while GitHub is in trouble the item stays open, so a later
   * pass tries again. When GitHub will never close it (gone, moved, refused, app removed) the item closes and History says the issue was left.
   */
  async function sweepSplitDone(counts: AutoStartCounts): Promise<void> {
    const rows = await listChildren<{ account_id: string; child_id: string }>("SELECT account_id, parent_id AS child_id, created_at FROM split_parent_done_list_due($1::integer, $2::timestamptz, $3::uuid)");
    if (rows.length === 0) return;
    const c: SplitDonePassCounts = { listed: rows.length, closed: 0, not_done: 0, issue_left: 0, failed: 0, cut_short: 0 };
    counts.split_done = c;
    const passStart = now().getTime();
    for (const [i, r] of rows.entries()) {
      if (now().getTime() - passStart > AUTOSTART_PASS_BUDGET_MS) {
        c.cut_short = rows.length - i;
        reportCutShort("split_done", c.cut_short);
        return;
      }
      try {
        const first = await withTenant(deps.receiptPool, r.account_id, (client) => readSplitState(client, r.account_id, r.child_id, now().getTime(), true));
        if (first.state !== "done") {
          c.not_done += 1;
          continue;
        }
        let left = false;
        if (first.issue !== null && deps.closeIssue) {
          try {
            left = (await closePrivateIssue(deps.closeIssue, first.issue)) === "private_issue_not_found";
          } catch (err) {
            // fx-swallow-ok: counted and reported. A refusal that will not pass closes the item and History says the issue was left; anything else leaves it open for a later pass.
            reportError(err, { stage: "auto_start.split_issue" });
            warn(JSON.stringify({ event: "auto_start.split_issue_unclosed" }));
            if (!issueCloseIsFinal(err)) {
              c.failed += 1;
              continue;
            }
            left = true;
          }
        }
        // Read again in the closing transaction: a part or a follow-up may have appeared while GitHub was asked.
        const closed = await withTenant(deps.receiptPool, r.account_id, async (client) => {
          const again = await readSplitState(client, r.account_id, r.child_id, now().getTime(), true);
          return again.state === "done" && (await closeSplitParent(client, r.child_id, again.specVersionId, left));
        });
        c[closed ? "closed" : "not_done"] += 1;
        if (closed && left) c.issue_left += 1;
      } catch (err) {
        reportError(err, { stage: "auto_start.split_done" });
        warn(JSON.stringify({ event: "auto_start.split_done_failed" }));
        c.failed += 1;
      }
    }
  }

  function finish(counts: AutoStartCounts): AutoStartCounts {
    // D#587 bug 169: one line per pass with how many each part listed and what became of them (counts only, never an id), so a pass that started nothing says why or says it saw nothing.
    const part = (c: ChildPassCounts | undefined) => (c === undefined ? null : { listed: c.listed, started: c.started, asked: c.asked, held_by_rule: c.held_by_rule, no_room: c.no_room, not_ready: c.not_ready, replayed: c.replayed, failed: c.failed, cut_short: c.cut_short ?? 0 });
    warn(JSON.stringify({
      event: "auto_start.pass",
      proposals: { cut_short: counts.cut_short ?? 0, listed: counts.listed, started: counts.started, asked: counts.asked, held_by_rule: counts.held_by_rule, no_room: counts.no_room, not_ready: counts.not_ready, replayed: counts.replayed, failed: counts.failed },
      children: part(counts.children), released: counts.released ?? null, follow_ups: counts.follow_ups ?? null, follow_up_launches: part(counts.follow_up_launches), ...(counts.split_done ? { split_done: counts.split_done } : {}),
    }));
    // A start the dial filed is an advance request row written by a definer, which sends no kick: without the marker the gated run-action cron would leave it
    // for its half-hour backstop.
    if (counts.started > 0 || (counts.children?.started ?? 0) > 0 || (counts.released?.started ?? 0) > 0 || (counts.follow_up_launches?.started ?? 0) > 0) void markWorkPending("run-action-sweep");
    if (counts.no_room > 0) counts.renews_at = new Date(weekStartUtc(now()).getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
    return counts;
  }

  return { sweepAutoStart, gateProposal, gateChild, makeFollowUpChild, releaseChild };
}
