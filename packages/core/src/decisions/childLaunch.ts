import { markedIf } from '../runActions/press.js';
import { RELEASED_KEY_PREFIX } from '../work-items/automaticKeys.js';
import { createHash } from 'node:crypto';
import { readStartBlock } from '../work-items/startBlock.js';
import type { PoolClient } from 'pg';
import { catalogueClassOf, keySubItemAsk } from '@fx/db/src/decisionAsks.js';
import { raiseAskMarked } from './raiseAskMarked.js';
import { getCurrentDialSetting } from '@fx/db/src/decisions.js';
import { DIAL_VERSION_CATALOGUE_DEFAULT, writeSubItemPolicyReceipt } from '@fx/db/src/receiptWriter.js';
import { sanitize } from '@fx/trust';
import { resolveSubItemLaunch } from '../autonomy/resolveSubItemLaunch.js';
import type { StartCategory } from '../autonomy/resolveStart.js';
import { cleanWorkItemTitle } from '../work-items/title.js';
import { readStackParent, setStackParent } from '../work-items/stackParent.js';
import { FIX_ASK_HOLD, FIX_ASK_START, presetOf } from './fixRoundGate.js';
import { STOP_WORDS } from '../work-items/stalled.js';

/**
 * D#483 S5-b2c-1: when a planned PR child may launch, in ONE place. The rule itself is the database's (`planned_pr_child_blocker`, migration 0920, which the dial's
 * definer runs again at the data); this file words it, adds the one check that needs a price (the parent's envelope), and decides what the dial and a person do.
 *
 *   - `readChildLaunch`: the child card's read. Nothing is stored: the reason is derived from the rows as they are now, so it clears when the thing it names clears.
 *   - `gateChildLaunch`: one child through the dial, in a transaction the caller owns on the RECEIPT login with no person in the session. It launches (the keyed policy
 *     receipt, then `dial_launch_child`), asks (one ask per parent and key), or says why not.
 *   - `prepareChildLaunch` / `fileChildLaunch`: a person's Approve on a planned PR key (called from `approveSubItemIn`, in the person's own session).
 *
 * `dialFiled` means unattended: the request the definer files is keyed `dial:<receipt>`, which is how the driver tells the dial's start from a person's click. A dial
 * launch is never `personFiled`. A person's launch is filed in the person's own name under a key of its own.
 */

/** The fixed reasons a child does not launch, section 2 of the Spec. Each has one sentence (`CHILD_LAUNCH_SENTENCES`). */
export const CHILD_LAUNCH_CODES = [
  'child_orphaned',
  'parent_closed',
  'respec_needs_approval',
  'key_not_in_approved_spec',
  'waiting_on_planned_pr',
  'planned_parts_open',
  'external_needs_approval',
  'needs_person_approval',
  'parent_no_envelope',
  'parent_envelope_reached',
  'child_build_unsupported',
  'child_closed',
] as const;
export type ChildLaunchCode = (typeof CHILD_LAUNCH_CODES)[number];

/** Every code `dial_launch_child` can raise as a 55000 message (migration 0920), so each has a sentence. */
export const DIAL_LAUNCH_CHILD_ERROR_CODES = [
  'account_not_active',
  'receipt_not_in_transaction',
  'receipt_mismatch',
  'child_orphaned',
  'parent_closed',
  'respec_needs_approval',
  'key_not_in_approved_spec',
  'planned_parts_open',
  'external_needs_approval',
  'needs_person_approval',
  'parent_no_envelope',
  'work_started',
  'child_closed',
  'autostart_off',
  'autostart_confirmer_not_admin',
  'envelope_already_set',
  'not_a_child',
] as const;

const NOT_YET = "Planned PRs can't start yet.";

/**
 * D#598 P3d: the two other ways a planned PR waits on a sibling (both are the code `waiting_on_planned_pr`). A dependency that has no pull request yet is waited for until
 * it opens one (the child then builds on it); two or more open dependencies are waited for until one is left. `waiting_on_planned_pr` keeps its own sentence for a
 * dependency that cannot be built on (its pull request is halted, in a person's hands, or cannot be linked): that one waits for the merge.
 */
export type WaitingSentence = 'waiting_for_pull_request' | 'waiting_for_merge_then_build' | 'waiting_for_arrival' | 'needed_part_closed';
/** D#587 bug 163: the sentence for a child nothing holds back that a person may start by hand (an automatic start may be off, or not yet run). */
export type ReadySentence = 'ready_to_start';
/** Two refusals a person's Approve of a child can meet that are about its parent, not the child. The sub-item route words them for the parent, so they are not child codes. */
export type ParentRefusalCode = 'parent_not_approved' | 'no_anchor_run';

/**
 * The one map from a reason to its sentence. `<sibling title>` and `<parent title>` stand for the CLEANED title of that item (`childLaunchSentence` fills them);
 * no sentence prints an id, a stored title as it was typed, or a database message.
 */
export const CHILD_LAUNCH_SENTENCES: Readonly<Record<ChildLaunchCode | (typeof DIAL_LAUNCH_CHILD_ERROR_CODES)[number] | WaitingSentence | ReadySentence | ParentRefusalCode, string>> = Object.freeze({
  child_orphaned: 'The item this planned PR belonged to was deleted.',
  parent_closed: 'The item this planned PR belongs to is closed.',
  respec_needs_approval: 'The Spec changed. It needs approval again before more planned PRs start.',
  key_not_in_approved_spec: 'This planned PR is no longer in the approved Spec.',
  waiting_on_planned_pr: 'Waits for <sibling title> to merge.',
  waiting_for_pull_request: 'Waiting for <sibling title> to open its pull request.',
  waiting_for_merge_then_build: 'Waiting for <sibling title> to merge before it can build on <other title>.',
  waiting_for_arrival: 'Waits until <sibling title> has arrived in the private repository.',
  needed_part_closed: '<sibling title> was closed without being merged, so this part does not start by itself. Start it yourself if it can be built without it, or close it.',
  planned_parts_open: 'This follow-up waits until every planned part is merged or closed, including a part a person is holding.',
  external_needs_approval: 'This planned PR came from outside your team, so a person has to approve it before it starts.',
  needs_person_approval: 'A person made this follow-up an item, so a person has to start it.',
  parent_no_envelope: 'This planned PR has no spending limit to draw on. Set one on <parent title>.',
  parent_envelope_reached: "This item's spending limit is used up. Nothing more starts until you raise the limit or stop the item.",
  child_build_unsupported: NOT_YET,
  child_closed: 'This planned PR was closed.',
  parent_not_approved: "No person has approved <parent title> yet, so this can't start.",
  no_anchor_run: "The build of <parent title> has not started on its approved Spec yet, so this can't start.",
  ready_to_start: 'Nothing holds this planned PR back. If it has not started on its own, you can start it now.',
  // The definer's own refusals that a person never needs to act on: the planned PR waits and the next pass looks again.
  account_not_active: NOT_YET,
  receipt_not_in_transaction: NOT_YET,
  receipt_mismatch: NOT_YET,
  work_started: 'This planned PR has already started.',
  autostart_off: 'Automatic starts are off, so a person has to start this planned PR.',
  autostart_confirmer_not_admin: 'Automatic starts need an owner or admin to confirm the weekly limit again.',
  envelope_already_set: NOT_YET,
  not_a_child: NOT_YET,
});

