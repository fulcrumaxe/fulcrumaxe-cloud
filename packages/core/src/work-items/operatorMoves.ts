/**
 * The writes behind the stuck-item actions that do not need an agent to answer: Close, and the change each of Back to
 * discussion and Treat as a feature makes before the stage driver is asked to run. (Build again writes nothing here: it is
 * the stage driver's own `rebuild`.)
 *
 * Why these live in @fx/core and not in the API route: the API package never writes a stage (a test pins that no file under
 * packages/api/src mentions `recordStage`), so every stage move goes through here, through `recordStage`, with source
 * `control_plane`. Every function does ONE thing in ONE tenant transaction: reads the item with its row locked, asks the
 * one table (operatorActions.ts) whether the caller may, makes the move or the change, and writes its audit row. A refusal
 * throws `OperatorRefusedError` before anything is written.
 *
 * Only legal edges of the stage graph are used (needs_human -> discussing for Back to discussion; closed from the five stages
 * the table allows): `recordStage` checks each against stages.ts, and no edge was added for these actions.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { NotFoundError } from '../tenancy/errors.js';
import { withTenant } from '../tenancy/withTenant.js';
import { deployVerifySettings } from '@fx/plan-data';
import { dailyCheckCountSentence, testerStartsToday } from '../plan/proposalVerifyLimits.js';
import { wakeVerifyStage } from '../verify/wake.js';
import { readRetryCommit } from '../repos/planePushRecord.js';
import { openVerifyAgainRow } from '../verify/rows.js';
import { recordStage } from './recordStage.js';
import { betweenMergeCalls, MERGE_CALL_OUT, readMergedNow, readMergeOrderOut, readRunnerQueued, recordObjectedVersion } from './personObjection.js';
import { IllegalStageTransitionError } from './stages.js';
import { BACK_TO_DISCUSSION_REF_PREFIX, CLOSE_REASON_MAX, REQUEST_CHANGES_NOTE_MAX, REQUEST_CHANGES_REF_PREFIX, operatorVerdict, readOperatorFacts, type OperatorAction, type OperatorVerdict } from './operatorActions.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The table said no. Nothing was written. */
export class OperatorRefusedError extends Error {
  constructor(public readonly verdict: Extract<OperatorVerdict, { ok: false }>) {
    super(verdict.message);
    this.name = 'OperatorRefusedError';
  }
}

/** The stage moved between the read and the write (the row is locked, so only a webhook could). */
/** Request changes came after the change had been merged: nothing is written. */
export class AlreadyMergedError extends Error {
  constructor() {
    super('already merged');
    this.name = 'AlreadyMergedError';
  }
}

/** Request changes came while a runner holds an order to merge: it cannot be taken into account yet, so nothing is written. */
export class MergeUnderWayError extends Error {
  constructor() {
    super('merge under way');
    this.name = 'MergeUnderWayError';
  }
}

/** Request changes came while a runner's own entry in GitHub's merge queue holds the version: the app takes nothing out for such a repository. */
export class QueuedByRunnerError extends Error {
  constructor() {
    super('queued by the runner');
    this.name = 'QueuedByRunnerError';
  }
}

export class OperatorMovedOnError extends Error {
  constructor() {
    super('work item moved on');
    this.name = 'OperatorMovedOnError';
  }
}

export interface OperatorMoveCtx {
  pool: Pool;
  /** `role` is the caller's role in the account (the route has already required owner or admin; the table asks again). */
  principal: { accountId: string; userId: string; tokenId?: string; role: string };
  /** The request's `Idempotency-Key`, if any: part of the transition's source, so a keyed repeat is the same transition. */
  idempotencyKey?: string | null;
}

/** The audit rows go through the 0713 definer, which stamps the actor and refuses anyone but an owner or admin. */
async function audit(client: PoolClient, action: 'work_item.kind_changed' | 'work_item.closed' | 'work_item.sent_back', payload: Record<string, unknown>): Promise<void> {
  await client.query('SELECT audit_write_work_item_action($1::text, $2::jsonb)', [action, JSON.stringify(payload)]);
}

const refOf = (key: string | null | undefined): string => (key ? createHash('sha256').update(key).digest('hex').slice(0, 32) : randomUUID());

async function move(client: PoolClient, workItemId: string, toStage: 'discussing' | 'triaged', sourceRef: string): Promise<void> {
  try {
    await recordStage(client, { workItemId, toStage, at: new Date(), source: 'control_plane', sourceRef, actor: 'person' });
  } catch (err) {
    if (err instanceof IllegalStageTransitionError) throw new OperatorMovedOnError();
    throw err;
  }
}

/** The note of a Request changes was empty or too long. Nothing was written. */
export class RequestChangesNoteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RequestChangesNoteError';
  }
}

