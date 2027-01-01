/**
 * What a planned part's reviewers and fix rounds are told about it, and what the acceptance tester may leave to another part.
 *
 * A part is one planned PR of a parent's Spec, and the Spec it is judged against is the whole change's. Without this a reviewer fails a part for work another part
 * is planned to do, and the repair round builds it. The tester names such a criterion in `left_to_parts`; the claim counts only where code finds the named part
 * among the parent's parts, not this one, and not merged. Any other claim is an ordinary finding, so no text can talk a criterion away.
 *
 * Merged means merged into the default branch, read from the database's own transitions.
 */
import type { PoolClient } from 'pg';
import { originKeySql } from '../runActions/retryKind.js';
import { BASE_SYNCED } from './baseSync.js';
import { recordDriverEvent } from './driverEvents.js';
import { cleanWorkItemTitle } from './title.js';

/** `closed`: the part's work ended without reaching the default branch. */
export type PartState = 'merged' | 'open' | 'waiting' | 'closed';
export interface OtherPart {
  key: string;
  /** As stored in the parent's Spec: untrusted, only ever fenced. */
  title: unknown;
  state: PartState;
}
export interface PartContext {
  key: string;
  title: unknown;
  others: OtherPart[];
}

export const LEFT_TO_PARTS_KEY = 'left_to_parts';
export const LEFT_TO_PARTS_CODE = 'left_to_parts';
/** A tester's pass turned into needs-fix for a claim that does not count: the merge gate reads the run so (mergeGate.ts). */
export const PART_CLAIM_REJECTED_CODE = 'part_claim_rejected';
export const MAX_PART_CLAIMS = 20;
const MAX_CLAIM_CHARS = 400;

/** A part's siblings and how each stands, `asOf` a moment (a run's start: a part merged since was still unmerged when the run was told). Null for any item that is not a planned part. */
export async function readPartContext(client: PoolClient, accountId: string, workItemId: string, asOf: Date | null = null): Promise<PartContext | null> {
  const me = (await client.query<{ parent_id: string; key: string }>(
    `SELECT parent_id, planned_pr_key AS key FROM work_items
      WHERE account_id = $1::uuid AND id = $2::uuid AND parent_id IS NOT NULL AND planned_pr_key IS NOT NULL AND follow_up_id IS NULL`, [accountId, workItemId])).rows[0];
  if (me === undefined) return null;
  const planned = (await client.query<{ key: string; title: unknown }>(
    `SELECT e ->> 'key' AS key, e -> 'title' AS title
       FROM (SELECT v.frontmatter FROM work_item_approvals a JOIN spec_versions v ON v.account_id = a.account_id AND v.id = a.spec_version_id
              WHERE a.account_id = $1::uuid AND a.work_item_id = $2::uuid ORDER BY a.created_at DESC, a.id DESC LIMIT 1) s,
            jsonb_array_elements(CASE WHEN jsonb_typeof(s.frontmatter -> 'planned_prs') = 'array' THEN s.frontmatter -> 'planned_prs' ELSE '[]'::jsonb END) e`, [accountId, me.parent_id])).rows;
  const children = (await client.query<{ key: string; stage: string; merged_at: Date | null; into_default: boolean | null }>(
    `SELECT c.planned_pr_key AS key, c.stage, m.at AS merged_at, m.into_default
       FROM work_items c
       LEFT JOIN LATERAL (SELECT t.created_at AS at, t.merged_into_default AS into_default FROM work_item_transitions t
                           WHERE t.account_id = c.account_id AND t.work_item_id = c.id AND t.to_stage = 'merged' ORDER BY t.created_at DESC, t.id DESC LIMIT 1) m ON true
      WHERE c.account_id = $1::uuid AND c.parent_id = $2::uuid AND c.planned_pr_key IS NOT NULL AND c.follow_up_id IS NULL`, [accountId, me.parent_id])).rows;
  const stateOf = (key: string): PartState => {
    const items = children.filter((c) => c.key === key);
    if (items.length === 0) return 'waiting';
    const merged = (c: (typeof items)[number]): boolean => c.stage !== 'closed_unmerged' && c.into_default === true && c.merged_at !== null && (asOf === null || c.merged_at <= asOf);
    if (items.some(merged)) return 'merged';
    // Merged after `asOf` counts as still open then.
    const ended = (c: (typeof items)[number]): boolean => ['closed', 'closed_unmerged', 'merged'].includes(c.stage) && !(c.into_default === true && c.stage !== 'closed_unmerged');
    return items.every(ended) ? 'closed' : 'open';
  };
  return { key: me.key, title: planned.find((p) => p.key === me.key)?.title, others:planned.filter((p) => p.key !== me.key).map((p) => ({ key: p.key, title: p.title, state: stateOf(p.key) })) };
}

