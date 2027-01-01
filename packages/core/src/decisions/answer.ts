import type { Pool } from 'pg';
import { AskAnswerDefinerError, answerAskIn, catalogueClassOf } from '@fx/db/src/decisionAsks.js';
import { getCurrentDialSetting } from '@fx/db/src/decisions.js';
import { DIAL_VERSION_CATALOGUE_DEFAULT, ReceiptWriteError, writeReceipt } from '@fx/db/src/receiptWriter.js';
import { emitDomainEvent } from '../domain-events/emit.js';
import { announceNewRunAction, type RunActionSignal } from '../runActions/index.js';
import { withTenant } from '../tenancy/withTenant.js';
import { markRunnerWork } from '../pendingWork.js';
import { answerMemberPlanAsk, isMemberPlanAsk } from './memberPlanAnswer.js';
import { answerStartAsk } from './startAnswer.js';
import { approveSubItemIn, SubItemApprovalError } from './approveSubItem.js';
import { FIX_ASK_START } from './fixRoundGate.js';
import type { ChildLaunchDeps } from './childLaunch.js';
import { startGateForAsk } from '@fx/db/src/startGate.js';
import { runAfterReceipt, type AfterReceiptHook } from './receiptHook.js';
import { fileAllowedReversal, type AllowedReversalPlanner } from './reversalRequest.js';
import { REVERSAL_ASK_ALLOW } from './reversalOverCap.js';
import { ENVELOPE_ASK_RAISE, raiseLimitFromLabel, type EnvelopeRaiser } from './envelopeRaise.js';
import { readSpendAskFacts, spendAskStillWaits } from './spendAskState.js';

/**
 * D#7 DP11b (DP-C9): the answer service. One transaction on the RECEIPT pool, under `withTenant` with the
 * person's user id set, so the receipt's actor is that person. It writes no run-action request (DP11c's).
 */
export type AskAnswerErrorCode =
  | 'session_required' | 'forbidden' | 'not_found' | 'already_answered' | 'invalid_choice' | 'ask_no_run' | 'ask_receipt_mismatch' | 'runner_gone' | 'run_moved_on' | 'raise_over_budget' | 'raise_unavailable' | 'raise_conflict' | 'raise_stale' | 'raise_weekly' | 'ask_moved_on';

/** `status` is the HTTP status a route answers with. Branch on `code`, never on the message. */
export class AskAnswerError extends Error {
  constructor(readonly status: 403 | 404 | 409 | 422, readonly code: AskAnswerErrorCode) {
    super(code);
    this.name = 'AskAnswerError';
  }
}

