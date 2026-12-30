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

/** `unreadable`: what was written there and is no claim. It is never nothing: the tester meant to leave something out, so it counts as not accepted. */
export function readPartClaims(envelope: Record<string, unknown> | null): { claims: PartClaim[]; unreadable: number } {
  const raw = envelope !== null && typeof envelope === 'object' && Object.hasOwn(envelope, LEFT_TO_PARTS_KEY) ? envelope[LEFT_TO_PARTS_KEY] : undefined;
  if (raw === undefined || raw === null) return { claims: [], unreadable: 0 };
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

/** A kept claim as a plain code for the driver event: a part's key holds no `_`, so `-` can be written as one. */
export const partClaimCode = (c: PartClaim): string => `c${c.at}_${c.part.replace(/-/g, '_')}`;

/**
 * The card's sentence: what the newest tester run left to another part. Null where its record names nothing. A short review of a merge commit (keyed `delta:`)
 * looks at that commit only, so one that names nothing does not take away what the full review left; one that names something records it anew.
 */
export async function readLeftToPartsSentence(client: PoolClient, workItemId: string): Promise<string | null> {
  const { rows } = await client.query<{ reasons: string[]; envelope: Record<string, unknown> | null }>(
    `SELECT n.reasons, r.envelope FROM work_item_driver_events n JOIN agent_runs r ON r.id = n.run_id AND r.account_id = n.account_id
      WHERE n.work_item_id = $1::uuid AND n.kind = 'review_verdicts' AND n.code = '${LEFT_TO_PARTS_CODE}'
        AND NOT EXISTS (SELECT 1 FROM agent_runs x WHERE x.account_id = r.account_id AND x.work_item_id = r.work_item_id AND x.role = r.role AND x.status = 'succeeded' AND x.created_at > r.created_at
                          AND NOT EXISTS (SELECT 1 FROM agent_run_idempotency_keys k WHERE k.account_id = x.account_id AND k.run_id = x.id AND starts_with(k.idempotency_key, 'advance:' || x.work_item_id::text || ':delta:')))
      ORDER BY n.seq DESC LIMIT 1`, [workItemId]);
  const row = rows[0];
  if (row === undefined) return null;
  const { claims } = readPartClaims(row.envelope);
  const named = claims.filter((c) => row.reasons.includes(partClaimCode(c)));
  if (named.length === 0) return null;
  return `Left to other parts of this change: ${named.map((c) => `${c.criterion === null ? c.what : `criterion ${c.criterion}`} (part ${c.part})`).join('; ')}.`.slice(0, 1500);
}