/** The parts still to be built: the only ones a criterion can be left to. A part closed without a merge is built by nobody. None left means this part closes the change. */
export const pendingParts = (ctx: PartContext): OtherPart[] => ctx.others.filter((p) => p.state === 'open' || p.state === 'waiting');

export interface PartClaim {
  /** Its place in the envelope's list: what the stored record names. */
  at: number;
  part: string;
  /** The Spec's criterion number, where the tester gave one. */
  criterion: number | null;
  what: string;
}

/** The ways of writing that nothing is left out, and no others: absent, the word `none`, an empty text, an empty object. */
const saysNothing = (raw: unknown): boolean =>
  raw === undefined || raw === null || (typeof raw === 'string' && ['', 'none'].includes(raw.trim().toLowerCase())) ||
  (typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).length === 0);

/** `unreadable`: what was written there and is no claim. It is never nothing: the tester meant to leave something out, so it counts as not accepted. */
export function readPartClaims(envelope: Record<string, unknown> | null): { claims: PartClaim[]; unreadable: number } {
  const raw = envelope !== null && typeof envelope === 'object' && Object.hasOwn(envelope, LEFT_TO_PARTS_KEY) ? envelope[LEFT_TO_PARTS_KEY] : undefined;
  if (saysNothing(raw)) return { claims: [], unreadable: 0 };
  if (!Array.isArray(raw)) return { claims: [], unreadable: 1 };
  const claims: PartClaim[] = [];
  let unreadable = Math.max(0, raw.length - MAX_PART_CLAIMS);
  for (const [at, entry] of raw.slice(0, MAX_PART_CLAIMS).entries()) {
    const e = entry !== null && typeof entry === 'object' && !Array.isArray(entry) ? (entry as Record<string, unknown>) : null;
    const n = e !== null && Object.hasOwn(e, 'criterion') ? e.criterion : null;
    const criterion = typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n < 1000 ? n : null;
    // The card shows this text where no number was given: invisible and direction-changing characters are taken out.
    const what = e !== null && Object.hasOwn(e, 'what') && typeof e.what === 'string' ? (cleanWorkItemTitle(e.what.slice(0, MAX_CLAIM_CHARS)) ?? '') : '';
    if (e === null || (criterion === null && what === '')) {
      unreadable += 1;
      continue;
    }
    claims.push({ at, part: typeof e.part === 'string' ? e.part : '', criterion, what });
  }
  return { claims, unreadable };
}

export const UNREADABLE_CLAIM_FINDING = `An entry under \`${LEFT_TO_PARTS_KEY}\` could not be read, so nothing is left to another part by it: the criterion it meant counts here.`;

export interface JudgedClaims {
  kept: PartClaim[];
  /** Claims that name no other part still to be built, and entries that cannot be read, as the findings they are. */
  rejected: string[];
}

export function judgePartClaims(read: ReturnType<typeof readPartClaims>, ctx: PartContext): JudgedClaims {
  const pending = new Set(pendingParts(ctx).map((p) => p.key));
  const kept = read.claims.filter((c) => pending.has(c.part));
  const rejected = read.claims.filter((c) => !pending.has(c.part)).map((c) => [c.criterion === null ? '' : `Criterion ${c.criterion} is not met.`, c.what].filter((s) => s !== '').join(' '));
  if (read.unreadable > 0) rejected.push(UNREADABLE_CLAIM_FINDING);
  return { kept, rejected };
}