const FALLBACK_TITLE = 'another planned PR';
const FALLBACK_PARENT = 'the item it belongs to';

/** The sentence for a code, with the titles cleaned by `cleanWorkItemTitle` (an untrusted title never reaches the screen as it was stored). */
export function childLaunchSentence(code: keyof typeof CHILD_LAUNCH_SENTENCES, titles: { siblingTitle?: unknown; otherTitle?: unknown; parentTitle?: unknown } = {}): string {
  const sibling = cleanWorkItemTitle(titles.siblingTitle) ?? FALLBACK_TITLE;
  const other = cleanWorkItemTitle(titles.otherTitle) ?? FALLBACK_TITLE;
  const parent = cleanWorkItemTitle(titles.parentTitle) ?? FALLBACK_PARENT;
  return CHILD_LAUNCH_SENTENCES[code].replace('<sibling title>', () => sibling).replace('<other title>', () => other).replace('<parent title>', () => parent);
}

const isChildCode = (c: string): c is ChildLaunchCode => (CHILD_LAUNCH_CODES as readonly string[]).includes(c);

/** The pieces the launch needs from outside this package: the build's readiness (the pairing guard) and the parent envelope's room (needs a price, which is the pipeline's). */
export interface ChildLaunchDeps {
  /** `CHILD_BUILD_SUPPORTED` from the pipeline. False or absent: nothing is filed. */
  buildSupported: boolean;
  /**
   * Room under the parent's envelope for the child's first run, decided under the envelope's lock. `priceUsd` is what that run will reserve (null: cannot
   * be priced); `waitingUsd` is what was set aside for the other launched and unstarted items.
   */
  room(client: PoolClient, input: { accountId: string; repoId: string; envelopeId: string; childId: string }): Promise<{ fits: boolean; remainingUsd: number; priceUsd: number | null; waitingUsd?: number }>;
}

interface ChildRow { id: string; parent_id: string | null; repo_id: string | null; planned_pr_key: string; planned_pr_spec_version_id: string | null; title: string | null; kind: string | null }

const lockChild = (client: PoolClient, accountId: string, childId: string): Promise<unknown> =>
  client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`child_launch:${accountId}:${childId}`]);

/** `followUp`: the follow-up launch rule (migration 0965, no sibling wait) instead of the planned PR rule (0920). The two never answer for the other's child. */
async function blockerOf(client: PoolClient, childId: string, skipWaiting: boolean, skipExternal: boolean, followUp = false): Promise<string | null> {
  const { rows } = followUp
    ? await client.query<{ b: string | null }>('SELECT follow_up_child_blocker($1::uuid, $2::boolean) AS b', [childId, skipExternal])
    : await client.query<{ b: string | null }>('SELECT planned_pr_child_blocker($1::uuid, $2::boolean, $3::boolean) AS b', [childId, skipWaiting, skipExternal]);
  return rows[0]?.b ?? null;
}

/** A planned PR child, or with `followUp` a follow-up child (D#483 S5-b2d-2b): the two are told apart by `follow_up_id`, and a read for one never finds the other. */
async function readChild(client: PoolClient, accountId: string, childId: string, followUp = false): Promise<ChildRow | null> {
  const { rows } = await client.query<ChildRow>(
    `SELECT id, parent_id, repo_id, planned_pr_key, planned_pr_spec_version_id, title, kind FROM work_items
      WHERE id = $1::uuid AND account_id = $2::uuid AND planned_pr_key IS NOT NULL AND (follow_up_id IS NOT NULL) = $3::boolean`, [childId, accountId, followUp]);
  return rows[0] ?? null;
}

/** The follow-up child of `parentId` with this key (`fu-<hex>`), or null. */
export async function findFollowUpChild(client: PoolClient, accountId: string, parentId: string, key: string): Promise<string | null> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM work_items WHERE account_id = $1::uuid AND parent_id = $2::uuid AND planned_pr_key = $3::text AND follow_up_id IS NOT NULL`, [accountId, parentId, key]);
  return rows[0]?.id ?? null;
}

/** The planned PR child of `parentId` with this key, or null (a key that names no child is a sub-item key of some other kind). */
export async function findPlannedChild(client: PoolClient, accountId: string, parentId: string, key: string): Promise<string | null> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM work_items WHERE account_id = $1::uuid AND parent_id = $2::uuid AND planned_pr_key = $3::text AND follow_up_id IS NULL`, [accountId, parentId, key]);
  return rows[0]?.id ?? null;
}

async function parentEnvelope(client: PoolClient, accountId: string, parentId: string): Promise<string | null> {
  const { rows } = await client.query<{ envelope_id: string | null }>('SELECT envelope_id FROM work_items WHERE id = $1::uuid AND account_id = $2::uuid', [parentId, accountId]);
  return rows[0]?.envelope_id ?? null;
}

/** The open asks for one sub-item key of a parent, newest first: a person's Approve closes them, and the run one names is what its receipt hangs on. */
export async function openSubItemAsks(client: PoolClient, accountId: string, parentId: string, key: string): Promise<Array<{ id: string; run_id: string | null }>> {
  return (await client.query<{ id: string; run_id: string | null }>(
    `SELECT id, run_id FROM decision_asks WHERE account_id = $1::uuid AND work_item_id = $2::uuid AND decision_type = 'launch_sub_item' AND sub_item_key = $3::text
        AND state IN ('open', 'overdue') ORDER BY raised_at DESC, id DESC`, [accountId, parentId, key])).rows;
}