/** A Close reason was too long, or held a character that cannot be stored. Nothing was written. */
export class CloseReasonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CloseReasonError';
  }
}

/**
 * The person's own words, trimmed; empty or whitespace-only is no reason (null). Checked before anything is written: more than
 * `CLOSE_REASON_MAX` code points, or a character that cannot be stored, throws and nothing at all is written -- no transition,
 * no closing row, no audit row.
 */
function closeReasonOf(reason: string | null | undefined): string | null {
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (text === '') return null;
  if (Array.from(text).length > CLOSE_REASON_MAX) throw new CloseReasonError(`a reason is at most ${CLOSE_REASON_MAX} characters`);
  if (text.includes('\u0000')) throw new CloseReasonError('the reason holds a character that cannot be stored');
  return text;
}

/** Reads the item locked and refuses, or hands back its facts. Not found (an unknown id, another account's) is `NotFoundError`. */
async function allowed(client: PoolClient, ctx: OperatorMoveCtx, workItemId: string, action: OperatorAction) {
  const facts = await readOperatorFacts(client, workItemId, ctx.principal.role, true);
  if (!facts) throw new NotFoundError('not found');
  const verdict = operatorVerdict(action, facts);
  if (!verdict.ok) throw new OperatorRefusedError(verdict);
  return facts;
}

/**
 * Re-spec (D#6 R4d-5b, C34 section 2.3), the read-only half: asks the one table whether the caller may re-spec the item now, and throws the table's refusal
 * if not. It writes nothing: the project manager's file-list run and the publish of the next Spec version belong to the stage driver, and that publish
 * is the only write (and the only stage move) of a Re-spec, so the item is never left at Discussing with no panel running.
 */
export async function checkRespec(ctx: OperatorMoveCtx, workItemId: string): Promise<void> {
  if (!UUID_RE.test(workItemId)) throw new NotFoundError('not found');
  const { accountId, userId } = ctx.principal;
  await withTenant(ctx.pool, accountId, userId, async (client) => {
    await allowed(client, ctx, workItemId, 'respec');
  });
}

/**
 * Close: the item moves to `closed`, with an optional reason -- the person's own words -- kept with that closing together with who
 * closed it, and the audit row names who closed it and from which stage. `recordStage` is called directly, not through `move()`
 * (as `requestChanges` already does), so the closing row can be keyed on the transition it recorded. When the move is a keyed
 * repeat (`recordStage` answers `{ recorded: false }`), nothing new is inserted and the existing closing and its reason stand.
 */
export async function closeWorkItem(ctx: OperatorMoveCtx, workItemId: string, reason?: string | null): Promise<{ workItemId: string; stage: 'closed' }> {
  if (!UUID_RE.test(workItemId)) throw new NotFoundError('not found');
  const text = closeReasonOf(reason);
  const { accountId, userId } = ctx.principal;
  await withTenant(ctx.pool, accountId, userId, async (client) => {
    const facts = await allowed(client, ctx, workItemId, 'close');
    let move_;
    try {
      move_ = await recordStage(client, { workItemId, toStage: 'closed', at: new Date(), source: 'control_plane', sourceRef: `close:${refOf(ctx.idempotencyKey)}`, actor: 'person' });
    } catch (err) {
      if (err instanceof IllegalStageTransitionError) throw new OperatorMovedOnError();
      throw err;
    }
    if (move_.recorded) {
      await client.query('INSERT INTO work_item_closings (transition_id, account_id, work_item_id, reason, closed_by) VALUES ($1, $2, $3, $4, $5)', [move_.transitionId, accountId, workItemId, text, userId]);
    }
    await audit(client, 'work_item.closed', { work_item_id: workItemId, from_stage: facts.stage });
  });
  return { workItemId, stage: 'closed' };
}

/**
 * Back to discussion: `needs_human -> discussing`. The transition's source starts with BACK_TO_DISCUSSION_REF_PREFIX, which is
 * how the panel and the Spec step know a new panel (and a new Spec version that supersedes the old one) is wanted.
 */
export async function sendBackToDiscussion(ctx: OperatorMoveCtx, workItemId: string): Promise<void> {
  if (!UUID_RE.test(workItemId)) throw new NotFoundError('not found');
  const { accountId, userId } = ctx.principal;
  await withTenant(ctx.pool, accountId, userId, async (client) => {
    await allowed(client, ctx, workItemId, 'back_to_discussion');
    await move(client, workItemId, 'discussing', `${BACK_TO_DISCUSSION_REF_PREFIX}${refOf(ctx.idempotencyKey)}`);
    await audit(client, 'work_item.sent_back', { work_item_id: workItemId, from_stage: 'needs_human', to_stage: 'discussing' });
  });
}