/** The tester run's claims, judged as the run was told. Null where the item is not a planned part or the run made none. */
export async function judgeRunPartClaims(client: PoolClient, accountId: string, workItemId: string, runId: string): Promise<JudgedClaims | null> {
  const run = (await client.query<{ envelope: Record<string, unknown> | null; created_at: Date }>(
    "SELECT envelope, created_at FROM agent_runs WHERE account_id = $1::uuid AND id = $2::uuid AND work_item_id = $3::uuid AND role = 'acceptance-tester' AND status = 'succeeded'", [accountId, runId, workItemId])).rows[0];
  if (run === undefined) return null;
  const read = readPartClaims(run.envelope);
  if (read.claims.length === 0 && read.unreadable === 0) return null;
  const ctx = await readPartContext(client, accountId, workItemId, run.created_at);
  return ctx === null ? null : judgePartClaims(read, ctx);
}

/**
 * Judges a tester run's claims and records the outcome for the head it reviewed: the one path of the full review and the short review of a merge commit. A claim
 * that is not accepted marks the run, so the merge gate reads it as needs-fix whatever word it wrote; accepted ones are kept for the card and for later.
 */
export async function settlePartClaims(client: PoolClient, accountId: string, at: { workItemId: string; runId: string; headSha: string; prNumber: number; round?: number }): Promise<JudgedClaims | null> {
  const judged = await judgeRunPartClaims(client, accountId, at.workItemId, at.runId);
  if (judged === null) return null;
  const event = (code: string, reasons: string[]) =>
    recordDriverEvent(client, accountId, { workItemId: at.workItemId, kind: 'review_verdicts', code, dedupeKey: `${code}:${at.headSha}:${at.runId}`, reasons, headSha: at.headSha, prNumber: at.prNumber, ...(at.round === undefined ? {} : { round: at.round }), runId: at.runId });
  if (judged.rejected.length > 0) await event(PART_CLAIM_REJECTED_CODE, []);
  if (judged.kept.length > 0) await event(LEFT_TO_PARTS_CODE, judged.kept.map(partClaimCode));
  return judged;
}

/** A short review of a merge commit (keyed `delta:`) looks at that commit only, and so does a run that goes on with a cut-off one. `r`: the alias of the run. */
const shortReviewSql = (r: string): string => `COALESCE(starts_with(${originKeySql(`${r}.id`)}, 'advance:' || ${r}.work_item_id::text || ':delta:'), false)`;

/**
 * What this item's passes still leave to other parts: the accepted claims of its newest full acceptance review and of every short review since. A short review looks
 * at one merge commit, so what it does not name again stands; a newer full review replaces it all.
 */
export async function readOpenLeftClaims(client: PoolClient, workItemId: string): Promise<PartClaim[]> {
  const { rows } = await client.query<{ reasons: string[]; envelope: Record<string, unknown> | null }>(
    `SELECT n.reasons, r.envelope FROM work_item_driver_events n JOIN agent_runs r ON r.id = n.run_id AND r.account_id = n.account_id
      WHERE n.work_item_id = $1::uuid AND n.kind = 'review_verdicts' AND n.code = '${LEFT_TO_PARTS_CODE}'
        AND r.created_at >= COALESCE((SELECT max(x.created_at) FROM agent_runs x WHERE x.account_id = r.account_id AND x.work_item_id = r.work_item_id AND x.role = r.role
                                       AND x.status = 'succeeded' AND NOT ${shortReviewSql('x')}), '-infinity'::timestamptz)
      ORDER BY n.seq`, [workItemId]);
  const open = new Map<string, PartClaim>();
  for (const row of rows) {
    for (const c of readPartClaims(row.envelope).claims) if (row.reasons.includes(partClaimCode(c))) open.set(`${c.part} ${c.criterion ?? c.what}`, c);
  }
  return [...open.values()];
}

/**
 * Whether a part still owes a look before it merges, against the parts as they stand now. It does where something it leaves open names a part that has merged since,
 * and the last part does where anything was left to a part anywhere in the change. `needed`: no full acceptance review was started since the last other part merged
 * or closed and since the builder last ran, or the newest run claims what is not accepted. A look stays good on a later head (the base merged in) while the parts stand
 * as they did. `closed_part`: a named part ended
 * without a merge. `mutual`: a named part that is still open leaves something to this one (directly or through others), so neither would be looked at.
 * `ahead`: a named part has passed review or is set to merge, and is not merged yet: it could merge either side of this one, and nobody would look at what was
 * left to it. No look is asked for until it has merged; a person can still merge by hand. `none` otherwise. It only ever adds a hold.
 */