/** The newest run of an item pinned to this Spec version, or null. With no ask naming a run, this is what a sub-item approval's receipt hangs on. */
export async function specVersionRun(client: PoolClient, accountId: string, workItemId: string, specVersionId: string): Promise<string | null> {
  return (await client.query<{ id: string }>(
    'SELECT id FROM agent_runs WHERE account_id = $1::uuid AND work_item_id = $2::uuid AND spec_version_id = $3::uuid ORDER BY created_at DESC, id DESC LIMIT 1',
    [accountId, workItemId, specVersionId])).rows[0]?.id ?? null;
}

/** For a child nothing else holds: whether a person's Approve would find a run for its receipt, by the route's own two lookups. */
async function hasApprovalAnchor(client: PoolClient, accountId: string, parentId: string, key: string): Promise<boolean> {
  if ((await openSubItemAsks(client, accountId, parentId, key)).some((a) => a.run_id !== null)) return true;
  const spec = (await client.query<{ id: string }>(
    'SELECT id FROM spec_versions WHERE account_id = $1::uuid AND work_item_id = $2::uuid AND erased_at IS NULL ORDER BY version DESC LIMIT 1', [accountId, parentId])).rows[0];
  return spec !== undefined && (await specVersionRun(client, accountId, parentId, spec.id)) !== null;
}

export interface ChildLaunchState {
  /** The first reason the child does not launch, or null when it may. */
  code: ChildLaunchCode | ParentRefusalCode | null;
  sentence: string | null;
  /** What the card offers with the sentence. */
  offers: 'close' | 'parent' | 'start' | null;
  /** With `offers: 'start'`: where a person's Start goes (the parent item and this child's key, the sub-item approve route). */
  start?: { workItemId: string; key: string };
  /** For a person's launch: the child still waits on a sibling (the card warns; a person may start it out of order). */
  warning: { code: 'waiting_on_planned_pr'; sentence: string } | null;
  started: boolean;
  /** D#587 bug 171: the refusal code of the child's last start, when it was refused before any run began (the sentence says it). */
  refusedStart?: string;
  /** A launched piece still at Triaged that nothing will restart until a person approves it: the fixed sentence saying why. */
  waiting?: string;
}

const OFFERS: Readonly<Partial<Record<ChildLaunchCode, 'close' | 'parent'>>> = {
  child_orphaned: 'close', parent_closed: 'close', key_not_in_approved_spec: 'close', child_closed: 'close', respec_needs_approval: 'parent',
};

/** Stages in which a dependency has not opened a pull request yet (the others have one, or are over). */
const BEFORE_PULL_REQUEST: ReadonlySet<string> = new Set(['triaged', 'discussing', 'spec_ready', 'in_progress']);

interface WaitingTitles { siblingTitle: string | null; otherTitle: string | null; parentTitle: string | null; sentence: 'waiting_on_planned_pr' | WaitingSentence }

/** The titles a sentence names, and which waiting sentence applies (derived from the siblings as they are now; nothing is stored). */
async function titlesFor(client: PoolClient, accountId: string, child: ChildRow): Promise<WaitingTitles> {
  const waiting = await client.query<{ w: string[] }>('SELECT planned_pr_child_waiting_on($1::uuid) AS w', [child.id]);
  const deps = waiting.rows[0]?.w ?? [];
  const sibs = child.parent_id && deps.length > 0
    ? (await client.query<{ planned_pr_key: string; title: string | null; stage: string }>(
        'SELECT planned_pr_key, title, stage FROM work_items WHERE account_id = $1::uuid AND parent_id = $2::uuid AND planned_pr_key = ANY($3::text[])', [accountId, child.parent_id, deps])).rows
    : [];
  const byKey = new Map(sibs.map((r) => [r.planned_pr_key, r]));
  const first = deps[0] === undefined ? undefined : byKey.get(deps[0]);
  const second = deps[1] === undefined ? undefined : byKey.get(deps[1]);
  const parent = child.parent_id
    ? (await client.query<{ title: string | null }>('SELECT title FROM work_items WHERE account_id = $1::uuid AND id = $2::uuid', [accountId, child.parent_id])).rows[0]?.title ?? null
    : null;
  const titles = (sib: { title: string | null } | undefined, sentence: WaitingTitles['sentence']): WaitingTitles => ({ siblingTitle: sib?.title ?? null, otherTitle: second?.title ?? null, parentTitle: parent, sentence });
  const closed = deps.map((d) => byKey.get(d)).find((s) => s !== undefined && (s.stage === 'closed' || s.stage === 'closed_unmerged'));
  if (closed !== undefined) return titles(closed, 'needed_part_closed');
  // A runner child never builds on a sibling (`planned_pr_child_runs_on_runner`), nor does a child of a paired repository (migration 1261), so whatever it waits on it waits
  // for the merge, and in a paired repository then for the merged work to arrive in the private one. A merged dependency that is still open is one that has not arrived.
  const how = deps.length > 0
    ? (await client.query<{ runner: boolean | null; paired: boolean }>(
        `SELECT planned_pr_child_runs_on_runner($1::uuid) AS runner,
                EXISTS (SELECT 1 FROM repo_pairing g WHERE g.account_id = $2::uuid AND g.repo_id = $3::uuid) AS paired`, [child.id, accountId, child.repo_id])).rows[0]
    : undefined;
  if (how?.paired === true) {
    const unmerged = deps.map((d) => byKey.get(d)).find((s) => s !== undefined && s.stage !== 'merged');
    return unmerged === undefined ? titles(first, 'waiting_for_arrival') : titles(unmerged, 'waiting_on_planned_pr');
  }
  const sentence = how?.runner === true ? 'waiting_on_planned_pr' : deps.length >= 2 ? 'waiting_for_merge_then_build' : first !== undefined && BEFORE_PULL_REQUEST.has(first.stage) ? 'waiting_for_pull_request' : 'waiting_on_planned_pr';
  return titles(first, sentence);
}

/** The sentence key for a code: the waiting code has three sentences, every other code has one. */
const sentenceKeyOf = (code: ChildLaunchCode, titles: WaitingTitles): keyof typeof CHILD_LAUNCH_SENTENCES => (code === 'waiting_on_planned_pr' ? titles.sentence : code);