/** Treat as a feature: the card and its discussion both become `feature`, and the audit row records old kind -> new kind (and, stamped by the definer, who). */
export async function treatAsFeature(ctx: OperatorMoveCtx, workItemId: string): Promise<void> {
  if (!UUID_RE.test(workItemId)) throw new NotFoundError('not found');
  const { accountId, userId } = ctx.principal;
  await withTenant(ctx.pool, accountId, userId, async (client) => {
    const facts = await allowed(client, ctx, workItemId, 'treat_as_feature');
    await client.query("UPDATE discussions SET kind = 'feature' WHERE id = $1::uuid AND kind = 'project'", [facts.discussion_id]);
    await client.query("UPDATE work_items SET kind = 'feature', updated_at = now() WHERE id = $1::uuid", [workItemId]);
    await audit(client, 'work_item.kind_changed', { work_item_id: workItemId, discussion_id: facts.discussion_id, from_kind: 'project', to_kind: 'feature' });
  });
}

/**
 * Reopen: `closed -> triaged`, a legal edge of the stage graph. The item can then be approved again as any triaged item.
 *
 * TODO: the audit row is written as `work_item.sent_back` with `action: 'reopen'` in its payload because the 0713 definer's
 * allowlist has no reopen event and a migration cannot be added on the live branch without breaking migration order. When this
 * becomes permanent, add a `work_item.reopened` event type in a migration numbered correctly at merge time and write it here.
 */
export async function reopenWorkItem(ctx: OperatorMoveCtx, workItemId: string): Promise<{ workItemId: string; stage: 'triaged' }> {
  if (!UUID_RE.test(workItemId)) throw new NotFoundError('not found');
  const { accountId, userId } = ctx.principal;
  await withTenant(ctx.pool, accountId, userId, async (client) => {
    await allowed(client, ctx, workItemId, 'reopen');
    await move(client, workItemId, 'triaged', `reopen:${refOf(ctx.idempotencyKey)}`);
    await audit(client, 'work_item.sent_back', { work_item_id: workItemId, from_stage: 'closed', to_stage: 'triaged', action: 'reopen' });
  });
  return { workItemId, stage: 'triaged' };
}

/**
 * D#598 P1f-6b: Try the push again (`retry_push`) and Open the pull request again (`open_pr`). The table is asked with the item's row locked, and the audit row names
 * who pressed which. Nothing else is written here: the push itself is the worker's (`retryPublish`, `openPublicPullRequest`), and it starts only after this returns.
 *
 * TODO: like Reopen, the audit row is written as `work_item.sent_back` with an `action` in its payload, because the 0713 definer's allowlist has no event of its own for
 * these and this change adds no migration. When it becomes permanent, add `public_change.retry_push` and `public_change.open_pr` in a migration numbered at merge.
 *
 * A press of Try the push again carries `commit`, the private commit the card named (null when it named none). A press without it, or for a commit the card no longer
 * names, is refused here, before anything is written or started; the worker checks the same commit against the branch before it sends.
 */
export async function requestPublicChangeAction(ctx: OperatorMoveCtx, workItemId: string, action: 'retry_push' | 'open_pr', commit?: string | null): Promise<{ pressedAt: string }> {
  if (!UUID_RE.test(workItemId)) throw new NotFoundError('not found');
  const { accountId, userId } = ctx.principal;
  return withTenant(ctx.pool, accountId, userId, async (client) => {
    const facts = await allowed(client, ctx, workItemId, action);
    if (action === 'retry_push' && (commit === undefined || commit !== (await readRetryCommit(client, accountId, workItemId)))) throw new OperatorMovedOnError();
    // `commit`: the full id of the private commit the person approved for sending, or null when the card named none.
    await audit(client, 'work_item.sent_back', { work_item_id: workItemId, action, from_stage: facts.stage, public_change_state: facts.push?.state ?? null, ...(action === 'retry_push' ? { commit } : {}) });
    // When it was pressed, by the database's clock: the one a person's note is stamped with, so that the two can be compared.
    const { rows } = await client.query<{ at: string }>("SELECT to_jsonb(now()) #>> '{}' AS at");
    return { pressedAt: rows[0]!.at };
  });
}

/**
 * D#749: Verify again. The table's verdict (with the item's row locked), then the NEW verify row for the same merge commit (the finished one stays as history), and the
 * audit row naming who asked, all in one transaction. After the commit the verify sweep's hint is marked, so the next pass picks the row up at once (the sweep reads the
 * rows; a lost hint costs only the wait for its next tick). The row is a person step for the streak. Nothing is written when the table or the row's own check refuses.
 * D#6: `sentence` is present when the repository has started its checks for the day: the new row then waits for tomorrow, and the card will say the same words.
 *
 * TODO: like Reopen, the audit row is written as `work_item.sent_back` with an `action` in its payload, because the 0713 definer's allowlist has no event of its own for
 * this and the change adds none. When it becomes permanent, add `verify.again` in a migration numbered at merge time.
 */