export type ClosingState = 'none' | 'needed' | 'closed_part' | 'mutual' | 'ahead';

/** The states a merge already handed to GitHub is taken back for. `ahead` only holds: the other part passing is no reason to pull one that was armed first. */
export const closingTakesBack = (state: ClosingState): boolean => state === 'needed' || state === 'closed_part' || state === 'mutual';

/** How a part that has passed, and is not merged, stands. */
export type PassedState = 'needs_you' | 'stopped' | 'queued' | 'passed';

export interface Closing {
  state: ClosingState;
  /** What is left and to which part, for the card: the point (empty where no record of it can be read) and how that part stands. */
  left: Array<{ part: string; point: string; partState: PartState | PassedState | 'this' }>;
  /** Where a look is owed: the parts it is about, whose merged work the reviewed head has to hold. */
  parts?: string[];
}

/** How a part's item stands on the way to merging. Null: not passed and not set to merge. A part in GitHub's queue counts whatever its stage says. */
async function passedState(client: PoolClient, accountId: string, workItemId: string): Promise<PassedState | null> {
  const row = (await client.query<{ stage: string; halted: boolean; kind: string | null; code: string | null }>(
    `SELECT w.stage, w.halted_at IS NOT NULL AS halted, f.kind, f.code FROM work_items w
       LEFT JOIN LATERAL (SELECT e.kind, e.code FROM work_item_driver_events e WHERE e.account_id = w.account_id AND e.work_item_id = w.id
                             AND e.kind IN ('merge_gate', 'merge_enqueued', 'merge_dequeued') ORDER BY e.seq DESC LIMIT 1) f ON true
      WHERE w.account_id = $1::uuid AND w.id = $2::uuid AND w.stage NOT IN ('merged', 'closed', 'closed_unmerged')`, [accountId, workItemId])).rows[0];
  if (row === undefined) return null;
  const armed = row.kind === 'merge_enqueued' || (row.kind === 'merge_gate' && ['merge_enqueued', 'merge_delegated', 'merged'].includes(row.code ?? ''));
  if (row.stage !== 'review_passed' && !armed) return null;
  if (row.halted) return 'stopped';
  if (armed) return 'queued';
  return row.kind === null ? 'passed' : 'needs_you';
}

const pointOf = (c: PartClaim): string => (c.criterion === null ? c.what : `criterion ${c.criterion}`);