/**
 * D#598 P3d: the launch paths that skip the sibling hold (the dial, a parent's approval) read it earlier, when the one open dependency could still be built on. That can stop being
 * true before the link is written (the sibling is halted, goes to a person, or closes). So after the link: a child that is linked is fine; one with no link and a dependency
 * still open is refused with the waiting code, and the caller's transaction (receipt included) rolls back. A person's own early start never calls this.
 */
async function linkOrRefuse(client: PoolClient, childId: string): Promise<void> {
  if ((await linkStackParentAtLaunch(client, childId)) !== null || (await readStackParent(client, childId)) !== null) return;
  const open = (await client.query<{ d: string[] }>('SELECT planned_pr_child_open_deps($1::uuid) AS d', [childId])).rows[0]?.d ?? [];
  if (open.length > 0) throw new ChildLaunchRefusal('waiting_on_planned_pr');
}

/**
 * D#598 P3d: at a launch, build on the one open dependency that has an open pull request (the database says which: `planned_pr_child_stack_target`, NULL for a child that runs on a runner: D#587 bug 170b). Nothing is set for a
 * child with no open dependency, one that waits, or one that already has a link of its own. `setStackParent` is the one write path and refuses a cycle or another repo.
 */
export async function linkStackParentAtLaunch(client: PoolClient, childId: string): Promise<string | null> {
  const target = (await client.query<{ t: string | null }>('SELECT planned_pr_child_stack_target($1::uuid) AS t', [childId])).rows[0]?.t ?? null;
  if (target === null || (await readStackParent(client, childId)) !== null) return null;
  await setStackParent(client, { workItemId: childId, stackParentId: target });
  return target;
}

/**
 * D#587 bug 171: a start that was performed and then refused before any run began (`build_refused`, a fixed code) leaves the child at `triaged` with no run and no live request,
 * so the launch rule reads it as "may launch". The keyed launch receipt, though, is one row per (parent, key, Spec version) whoever wrote it, so the dial read the earlier
 * start as "already done" for ever. This is that refusal, derived from the rows as they are now (nothing is stored): the child's newest `build_refused` fact, when no run began
 * after it. `retry` is the rule for the dial's one automatic fresh start; a person's Start always files one.
 *
 * The retry rule (sources: the sentences of `STOP_WORDS` in stalled.ts, and a bound of once per refusal):
 *   - a code whose sentence says nothing can be done (`stack_parent_merged_off_main`, `stack_parent_branch_unusable`) is never retried;
 *   - a code that waits on the pull request this one builds on (`stack_runtime_unsupported`, `stack_parent_no_pull_request`) is retried once that dependency has merged (no open dependency is left);
 *   - a code that clears by itself ("again in a few minutes", the pull request settled) is retried;
 *   - every other code (no key, a spending limit, a Spec problem, anything unknown) holds for a person, with its sentence on the card;
 *   - a retry is made once per refusal: once any start request is newer than the refusal fact, the dial holds again and only a person's Start files the next one.
 */
const RETRY_WHEN_MERGED: ReadonlySet<string> = new Set(['stack_runtime_unsupported', 'stack_parent_no_pull_request']);
const RETRY_ANY_TIME: ReadonlySet<string> = new Set(['stack_parent_head_moved', 'stack_parent_unreadable', 'stack_base_unavailable']);

export interface RefusedStart {
  /** The fixed refusal code the build start named. */
  code: string;
  /** The dial may file one fresh start now. */
  retry: boolean;
  sentence: string;
}

const REFUSED_FALLBACK = 'The last start of this planned PR was refused and no run began. You can start it again.';

export async function readRefusedStart(client: PoolClient, accountId: string, childId: string): Promise<RefusedStart | null> {
  const { rows } = await client.query<{ code: string | null; retried: boolean; open_deps: string[] | null }>(
    `SELECT e.code,
            EXISTS (SELECT 1 FROM run_action_requests q WHERE q.account_id = e.account_id AND q.kind = 'advance_work_item' AND q.target_id = e.work_item_id AND q.created_at > e.created_at) AS retried,
            planned_pr_child_open_deps(e.work_item_id) AS open_deps
       FROM work_item_driver_events e
      WHERE e.account_id = $1::uuid AND e.work_item_id = $2::uuid AND e.kind = 'build_refused'
        AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.account_id = e.account_id AND r.work_item_id = e.work_item_id AND r.created_at > e.created_at)
      ORDER BY e.seq DESC LIMIT 1`, [accountId, childId]);
  const r = rows[0];
  if (r === undefined) return null;
  const code = r.code ?? 'refused';
  const merged = (r.open_deps ?? []).length === 0;
  const retry = !r.retried && (RETRY_ANY_TIME.has(code) || (RETRY_WHEN_MERGED.has(code) && merged));
  return { code, retry, sentence: STOP_WORDS[code] ?? REFUSED_FALLBACK };
}

/** Why a launched piece still at Triaged waits for a person: the start block (migration 1239), or a restart its settings no longer allow. Null: it does not. */
async function waitingOnPerson(client: PoolClient, accountId: string, childId: string): Promise<string | null> {
  const at = (await client.query<{ stage: string }>('SELECT stage FROM work_items WHERE account_id = $1::uuid AND id = $2::uuid', [accountId, childId])).rows[0];
  if (at?.stage !== 'triaged') return null;
  const block = await readStartBlock(client, childId);
  if (block !== null) return block;
  const held = await client.query(
    `SELECT 1 FROM work_item_driver_events e WHERE e.account_id = $1::uuid AND e.work_item_id = $2::uuid AND e.kind = 'stopped' AND e.code = 'start_needs_person'
        AND NOT EXISTS (SELECT 1 FROM run_action_requests q WHERE q.account_id = e.account_id AND q.target_id = e.work_item_id AND q.created_at > e.created_at)
        AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.account_id = e.account_id AND r.work_item_id = e.work_item_id AND r.created_at > e.created_at) LIMIT 1`,
    [accountId, childId]);
  return held.rows.length > 0 ? 'start_needs_person' : null;
}

/**
 * The child card's read: why the child does not launch (the fixed sentence), or that it may. `person` reads it the way a person's Approve does: the sibling hold is
 * a warning, not a block, and an external child is not held. `deps` adds the envelope check; without it that one check (8) is not made.
 * Must run in a `withTenant` transaction.
 */