export async function verifyAgainWorkItem(ctx: OperatorMoveCtx, workItemId: string): Promise<{ rowId: string; attempt: number; sentence?: string }> {
  if (!UUID_RE.test(workItemId)) throw new NotFoundError('not found');
  const { accountId, userId } = ctx.principal;
  const opened = await withTenant(ctx.pool, accountId, userId, async (client) => {
    await allowed(client, ctx, workItemId, 'verify_again');
    const row = await openVerifyAgainRow(client, accountId, workItemId);
    if (!row.opened) throw new OperatorMovedOnError();
    await audit(client, 'work_item.sent_back', { work_item_id: workItemId, action: 'verify_again', verify_row_id: row.rowId, attempt: row.attempt });
    const figures = deployVerifySettings();
    const asked: { rowId: string; attempt: number; sentence?: string } = { rowId: row.rowId, attempt: row.attempt };
    if (!figures.on) return asked;
    const repo = await client.query<{ repo_id: string }>('SELECT repo_id FROM verify_rows WHERE id = $1 AND account_id = $2', [row.rowId, accountId]);
    const startedToday = repo.rows[0] ? await testerStartsToday(client, accountId, repo.rows[0].repo_id) : 0;
    if (startedToday >= figures.perRepoDailyRuns) asked.sentence = dailyCheckCountSentence(startedToday);
    return asked;
  });
  wakeVerifyStage();
  return opened;
}

/**
 * Request changes: a person asks for a fix round on the item's open pull request. In ONE transaction, with the item's row locked: the table's verdict, the
 * person's note recorded as a run note of the item that this person accepts at once (the corrections functions write both audit rows), and the move into
 * Changes requested whose source names that note (`request_changes:<correction id>`). The stage driver is asked to run afterwards (the route does that, as
 * for Back to discussion); it reads the note as pending while its correction is still `accepted`, starts the fix round first, and the executor's run carries
 * the note inside the untrusted-content fence (corrections/driver.ts), which stamps it applied.
 *
 * The note is the person's own text, kept as sent (trimmed): it is fenced where it is used, never here. `reviewer` is `acceptance` because the transition's
 * table requires one of its three reviewers for this stage; the source is what says a person asked.
 */
export async function requestChanges(ctx: OperatorMoveCtx, workItemId: string, note: string): Promise<{ correctionId: string; fromStage: string }> {
  if (!UUID_RE.test(workItemId)) throw new NotFoundError('not found');
  const text = typeof note === 'string' ? note.trim() : '';
  if (text === '') throw new RequestChangesNoteError('say what to change');
  if (Array.from(text).length > REQUEST_CHANGES_NOTE_MAX) throw new RequestChangesNoteError(`a note is at most ${REQUEST_CHANGES_NOTE_MAX} characters`);
  if (text.includes('\u0000')) throw new RequestChangesNoteError('the note holds a character that cannot be stored');
  const { accountId, userId } = ctx.principal;
  // A merge call being made for the item is waited for, so this press is before it or is told about it (personObjection.ts).
  const done = await betweenMergeCalls(accountId, workItemId, (work) => withTenant(ctx.pool, accountId, userId, work), async (client) => {
    if (await readMergedNow(client, accountId, workItemId)) throw new AlreadyMergedError();
    const facts = await allowed(client, ctx, workItemId, 'request_changes');
    if (await readMergeOrderOut(client, accountId, workItemId)) throw new MergeUnderWayError();
    if (await readRunnerQueued(client, accountId, workItemId)) throw new QueuedByRunnerError();
    const created = await client.query<{ id: string }>("SELECT work_item_correction_create($1::uuid, 'person', 'run_note', $2::text) AS id", [workItemId, text]);
    const correctionId = created.rows[0]!.id;
    await client.query("SELECT work_item_correction_decide($1::uuid, 'accepted', 'workspace')", [correctionId]);
    try {
      await recordStage(client, { workItemId, toStage: 'changes_requested', reviewer: 'acceptance', at: new Date(), source: 'control_plane', sourceRef: `${REQUEST_CHANGES_REF_PREFIX}${correctionId}`, actor: 'person' });
    } catch (err) {
      if (err instanceof IllegalStageTransitionError) throw new OperatorMovedOnError();
      throw err;
    }
    await recordObjectedVersion(client, accountId, workItemId, correctionId);
    return { correctionId, fromStage: facts.stage };
  });
  if (done === MERGE_CALL_OUT) throw new MergeUnderWayError();
  return done;
}