export async function readClosing(client: PoolClient, accountId: string, workItemId: string): Promise<Closing> {
  const nothing: Closing = { state: 'none', left: [] };
  const ctx = await readPartContext(client, accountId, workItemId);
  if (ctx === null) return nothing;
  // Judged here too, read-only, so that a run no round has recorded cannot pass the gate.
  const newest = (await client.query<{ id: string }>(
    "SELECT id FROM agent_runs WHERE account_id = $1::uuid AND work_item_id = $2::uuid AND role = 'acceptance-tester' AND status = 'succeeded' ORDER BY created_at DESC, id DESC LIMIT 1", [accountId, workItemId])).rows[0];
  const judged = newest === undefined ? null : await judgeRunPartClaims(client, accountId, workItemId, newest.id);
  const claims = [...(await readOpenLeftClaims(client, workItemId)), ...(judged?.kept ?? [])];
  const own = claims.map((c) => c.part);
  // Every part's work item, by key, to read what an open one leaves in turn.
  const items = (await client.query<{ id: string; key: string }>(
    `SELECT c.id, c.planned_pr_key AS key FROM work_items c JOIN work_items me ON me.account_id = c.account_id AND me.parent_id = c.parent_id
      WHERE me.account_id = $1::uuid AND me.id = $2::uuid AND c.planned_pr_key IS NOT NULL AND c.follow_up_id IS NULL`, [accountId, workItemId])).rows;
  if (pendingParts(ctx).length === 0) {
    // The last part: whatever any part ever left, repeated by a later review or not.
    const { rows } = await client.query<{ reasons: string[]; envelope: Record<string, unknown> | null }>(
      `SELECT n.reasons, r.envelope FROM work_item_driver_events n LEFT JOIN agent_runs r ON r.account_id = n.account_id AND r.id = n.run_id
        WHERE n.account_id = $1::uuid AND n.work_item_id = ANY($2::uuid[]) AND n.kind = 'review_verdicts' AND n.code = '${LEFT_TO_PARTS_CODE}' ORDER BY n.seq`,
      [accountId, items.map((i) => i.id)]);
    for (const row of rows) {
      const said = readPartClaims(row.envelope).claims;
      for (const code of row.reasons) {
        const claim = said.find((c) => partClaimCode(c) === code);
        claims.push(claim ?? { at: 0, part: code.slice(code.indexOf('_') + 1).replace(/_/g, '-'), criterion: null, what: '' });
      }
    }
  }
  // `this`: left to this part itself by another one.
  const stateOf = new Map<string, PartState | PassedState | 'this'>([...ctx.others.map((p) => [p.key, p.state] as const), [ctx.key, 'this']]);
  const left = new Map<string, Closing['left'][number]>();
  for (const c of claims) {
    const partState = stateOf.get(c.part);
    if (partState !== undefined) left.set(`${c.part} ${pointOf(c)}`, { part: c.part, point: pointOf(c), partState });
  }
  const all = [...left.values()];
  if (all.some((l) => l.partState === 'closed')) return { state: 'closed_part', left: all.filter((l) => l.partState === 'closed') };
  // Follow what the open parts named here leave, and what those leave: a way back to this part means each waits for the other to merge.
  const back: Closing['left'] = [];
  for (const l of all.filter((x) => x.partState === 'open')) {
    const seen = new Set<string>();
    const queue = [l.part];
    while (queue.length > 0 && !seen.has(ctx.key)) {
      const key = queue.shift()!;
      if (seen.has(key)) continue;
      seen.add(key);
      for (const item of items.filter((i) => i.key === key && stateOf.get(key) === 'open')) {
        for (const c of await readOpenLeftClaims(client, item.id)) {
          if (c.part === ctx.key) seen.add(ctx.key);
          else queue.push(c.part);
        }
      }
    }
    if (seen.has(ctx.key)) back.push(l);
  }
  if (back.length > 0) return { state: 'mutual', left: back };
  // What holds where no look is owed: a named part that has passed or is set to merge, and is not recorded as merged.
  const ahead = async (): Promise<Closing> => {
    const waits: Closing['left'] = [];
    for (const l of all.filter((x) => x.partState === 'open')) {
      for (const item of items.filter((i) => i.key === l.part)) {
        const passed = await passedState(client, accountId, item.id);
        if (passed !== null) waits.push({ ...l, partState: passed });
      }
    }
    return waits.length > 0 ? { state: 'ahead', left: waits } : nothing;
  };
  const unaccepted = (judged?.rejected.length ?? 0) > 0;
  const lastPart = pendingParts(ctx).length === 0 && all.length > 0;
  if (!unaccepted && !lastPart && !ctx.others.some((p) => p.state === 'merged' && own.includes(p.key))) return ahead();
  // Every other part something is left to; for the last part, which is looked at as the whole change, every merged one as well.
  const parts = [...new Set([...all.filter((l) => l.partState !== 'this').map((l) => l.part), ...(lastPart ? ctx.others.filter((p) => p.state === 'merged').map((p) => p.key) : [])])].sort();
  if (!unaccepted) {
    // THE RULE: an owed look is cleared only by a passed acceptance review whose reviewed head is recorded as holding every named part's merged work
    // (`recordPartsContained`). It is about those commits and that head, not about when anything happened or how far the base has moved since. Whatever started
    // a review, one of a head without that record clears nothing, so the merge gate goes on refusing. A short review is not that look either.
    const looked = await client.query(
      `SELECT 1 FROM agent_runs r
        WHERE r.account_id = $1::uuid AND r.work_item_id = $2::uuid AND r.role = 'acceptance-tester' AND r.status = 'succeeded' AND r.envelope ->> 'verdict' = 'pass'
          AND EXISTS (SELECT 1 FROM work_item_driver_events h WHERE h.account_id = r.account_id AND h.work_item_id = r.work_item_id AND h.kind = 'platform_check'
                        AND h.code = '${PARTS_CONTAINED_CODE}' AND h.head_sha = r.head_sha AND h.reasons @> $3::text[])
          -- Nor does it cover code the builder wrote after it (a fix or conflict round): only a merge of the base leaves it standing.
          AND r.created_at >= COALESCE((SELECT max(e.created_at) FROM agent_runs e WHERE e.account_id = r.account_id AND e.work_item_id = r.work_item_id AND e.role = 'executor'), '-infinity'::timestamptz)
          AND NOT ${shortReviewSql('r')}
        LIMIT 1`, [accountId, workItemId, parts.map(namedCode)]);
    if (looked.rows.length > 0) return ahead();
  }
  return { state: 'needed', left: all, parts };
}