export async function readChildLaunch(client: PoolClient, input: { accountId: string; childId: string; person?: boolean; deps?: Pick<ChildLaunchDeps, 'room'>; /** Also answer for a follow-up child, with its reason only: its card's own Approve is its start, so none is offered here. */ followUps?: boolean }): Promise<ChildLaunchState> {
  const { accountId, childId } = input;
  const person = input.person === true;
  const planned = await readChild(client, accountId, childId);
  const followUp = planned === null && input.followUps === true;
  const child = followUp ? await readChild(client, accountId, childId, true) : planned;
  const none: ChildLaunchState = { code: null, sentence: null, offers: null, warning: null, started: false };
  if (child === null) return none;
  const raw = await blockerOf(client, childId, person, person, followUp);
  if (raw === 'work_started') {
    const waiting = await waitingOnPerson(client, accountId, childId);
    return { ...none, started: true, ...(waiting === null ? {} : { waiting: STOP_WORDS[waiting]! }) };
  }
  let code: string | null = raw;
  if (code === null && input.deps !== undefined && child.parent_id !== null && child.repo_id !== null) {
    const envelopeId = await parentEnvelope(client, accountId, child.parent_id);
    if (envelopeId !== null) {
      const room = await input.deps.room(client, { accountId, repoId: child.repo_id, envelopeId, childId });
      if (!room.fits) code = 'parent_envelope_reached';
    }
  }
  // The database answers `respec_needs_approval` for a parent with no approval at all, where nothing changed: say what the approve route says.
  if (person && code === 'respec_needs_approval' && child.parent_id !== null) {
    const approved = await client.query('SELECT 1 FROM work_item_approvals WHERE account_id = $1::uuid AND work_item_id = $2::uuid LIMIT 1', [accountId, child.parent_id]);
    if (approved.rows.length === 0) code = 'parent_not_approved';
  }
  // The route's last check, after the child's own: without a run for the receipt it refuses, so no Start or Approve is offered.
  if (person && code === null && child.parent_id !== null && !(await hasApprovalAnchor(client, accountId, child.parent_id, child.planned_pr_key))) code = 'no_anchor_run';
  if (followUp && code === null) return none;
  const titles = await titlesFor(client, accountId, child);
  let warning: ChildLaunchState['warning'] = null;
  if (person && code === null && (await blockerOf(client, childId, false, true)) === 'waiting_on_planned_pr') {
    warning = { code: 'waiting_on_planned_pr', sentence: childLaunchSentence(titles.sentence, titles) };
  }
  if (code === null && person && child.parent_id !== null) {
    // Nothing holds it back: a person may start it now. The sentence is only for a child with no sibling warning (the warning says its own thing).
    // D#587 bug 171: a start that was refused before any run began is named here, never "nothing holds this back"; Start still files a fresh one.
    const refused = await readRefusedStart(client, accountId, childId);
    // A piece the product launched and will not restart, or that a stop or its parent holds, with no run behind it: the card says that, and still offers Start.
    const held = await waitingOnPerson(client, accountId, childId);
    return { ...none, sentence: held !== null ? STOP_WORDS[held]! : refused !== null ? refused.sentence : warning === null ? CHILD_LAUNCH_SENTENCES.ready_to_start : null, offers: 'start', start: { workItemId: child.parent_id, key: child.planned_pr_key }, warning, ...(refused === null ? {} : { refusedStart: refused.code }) };
  }
  if (code === 'parent_not_approved' || code === 'no_anchor_run') {
    return { ...none, code, sentence: childLaunchSentence(code, titles), offers: code === 'parent_not_approved' ? 'parent' : null };
  }
  if (code === null || !isChildCode(code)) return { ...none, warning };
  // A follow-up is not a planned PR: its card says what happened to the item it came from.
  let sentence = followUp && code === 'parent_closed' ? 'The item it came from was closed, so this follow-up cannot be approved.' : childLaunchSentence(sentenceKeyOf(code, titles), titles);
  // A limit is set before an item's work starts; only a split item can be given one later (`work_item_set_envelope`). So a follow-up of a whole item is not asked for one.
  if (followUp && code === 'parent_no_envelope' && child.parent_id !== null) {
    const parts = await client.query<{ n: number }>('SELECT count(*)::int AS n FROM work_items WHERE account_id = $1::uuid AND parent_id = $2::uuid AND planned_pr_key IS NOT NULL AND follow_up_id IS NULL', [accountId, child.parent_id]);
    if (parts.rows[0]!.n < 2) sentence = "This follow-up can't be approved: the item it came from was started without a spending limit, and one can't be added now.";
  }
  return { code, sentence, offers: OFFERS[code] ?? null, warning, started: false };
}

// ---- a person's launch ------------------------------------------------------------------------------------------------------------------------

export class ChildLaunchRefusal extends Error {
  constructor(readonly code: ChildLaunchCode) {
    super(code);
    this.name = 'ChildLaunchRefusal';
  }
}

export interface PreparedChildLaunch {
  childId: string;
  /** False for a child that already started: the Approve is a replay and files nothing. */
  launch: boolean;
}

/**
 * A person's Approve on a planned PR key, before anything is written: the pairing guard, then checks 1 to 4 and 7 to 9. The sibling hold (5) and the external
 * hold (6) do not stop a person. Throws `ChildLaunchRefusal` (the whole approval then rolls back, so a refusal leaves nothing). Takes the child's lock, then the
 * envelope's (the same order as the dial, so two launches cannot deadlock).
 */
export async function prepareChildLaunch(client: PoolClient, input: { accountId: string; childId: string; deps: ChildLaunchDeps | undefined; followUp?: boolean }): Promise<PreparedChildLaunch> {
  const { accountId, childId, deps } = input;
  const followUp = input.followUp === true;
  if (deps === undefined || deps.buildSupported !== true) throw new ChildLaunchRefusal('child_build_unsupported');
  await lockChild(client, accountId, childId);
  const child = await readChild(client, accountId, childId, followUp);
  if (child === null) throw new ChildLaunchRefusal('child_orphaned');
  const code = await blockerOf(client, childId, true, true, followUp);
  if (code === 'work_started') return { childId, launch: false };
  if (code !== null) {
    if (!isChildCode(code)) throw new ChildLaunchRefusal('child_orphaned');
    throw new ChildLaunchRefusal(code);
  }
  const envelopeId = child.parent_id === null ? null : await parentEnvelope(client, accountId, child.parent_id);
  if (envelopeId === null || child.repo_id === null) throw new ChildLaunchRefusal('parent_no_envelope');
  const room = await deps.room(client, { accountId, repoId: child.repo_id, envelopeId, childId });
  if (!room.fits) throw new ChildLaunchRefusal('parent_envelope_reached');
  return { childId, launch: true };
}