export interface AskAnswerCtx {
  /** The receipt pool. A token principal (`tokenId`) can never answer. */
  pool: Pool;
  principal: { accountId: string; userId: string; tokenId?: string };
  /** Kicks the resume request this answer makes (DP11c). Optional: the run-action sweep finds the request anyway. */
  signal?: RunActionSignal;
  /** D#483 S5-b2c-1: the planned PR launch's outside pieces; an answer that starts a planned PR runs the same function as the card's Approve. */
  child?: ChildLaunchDeps;
  /** D#7 DP6a-WIRING: told after the answer has committed, so the receipt block on the item's pull request is refreshed. Best-effort. */
  afterReceipt?: AfterReceiptHook;
  /** D#7 DP7-2e (R4): decides the compensation row an "Allow another reversal" answer inserts. The worker's composition root supplies it. */
  reversal?: AllowedReversalPlanner;
  /** Writes the new envelope version when a "spend past the limit" ask is answered "raise". The worker's composition root supplies it; without it that answer is refused. */
  envelopeRaise?: EnvelopeRaiser;
}
export interface AskAnswerInput {
  askId: string;
  /** One of the ask's option ids, or 'deny'. */
  choice: string;
}
export interface AskAnswerResult {
  askId: string;
  receiptId: string;
  answeredOption: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Each definer exception answers as the pre-check that comes first in answerAsk does. */
const DEFINER_ERRORS: Record<AskAnswerDefinerError['code'], ConstructorParameters<typeof AskAnswerError>> = {
  ask_no_tenant: [403, 'forbidden'],
  ask_session_required: [403, 'session_required'],
  ask_forbidden: [403, 'forbidden'],
  ask_not_found: [404, 'not_found'],
  ask_bad_choice: [422, 'invalid_choice'],
  ask_no_run: [409, 'ask_no_run'],
  ask_receipt_mismatch: [409, 'ask_receipt_mismatch'],
  ask_already_answered: [409, 'already_answered'],
};

interface AskRow {
  id: string;
  repo_id: string | null;
  work_item_id: string;
  run_id: string | null;
  decision_type: string;
  options: { id: string; label?: string }[];
  proposed: string;
  sub_item_key: string | null;
  state: string;
  rule_set_version: number;
}

export async function answerAsk(ctx: AskAnswerCtx, input: AskAnswerInput): Promise<AskAnswerResult> {
  const { accountId, userId, tokenId } = ctx.principal;
  const choice = input.choice;
  let resumeActionId: string | null = null;
  let startActionId: string | null = null;
  let receiptWorkItemId: string | null = null;
  let wakeRunners = false;
  let spendAsk = false;
  // 1. Principal checks.
  if (tokenId !== undefined) throw new AskAnswerError(403, 'session_required');
  try {
    const result = await withTenant(ctx.pool, accountId, userId, tokenId, async (client) => {
      const member = await client.query<{ role: string }>('SELECT role FROM account_members WHERE account_id = $1 AND user_id = $2', [accountId, userId]);
      if (member.rows[0] === undefined) throw new AskAnswerError(403, 'session_required');
      if (member.rows[0].role !== 'owner' && member.rows[0].role !== 'admin') throw new AskAnswerError(403, 'forbidden');
      // 2. Read the ask through RLS: a missing, foreign or malformed id is the same 404.
      const found = typeof input.askId === 'string' && UUID_RE.test(input.askId)
        ? await client.query<AskRow>(
          `SELECT id, repo_id, work_item_id, run_id, decision_type, options, proposed, state, rule_set_version, sub_item_key
             FROM decision_asks WHERE id = $1::uuid AND account_id = $2::uuid`, [input.askId, accountId])
        : { rows: [] as AskRow[] };
      const ask = found.rows[0];
      if (ask === undefined) throw new AskAnswerError(404, 'not_found');
      receiptWorkItemId = ask.work_item_id;
      spendAsk = ask.decision_type === 'spend_past_envelope';
      // 3-5. Only a pending ask; a choice of this ask's or 'deny'; a run to hang the receipt on (DP-C3 3b-2).
      if (ask.state !== 'open' && ask.state !== 'overdue') {
        // A spending question that was withdrawn was never answered, so it does not say "already answered".
        if (ask.decision_type === 'spend_past_envelope' && ask.state === 'withdrawn') throw new AskAnswerError(409, 'ask_moved_on');
        throw new AskAnswerError(409, 'already_answered');
      }
      if (typeof choice !== 'string' || (choice !== 'deny' && !ask.options.some((o) => o.id === choice))) throw new AskAnswerError(422, 'invalid_choice');
      // D#6: a spending question nothing waits on any more (an old tab, a second person) answers nothing, so it can start nothing again. The tick closes it.
      if (ask.decision_type === 'spend_past_envelope') {
        const facts = await readSpendAskFacts(client, accountId, ask.id);
        if (facts !== null && !(await spendAskStillWaits(client, accountId, facts))) throw new AskAnswerError(409, 'ask_moved_on');
      }
      // A member-plan ask (D#7 DW-R7): only the plan holder answers, and "approve" approves the run for them. No resume request: the claim takes an approved run.
      if (isMemberPlanAsk(ask.decision_type)) {
        wakeRunners = await answerMemberPlanAsk(client, { askId: ask.id, runId: ask.run_id, userId, choice }, (why) => (why === 'moot' ? new AskAnswerError(409, 'run_moved_on') : why === 'runner_gone' ? new AskAnswerError(409, 'runner_gone') : new AskAnswerError(403, 'forbidden')));
      }
      // A fix-round ask (D#483 S5-b2a part 2). Starting it IS the sub-item approval (the card's Approve runs the same function): the keyed receipt in the person's name,
      // the ask closed, and one advance request that re-enters the workflow waiting on it. A hold or a deny takes the generic path below, which files no resume.
      if (ask.decision_type === 'launch_sub_item') {
        if (ask.sub_item_key === null) throw new AskAnswerError(409, 'ask_no_run');
        if (choice === FIX_ASK_START) {
          try {
            const done = await approveSubItemIn(client, { accountId, userId }, { workItemId: ask.work_item_id, key: ask.sub_item_key, pressed: true }, ctx.child);
            startActionId = done.advanceActionId;
            return { askId: ask.id, receiptId: done.receiptId, answeredOption: choice };
          } catch (err) {
            if (err instanceof SubItemApprovalError) throw new AskAnswerError(409, 'ask_receipt_mismatch');
            throw err;
          }
        }
      }
      // A spending question can hang on the item alone (its first round of seats did not fit, so nothing had run): it is answered like any other.
      if (ask.run_id === null && ask.decision_type !== 'spend_past_envelope') {
        // A start ask (D#7 start gate) hangs on the work item, not a run. Any other ask without a run still has nothing to resume.
        const gate = await startGateForAsk(client, ask.id);
        if (gate === null) throw new AskAnswerError(409, 'ask_no_run');
        return answerStartAsk(client, { accountId, ask, gate, choice, onAction: (id) => { startActionId = id; } });
      }
      // 6. The dial version in force now; 0 (the catalogue default) when there is no row or no repo.
      const dial = ask.repo_id === null ? null : await getCurrentDialSetting(client, ask.repo_id, ask.decision_type);
      // 7. The receipt: rejectedAlternative is the recommendation the person turned down, or 'deny' when they took it.
      const cls = catalogueClassOf(ask.decision_type);
      if (cls === null) throw new ReceiptWriteError('receipt_unknown_decision_type');
      const receipt = await writeReceipt(client, {
        class: cls,
        runId: ask.run_id,
        workItemId: ask.work_item_id,
        decisionType: ask.decision_type,
        chosen: choice,
        rejectedAlternative: choice === ask.proposed ? 'deny' : ask.proposed,
        dialVersion: dial?.version ?? DIAL_VERSION_CATALOGUE_DEFAULT,
        quotedInputs: [{ trust: 'trusted', storedBody: choice }],
        // The rule set the ask was raised under (a one-time stamp; 0 is none and writes the plain receipt).
        ruleSetVersion: ask.rule_set_version,
      });
      if (receipt.store !== 'decision_receipts') throw new AskAnswerError(409, 'ask_receipt_mismatch');
      // 7b. Raising an item's spend limit is applied here, before the answer is recorded: the figure is the one the person was shown, the write respects the account's
      // own budget (over it, the whole answer rolls back and the ask stays open), and the new envelope version is stamped with this person as its author.
      if (ask.decision_type === 'spend_past_envelope' && choice === ENVELOPE_ASK_RAISE) {
        const limitUsd = raiseLimitFromLabel(ask.options.find((o) => o.id === choice)?.label ?? '');
        if (limitUsd === null || ctx.envelopeRaise === undefined) throw new AskAnswerError(409, 'raise_unavailable');
        const raised = await ctx.envelopeRaise(client, { accountId, workItemId: ask.work_item_id, askId: ask.id, limitUsd });
        if (raised === 'over_account_budget') throw new AskAnswerError(409, 'raise_over_budget');
        if (raised === 'conflict') throw new AskAnswerError(409, 'raise_conflict');
        if (raised === 'stale') throw new AskAnswerError(409, 'raise_stale');
        if (raised === 'no_envelope') throw new AskAnswerError(409, 'raise_unavailable');
        if (raised === 'weekly_limit') throw new AskAnswerError(409, 'raise_weekly');
      }
      // 8. The compare-and-set, linking the receipt in the same UPDATE.
      await answerAskIn(client, { askId: ask.id, choice, receiptId: receipt.id });
      // 8b. A reversal_over_cap answer is never a resume (R4). "Allow another reversal" inserts one compensation row keyed on the ask; keep_as_is and deny insert nothing.
      if (ask.decision_type === 'reversal_over_cap') {
        if (choice === REVERSAL_ASK_ALLOW && await fileAllowedReversal(client, ctx.reversal, { id: ask.id, accountId, workItemId: ask.work_item_id }) === null) {
          throw new AskAnswerError(409, 'ask_receipt_mismatch');
        }
      } else if (ask.decision_type !== 'launch_sub_item' && !isMemberPlanAsk(ask.decision_type)) {
        // The resume request (DP11c), in this same transaction: the person's own request, one per ask, so a replay gets the same action. A held fix round has no run to resume.
        const resume = await client.query<{ action_id: string; replayed: boolean }>('SELECT action_id, replayed FROM run_action_request($1, $2, $3, $4)',
          ['resume_decision', ask.id, `ask:${ask.id}`, `resume:${ask.id}`]);
        if (!resume.rows[0]!.replayed) resumeActionId = resume.rows[0]!.action_id;
      }
      // 9. The event goes to the outbox on this transaction, so it exists only if the answer commits. Ids only.
      await emitDomainEvent(client, {
        type: 'decision.ask_answered',
        accountId,
        subjectId: ask.id,
        payload: {
          askId: ask.id, workItemId: ask.work_item_id, runId: ask.run_id, receiptId: receipt.id,
          decisionType: ask.decision_type, answeredOption: choice,
        },
      });
      return { askId: ask.id, receiptId: receipt.id, answeredOption: choice };
    });
    await runAfterReceipt(ctx.afterReceipt, accountId, receiptWorkItemId);
    // The approved run is the runner's to claim now: the hint tells it so without waiting for its next poll (a lost hint costs only that wait).
    if (wakeRunners) void markRunnerWork(accountId);
    if (resumeActionId !== null && ctx.signal) await announceNewRunAction({ signal: ctx.signal }, { actionId: resumeActionId, accountId, kind: 'resume_decision' });
    if (startActionId !== null && ctx.signal) await announceNewRunAction({ signal: ctx.signal }, { actionId: startActionId, accountId, kind: 'advance_work_item' });
    return result;
  } catch (err) {
    if (err instanceof AskAnswerDefinerError) {
      // The tick closed the spending question between the check above and the write (nothing was written): say that, not "already answered".
      if (spendAsk && err.code === 'ask_already_answered') {
        const now = await withTenant(ctx.pool, accountId, userId, tokenId, async (client) => (await client.query<{ state: string }>('SELECT state FROM decision_asks WHERE id = $1::uuid AND account_id = $2::uuid', [input.askId, accountId])).rows[0]?.state);
        if (now === 'withdrawn') throw new AskAnswerError(409, 'ask_moved_on');
      }
      throw new AskAnswerError(...DEFINER_ERRORS[err.code]);
    }
    throw err;
  }
}