export const readClosingState = async (client: PoolClient, accountId: string, workItemId: string): Promise<ClosingState> => (await readClosing(client, accountId, workItemId)).state;

/** The stage-waiting code of the wake that starts a held part again once everything it left something to has merged. */
export const PART_LOOK_CODE = 'parts_merged';

/** The last look is owed and nothing it was left to is still to come: with several named parts, only after the last of them. */
export async function readLookDue(client: PoolClient, accountId: string, workItemId: string): Promise<boolean> {
  const { state, left } = await readClosing(client, accountId, workItemId);
  return state === 'needed' && left.every((l) => l.partState === 'merged' || l.partState === 'this');
}

const PARTS_CONTAINED_CODE = 'parts_contained';
/** A part's key as a reason code of the record. */
const namedCode = (key: string): string => `part_${key.replace(/-/g, '_')}`;

/**
 * The merged parts a due look is about, and the pull request each one merged. `pulls` is null where there is nothing to ask about (none is named, or one has no
 * pull request on record). Null where no look is due. Read this before asking about a head, and record exactly these keys: a part that merges meanwhile is then
 * not claimed for that head.
 */
export async function readNamedParts(client: PoolClient, accountId: string, workItemId: string): Promise<{ keys: string[]; pulls: number[] | null } | null> {
  const { state, left, parts: keys = [] } = await readClosing(client, accountId, workItemId);
  if (state !== 'needed' || !left.every((l) => l.partState === 'merged' || l.partState === 'this')) return null;
  const { rows } = await client.query<{ key: string; pr: number | null }>(
    `SELECT s.planned_pr_key AS key,
            (SELECT e.pr_number FROM work_item_driver_events e WHERE e.account_id = s.account_id AND e.work_item_id = s.id AND e.pr_number IS NOT NULL ORDER BY e.seq DESC LIMIT 1) AS pr
       FROM work_items s JOIN work_items me ON me.account_id = s.account_id AND me.parent_id = s.parent_id AND me.id <> s.id
      WHERE me.account_id = $1::uuid AND me.id = $2::uuid AND s.follow_up_id IS NULL AND s.stage = 'merged' AND s.planned_pr_key = ANY($3::text[])`, [accountId, workItemId, keys]);
  const pulls = rows.flatMap((r) => (r.pr === null ? [] : [r.pr]));
  const all = keys.length > 0 && pulls.length === rows.length && keys.every((k) => rows.some((r) => r.key === k));
  return { keys, pulls: all ? [...new Set(pulls)] : null };
}

/** Records that `headSha` of the item's branch holds the merged work of the parts `keys`. Call it only where the platform has just established that of this head. */
export async function recordPartsContained(client: PoolClient, accountId: string, workItemId: string, headSha: string, prNumber: number, keys: readonly string[]): Promise<void> {
  await recordDriverEvent(client, accountId, { workItemId, kind: 'platform_check', code: PARTS_CONTAINED_CODE, reasons: keys.map(namedCode).slice(0, 20), dedupeKey: `${PARTS_CONTAINED_CODE}:${headSha}:${keys.join(',')}`.slice(0, 200), headSha, prNumber });
}