/**
 * After the person's receipt is written: point the child at its parent's envelope and file `advance_work_item` for it in the person's own name (session principal;
 * the driver reads that as a person's click). The key counts the child's earlier requests, so a launch after a cancelled run is a new request and a replay of the
 * same click (the child is then started, so `prepareChildLaunch` answered `launch: false`) files nothing.
 */
export async function fileChildLaunch(client: PoolClient, input: { accountId: string; childId: string; /** A launch that must not start a child before its dependencies merge (a parent's approval). */ holdSiblings?: boolean; /** The client's Idempotency-Key (a follow-up child's Approve), in place of the per-child counter. */ idempotencyKey?: string; /** A person's own Approve (see runActions/press.ts). */ pressed?: boolean; /** A pass is starting it, not a person: the key says so (automaticKeys.ts). */ automatic?: boolean }): Promise<string> {
  const { accountId, childId } = input;
  await client.query('SELECT work_item_set_child_envelope($1::uuid)', [childId]);
  if (input.holdSiblings === true) await linkOrRefuse(client, childId);
  else await linkStackParentAtLaunch(client, childId);
  const n = Number((await client.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM run_action_requests WHERE account_id = $1::uuid AND kind = 'advance_work_item' AND target_id = $2::uuid`, [accountId, childId])).rows[0]!.n);
  const req = await client.query<{ action_id: string }>('SELECT action_id FROM run_action_request($1, $2, $3, $4)',
    ['advance_work_item', childId, input.idempotencyKey ?? `${input.automatic === true ? RELEASED_KEY_PREFIX : 'child:'}${childId}:${n + 1}`, markedIf(input.pressed === true, createHash('sha256').update(`advance_work_item:${childId}`).digest('hex'))]);
  return req.rows[0]!.action_id;
}

// ---- the dial's launch ------------------------------------------------------------------------------------------------------------------------

export type ChildGateOutcome = 'started' | 'asked' | 'held_by_rule' | 'no_room' | 'not_ready' | 'replayed';
export interface ChildGateResult {
  outcome: ChildGateOutcome;
  /** With `held_by_rule` (and `no_room`): the section 2 reason. */
  code?: ChildLaunchCode;
  /** With `decideOnly`: the dial's decision is to start (act or announce) and nothing was written. */
  go?: boolean;
  /** D#587 bug 164: a fixed word for why this was not a start (never a value or an id), so a pass that holds a child can say so in its log. */
  why?: string;
  /** With `no_room`: the parent and the first run's price, so a pass that cannot start the child can ask the person to raise the limit. */
  parentId?: string;
  priceUsd?: number;
  /** With `why: 'no_anchor_run'`: the Spec version no run of the parent is pinned to. */
  specVersionId?: string;
  /** D#587 bug 171: with `why: 'start_refused_<code>'`: the dial's one fresh start is due (see `readRefusedStart`); the pass files it in the approver's name. */
  retryRefused?: boolean;
}

export const CHILD_ASK_START_LABEL = 'Start it';
export const CHILD_ASK_HOLD_LABEL = 'Hold it for now';

/** The definer refusals that mean "this one, not now" (the transaction rolled back, nothing is left behind). */
const DEFINER_HELD: ReadonlySet<string> = new Set(['child_orphaned', 'parent_closed', 'respec_needs_approval', 'key_not_in_approved_spec', 'external_needs_approval', 'needs_person_approval', 'parent_no_envelope', 'child_closed', 'planned_parts_open']);
const DEFINER_REPLAY: ReadonlySet<string> = new Set(['work_started', 'receipt_not_in_transaction']);

/** Maps what `dial_launch_child` raised to an outcome, or rethrows what is not one of its fixed refusals. */
export function childGateOutcomeOfError(err: unknown): ChildGateResult {
  const e = err as { code?: string; message?: string } | null;
  if (err instanceof ChildLaunchRefusal) return { outcome: 'held_by_rule', code: err.code };
  if (e?.code === '23505') return { outcome: 'replayed' };
  if (e?.code === '42501') return { outcome: 'not_ready' };
  if (e?.code === '55000' && typeof e.message === 'string') {
    if (DEFINER_REPLAY.has(e.message)) return { outcome: 'replayed' };
    if (DEFINER_HELD.has(e.message) && isChildCode(e.message)) return { outcome: 'held_by_rule', code: e.message };
    if ((DIAL_LAUNCH_CHILD_ERROR_CODES as readonly string[]).includes(e.message)) return { outcome: 'not_ready' };
  }
  throw err;
}

/**
 * One child through the dial, inside a transaction on the RECEIPT login with the tenant set and NO person or token in the session (the keyed policy receipt and
 * `dial_launch_child` both refuse one). Anything this does not recognise ends in `not_ready` or an ask, never a start. A refusal at the database rolls the whole
 * transaction back (the caller maps it with `childGateOutcomeOfError`), so a half launch cannot exist.
 */
async function gateChildLaunchInner(client: PoolClient, input: { accountId: string; childId: string; deps: ChildLaunchDeps | undefined; /** Keep the reason words and ids on a non-start answer (the dial pass's log and its limit ask) without deciding only. */ withReasons?: boolean; /** The follow-up launch (D#483 S5-b2d-2b): its own rule and definer, the parent's approved version in place of a pinned one. */ followUp?: boolean; /** D#587 bug 163: stop where the dial would write its receipt and answer `go: true`, writing nothing (an ask IS raised, as the dial would). The released-children pass then starts the child in the approver's name. */ decideOnly?: boolean }): Promise<ChildGateResult> {
  const { accountId, childId, deps } = input;
  const followUp = input.followUp === true;
  await lockChild(client, accountId, childId);
  const child = await readChild(client, accountId, childId, followUp);
  if (child === null) return { outcome: 'not_ready', why: 'child_not_found' };
  const blocker = await blockerOf(client, childId, false, false, followUp);
  if (blocker === 'work_started') return { outcome: 'replayed' };
  if (blocker !== null) return isChildCode(blocker) ? { outcome: 'held_by_rule', code: blocker, why: blocker } : { outcome: 'not_ready', why: 'blocker_unknown' };
  // Stopped, or the parent will not be built (migration 1239 would refuse the run): the dial neither starts nor asks.
  if ((await readStartBlock(client, childId)) !== null) return { outcome: 'not_ready', why: 'start_blocked' };
  // The reasons are derived above; nothing below this line writes until the build supports a child.
  if (deps === undefined || deps.buildSupported !== true) return { outcome: 'not_ready', why: 'build_unsupported' };
  if (child.parent_id === null || child.repo_id === null || (!followUp && child.planned_pr_spec_version_id === null)) return { outcome: 'not_ready', why: 'child_unpinned' };

  const parentId = child.parent_id;
  const envelopeId = await parentEnvelope(client, accountId, parentId);
  if (envelopeId === null) return { outcome: 'held_by_rule', code: 'parent_no_envelope', why: 'parent_no_envelope' };
  const facts = (await client.query<{ approval_id: string; approved_id: string; approved_version: number; current_version: number; keys: string[]; owner_process: string | null }>(
    `SELECT a.id AS approval_id, av.id AS approved_id, av.version AS approved_version, cv.version AS current_version,
            COALESCE((SELECT array_agg(e ->> 'key') FROM jsonb_array_elements(CASE WHEN jsonb_typeof(av.frontmatter -> 'planned_prs') = 'array' THEN av.frontmatter -> 'planned_prs' ELSE '[]'::jsonb END) e), ARRAY[]::text[]) AS keys,
            (SELECT p.owner_process FROM proposals p WHERE p.account_id = $1::uuid AND p.work_item_id = $2::uuid LIMIT 1) AS owner_process
       FROM work_item_approvals a
       JOIN spec_versions av ON av.account_id = a.account_id AND av.id = a.spec_version_id
       JOIN LATERAL (SELECT s.version FROM spec_versions s WHERE s.account_id = a.account_id AND s.work_item_id = a.work_item_id AND s.erased_at IS NULL ORDER BY s.version DESC LIMIT 1) cv ON true
      WHERE a.account_id = $1::uuid AND a.work_item_id = $2::uuid ORDER BY a.created_at DESC, a.id DESC LIMIT 1`, [accountId, parentId])).rows[0];
  if (facts === undefined) return { outcome: 'held_by_rule', code: 'respec_needs_approval', why: 'no_approval' };

  const room = await deps.room(client, { accountId, repoId: child.repo_id, envelopeId, childId });
  if (room.priceUsd === null || !Number.isFinite(room.priceUsd) || room.priceUsd <= 0) return { outcome: 'not_ready', why: 'price_unknown' };
  const dial = await getCurrentDialSetting(client, child.repo_id, 'launch_sub_item');
  const decision = resolveSubItemLaunch({
    preset: presetOf(dial?.disposition),
    parent: {
      ownerProcess: (facts.owner_process ?? 'product') as 'product', engineLoopRepo: false, provenance: 'internal', hasPersonApproval: true,
      approvedSpecVersion: facts.approved_version, currentSpecVersion: facts.current_version, envelopeRemainingUsd: room.remainingUsd,
    },
    // A follow-up child is a sub-item with no key in the approved Spec; its category is its kind (`small`, a constant of the definer that made it).
    sub: followUp ? { kind: 'follow_up_child', key: null, category: child.kind as StartCategory | null } : { kind: 'planned_pr', key: child.planned_pr_key, category: null },
    approvedSpecKeys: followUp ? [] : facts.keys,
    firstRunReservationUsd: room.priceUsd,
    asNewItem: { verification: 'verified', freePreview: false, hasWriteInstall: true },
  });
  // Case (d): a key the approved version does not list is never a new item. A follow-up child that is not small widens scope: a person decides, nothing starts.
  if (decision.outcome === 'new_item') return followUp ? { outcome: 'not_ready', why: 'new_item' } : { outcome: 'held_by_rule', code: 'key_not_in_approved_spec', why: 'key_not_in_approved_spec' };
  if (decision.outcome === 'wait') return { outcome: 'no_room', code: 'parent_envelope_reached', why: 'parent_envelope_reached', parentId, priceUsd: room.priceUsd };
  if (decision.outcome === 'refused') return { outcome: 'not_ready', why: `refused_${decision.reason}` };
  if (decision.outcome === 'ask' && decision.reason !== 'dial') return { outcome: 'not_ready', why: `ask_${decision.reason}` };


  // The run that published the approved version anchors both the receipt and an ask: the project manager's, else any run of this parent on that version.
  const specVersionId = followUp ? facts.approved_id : child.planned_pr_spec_version_id!;
  const anchor = (await client.query<{ id: string }>(
    `SELECT id FROM agent_runs WHERE account_id = $1::uuid AND work_item_id = $2::uuid AND spec_version_id = $3::uuid
      ORDER BY (role = 'project-manager') DESC, created_at DESC, id DESC LIMIT 1`, [accountId, parentId, specVersionId])).rows[0]?.id;
  if (anchor === undefined) return { outcome: 'not_ready', why: 'no_anchor_run', parentId, specVersionId };

  if (decision.outcome === 'ask') return askForChild(client, { accountId, parentId, child, anchor, preset: presetOf(dial?.disposition), noun: followUp ? 'follow-up' : 'planned PR' });

  if (input.decideOnly === true) return { outcome: 'started', go: true };

  const receipt = await writeSubItemPolicyReceipt(client, {
    runId: anchor, workItemId: parentId, key: child.planned_pr_key, specVersionId, approvalId: facts.approval_id,
    chosen: decision.outcome === 'announce' ? 'announce' : 'launch', dialVersion: dial?.version ?? DIAL_VERSION_CATALOGUE_DEFAULT,
  });
  if (receipt.replayed) {
    // The receipt is one row per (parent, key, Spec version) whoever wrote it, so it says a start was decided, not that one is running. The launch rule above found nothing live: a start
    // that was refused before any run began is named (and retried once, when it may have cleared) instead of being read as "already started" for ever.
    const refused = followUp ? null : await readRefusedStart(client, accountId, childId);
    if (refused !== null) return { outcome: 'not_ready', why: `start_refused_${refused.code}`, ...(refused.retry ? { retryRefused: true } : {}) };
    return { outcome: 'replayed' };
  }
  if (!followUp) await linkOrRefuse(client, childId);
  const launched = (await client.query<{ replayed: boolean }>(`SELECT replayed FROM ${followUp ? 'dial_launch_follow_up_child' : 'dial_launch_child'}($1::uuid, $2::uuid)`, [childId, receipt.id])).rows[0]!;
  return { outcome: launched.replayed ? 'replayed' : 'started' };
}

export async function gateChildLaunch(client: PoolClient, input: Parameters<typeof gateChildLaunchInner>[1]): Promise<ChildGateResult> {
  const r = await gateChildLaunchInner(client, input);
  // The reason words and ids are for the decision-only read (the released pass's log and its limit ask); the dial's own callers get the shape they always had.
  if (input.decideOnly === true || input.withReasons === true) return r;
  const rest: ChildGateResult = { ...r };
  delete rest.why; delete rest.parentId; delete rest.priceUsd; delete rest.specVersionId; delete rest.retryRefused;
  return rest;
}

/**
 * Whether the product may start this item again by itself. A piece a PERSON started keeps their approval. A piece only the product launched (the dial, or the
 * released-pieces pass) needs what a launch needs NOW: the launch_sub_item setting still starting it without asking, and, for the dial's own launch, the account's
 * automatic starting still on and confirmed by an owner or admin. The rule is `resolveSubItemLaunch`, the launch's own; money is left to the spending question, so
 * no price is read here. Must run in a `withTenant` transaction.
 */
export async function automaticRestartHolds(client: PoolClient, accountId: string, itemId: string): Promise<boolean> {
  // 'dial' or 'released' when no person launched or restarted the piece (migration 1239 reads the launch records).
  const how = (await client.query<{ how: string | null }>('SELECT work_item_machine_launch($1::uuid) AS how', [itemId])).rows[0]?.how ?? null;
  if (how === null) return true;
  const item = (await client.query<{ repo_id: string | null; planned_pr_key: string | null; follow_up: boolean; kind: string | null; owner_process: string | null }>(
    `SELECT w.repo_id, w.planned_pr_key, w.follow_up_id IS NOT NULL AS follow_up, w.kind,
            (SELECT p.owner_process FROM proposals p WHERE p.account_id = w.account_id AND p.work_item_id = w.parent_id LIMIT 1) AS owner_process
       FROM work_items w WHERE w.account_id = $1::uuid AND w.id = $2::uuid`, [accountId, itemId])).rows[0];
  if (item === undefined || item.repo_id === null || item.planned_pr_key === null) return false;
  if (how === 'dial') {
    const weekly = (await client.query<{ on: boolean }>(
      `SELECT v.amount_usd > 0 AND EXISTS (SELECT 1 FROM account_members m WHERE m.account_id = v.account_id AND m.user_id = v.created_by AND m.role IN ('owner', 'admin')) AS on
         FROM approval_envelopes v WHERE v.account_id = $1::uuid AND v.scope = 'weekly_autostart' ORDER BY v.version DESC LIMIT 1`, [accountId])).rows[0];
    if (weekly?.on !== true) return false;
  }
  const dial = await getCurrentDialSetting(client, item.repo_id, 'launch_sub_item');
  const decision = resolveSubItemLaunch({
    preset: presetOf(dial?.disposition),
    parent: { ownerProcess: (item.owner_process ?? 'product') as 'product', engineLoopRepo: false, provenance: 'internal', hasPersonApproval: true, approvedSpecVersion: 1, currentSpecVersion: 1, envelopeRemainingUsd: Number.MAX_SAFE_INTEGER },
    sub: item.follow_up ? { kind: 'follow_up_child', key: null, category: item.kind as StartCategory | null } : { kind: 'planned_pr', key: item.planned_pr_key, category: null },
    approvedSpecKeys: item.follow_up ? [] : [item.planned_pr_key],
    firstRunReservationUsd: 0.01,
    asNewItem: { verification: 'verified', freePreview: false, hasWriteInstall: true },
  });
  return decision.outcome === 'act' || decision.outcome === 'announce';
}

/** One ask per (parent, key): "Start planned PR: <cleaned title>?", anchored on the run that published the approved version. A second pass finds it and raises none. */
async function askForChild(client: PoolClient, input: { accountId: string; parentId: string; child: ChildRow; anchor: string; preset: ReturnType<typeof presetOf>; noun: 'planned PR' | 'follow-up' }): Promise<ChildGateResult> {
  const { accountId, parentId, child, anchor, preset, noun } = input;
  // One ask per (parent, key) for the version being asked about (its anchor run): a live ask is found, and so is one a person already answered (a hold stays held,
  // it is not asked again every pass). An ask on an older version's run, or one that was withdrawn, does not stop a new one.
  const open = await client.query(
    `SELECT 1 FROM decision_asks WHERE account_id = $1::uuid AND work_item_id = $2::uuid AND decision_type = 'launch_sub_item' AND sub_item_key = $3::text
        AND state IN ('open', 'overdue', 'answered') AND run_id = $4::uuid LIMIT 1`,
    [accountId, parentId, child.planned_pr_key, anchor]);
  if (open.rows.length > 0) return { outcome: 'asked' };
  const cls = catalogueClassOf('launch_sub_item');
  if (cls === null || cls === 'automated_with_monitoring') return { outcome: 'not_ready' };
  const title = (cleanWorkItemTitle(child.title) ?? child.planned_pr_key).replace(/^Follow-up: /, '');
  const rationale = sanitize(`Start ${noun}: ${title}? Your setting asks before a ${noun} starts. Nothing starts until you answer: start it, or hold it.`);
  const askId = await raiseAskMarked(client, {
    class: cls, decisionType: 'launch_sub_item', workItemId: parentId, runId: anchor,
    // The answer path is the sub-item one (answerAsk starts on `FIX_ASK_START`), so the option ids are shared with the fix rounds; only the words differ.
    options: [{ id: FIX_ASK_START, label: CHILD_ASK_START_LABEL }, { id: FIX_ASK_HOLD, label: CHILD_ASK_HOLD_LABEL }],
    proposed: FIX_ASK_START, rationale, quotedInputs: [{ trust: 'untrusted', storedBody: rationale }], preset,
  });
  if (!(await keySubItemAsk(client, askId, child.planned_pr_key))) throw new Error('childLaunch: the new ask could not be keyed');
  return { outcome: 'asked' };
}