/** A paired repository: the public pull request shows a private head that is recorded as holding every named part's work, `headSha` where one is given. */
export async function readPublishedWithParts(client: PoolClient, accountId: string, workItemId: string, headSha: string | null = null): Promise<boolean> {
  const { parts = [] } = await readClosing(client, accountId, workItemId);
  const { rows } = await client.query(
    `SELECT 1 FROM plane_pushes p JOIN work_item_driver_events h ON h.account_id = p.account_id AND h.work_item_id = p.work_item_id AND h.kind = 'platform_check' AND h.code = '${PARTS_CONTAINED_CODE}' AND h.head_sha = p.source_head
      WHERE p.account_id = $1::uuid AND p.work_item_id = $2::uuid AND p.state = 'pr_opened' AND ($3::text IS NULL OR p.source_head = $3) AND h.reasons @> $4::text[] LIMIT 1`, [accountId, workItemId, headSha, parts.map(namedCode)]);
  return rows.length > 0;
}

/**
 * What is left for a head that holds the parts and has no look yet, from the records, so it is the same whatever started the run. `look`: the platform's own merge
 * of the base into a head, where an earlier head had passed, so one acceptance review is what is left. `held`: this very head has passed and that pass does not
 * count (a short review, or the builder ran after it), so a person merges. `review`: any other head is reviewed in full.
 */
export async function readContainedNext(client: PoolClient, accountId: string, workItemId: string, headSha: string): Promise<'look' | 'held' | 'review'> {
  const passed = `SELECT 1 FROM agent_runs r WHERE r.account_id = $1::uuid AND r.work_item_id = $2::uuid AND r.role = 'acceptance-tester' AND r.status = 'succeeded' AND r.envelope ->> 'verdict' = 'pass'`;
  if ((await client.query(`${passed} AND r.head_sha = $3 LIMIT 1`, [accountId, workItemId, headSha])).rows.length > 0) return 'held';
  const merged = await client.query(
    `SELECT 1 FROM work_item_driver_events m WHERE m.account_id = $1::uuid AND m.work_item_id = $2::uuid AND m.kind = 'pr_head_pushed' AND m.code = '${BASE_SYNCED}' AND m.head_sha = $3
        AND EXISTS (${passed}) LIMIT 1`, [accountId, workItemId, headSha]);
  return merged.rows.length > 0 ? 'look' : 'review';
}

/**
 * The other merged parts of a paired item's change, each with what was published for it to the public repository, and whether the private repository is recorded as
 * holding that merged work (`plane_pushes.private_arrived_at`). Empty for any other item.
 */
export async function readMergedParts(client: PoolClient, accountId: string, workItemId: string): Promise<Array<{ key: string; pushId: string; codeRepo: string; tip: string; head: string; prNumber: number; arrived: boolean }>> {
  const { rows } = await client.query<{ key: string; pushId: string; codeRepo: string; tip: string; head: string; prNumber: number; arrived: boolean }>(
    `SELECT s.planned_pr_key AS key, p.id AS "pushId", p.code_repo AS "codeRepo", p.tip_sha AS tip, p.head_sha AS head, p.pr_number AS "prNumber", p.private_arrived_at IS NOT NULL AS arrived
       FROM work_items me
       JOIN work_items s ON s.account_id = me.account_id AND s.parent_id = me.parent_id AND s.id <> me.id AND s.stage = 'merged' AND s.planned_pr_key IS NOT NULL AND s.follow_up_id IS NULL
       JOIN plane_pushes p ON p.account_id = s.account_id AND p.work_item_id = s.id AND p.pr_number IS NOT NULL AND p.head_sha IS NOT NULL AND p.tip_sha IS NOT NULL AND p.state NOT IN ('pr_closed', 'scope_refused')
       JOIN repo_pairing g ON g.account_id = p.account_id AND g.repo_id = p.repo_id AND lower(g.code_repo) = lower(p.code_repo)
      WHERE me.account_id = $1::uuid AND me.id = $2::uuid AND me.repo_id = p.repo_id
      ORDER BY p.updated_at, p.id`, [accountId, workItemId]);
  return rows;
}

const PART_STANDS: Record<PartState | PassedState | 'this', string> = { this:'which is this one', merged: 'which has merged since', closed: 'which was closed without being merged', open: 'which is not merged yet', waiting: 'which is not built yet', needs_you: 'which needs you', stopped: 'which is stopped', queued: 'which is set to merge', passed: 'which has passed review and is not merged yet' };

/** The card's sentence where the merge is held for what was left to a part: each point and the part, and how that part stands. Null where nothing holds it. */
export async function readClosingSentence(client: PoolClient, accountId: string, workItemId: string): Promise<string | null> {
  const live = await client.query("SELECT 1 FROM work_items WHERE account_id = $1::uuid AND id = $2::uuid AND stage NOT IN ('merged', 'closed', 'closed_unmerged')", [accountId, workItemId]);
  if (live.rows.length === 0) return null;
  const { state, left } = await readClosing(client, accountId, workItemId);
  if (state === 'none') return null;
  if (state === 'ahead') {
    // Said once this item has passed: before that there is nothing that waits. Nor where it is set to merge already: it will not wait, and nothing says so.
    const mine = await passedState(client, accountId, workItemId);
    if (mine === null || mine === 'queued') return null;
    const waits = left.map((l) => `part ${l.part}, ${PART_STANDS[l.partState]} (${l.point === '' ? 'something' : l.point} is left to it)`);
    return `Waits for ${waits.join('; ')}. You can still merge this one by hand.`.slice(0, 1500);
  }
  // A paired repository: the look waits until the private repository holds what merged in the public one (only a cloud build is taken on by itself).
  if (state === 'needed') {
    const cloud = await client.query("SELECT 1 FROM agent_runs WHERE account_id = $1::uuid AND work_item_id = $2::uuid AND role = 'executor' AND status = 'succeeded' AND execution_mode = 'sandbox' LIMIT 1", [accountId, workItemId]);
    const away = cloud.rows.length === 0 ? [] : [...new Set((await readMergedParts(client, accountId, workItemId)).filter((p) => !p.arrived).map((p) => p.key))];
    if (away.length > 0) return `Waits for part ${away.join(' and part ')}, merged in the public repository, to reach the private repository. Then it is looked at again by itself.`.slice(0, 1500);
  }
  // Not said while the look itself is running (a review of a head that holds the parts): nobody has to merge by hand yet.
  if (state === 'needed') {
    const looking = await client.query(
      `SELECT 1 FROM agent_runs r JOIN work_item_driver_events h ON h.account_id = r.account_id AND h.work_item_id = r.work_item_id AND h.kind = 'platform_check' AND h.code = '${PARTS_CONTAINED_CODE}' AND h.head_sha = r.head_sha
        WHERE r.account_id = $1::uuid AND r.work_item_id = $2::uuid AND r.role = 'acceptance-tester' AND r.status IN ('pending', 'running') LIMIT 1`, [accountId, workItemId]);
    if (looking.rows.length > 0) return null;
  }
  const named = left.map((l) => `${l.point === '' ? 'something' : l.point}, left to part ${l.part}, ${state === 'mutual' ? 'which is still open and leaves something to this part too' : PART_STANDS[l.partState]}`);
  // What a person can do, also after their own push: the button starts the review that can clear it.
  const next = state === 'needed' && left.every((l) => l.partState === 'merged' || l.partState === 'this') ? ' Merge it yourself, or ask for changes. After a push of your own, press Check the merge to have it reviewed.' : '';
  return `Not checked, so a person merges: ${named.length > 0 ? named.join('; ') : 'the newest acceptance review leaves something to a part that cannot take it'}.${next}`.slice(0, 1500);
}

/** A kept claim as a plain code for the driver event: a part's key holds no `_`, so `-` can be written as one. */
export const partClaimCode = (c: PartClaim): string => `c${c.at}_${c.part.replace(/-/g, '_')}`;

/** The card's sentence: everything this item still leaves to other parts. Null where that is nothing. */
export async function readLeftToPartsSentence(client: PoolClient, workItemId: string): Promise<string | null> {
  const named = await readOpenLeftClaims(client, workItemId);
  if (named.length === 0) return null;
  return `Left to other parts of this change: ${named.map((c) => `${c.criterion === null ? c.what : `criterion ${c.criterion}`} (part ${c.part})`).join('; ')}.`.slice(0, 1500);
}
