import type { PoolClient } from 'pg';
import { redactText } from '@fx/runtime/src/redact.js';
import { REVIEWER_ROLES, debaterStanding, isPassWord, namesDefect, passNotCountedSql, readProofs } from '../runActions/retryKind.js';
import { UNVERIFIABLE_WORD, readUnverifiable } from './unverifiable.js';
import { REVIEW_INCOMPLETE } from './reviewNote.js';

/**
 * What the reviewers of an item said, commit by commit, for the card: who asked for changes, their findings and what they say they did not check. The runs are read
 * as the merge gate reads them, by role and commit, so a continued or retried reviewer counts. Read from the stored envelopes on each read. Every text here was
 * written by a model that had read a customer's code: it is redacted (secrets and email addresses), stripped of invisible characters and cut, and is for showing as
 * plain text only. Nothing of it is posted anywhere.
 */
export const REVIEW_LIMITS = Object.freeze({ rounds: 5, findings: 10, findingChars: 300, summaryChars: 600, notCheckedChars: 400, rows: 60 });

export type ShownVerdict = 'pass' | 'unproven' | 'not-counted' | 'needs-fix' | 'fail' | 'unverifiable' | 'running' | 'none';
export interface ReviewerSaid {
  role: string;
  verdict: ShownVerdict;
  findings: string[];
  findings_more: number;
  /** Findings in a form that cannot be shown here. */
  findings_unshown: number;
  summary: string | null;
  not_checked: string | null;
  /** The criteria an `unverifiable` answer lists. */
  unverified: string[];
  /** An earlier run of this role on the same commit asked for changes and this one does not; `earlier_findings` is what it found. */
  earlier_asked_changes: boolean;
  earlier_findings: string[];
  earlier_findings_more: number;
  earlier_findings_unshown: number;
}
export interface ReviewRound {
  head: string;
  at: string;
  /** Those who did not pass come first. */
  reviewers: ReviewerSaid[];
}

const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}/g;
// Control, format (zero-width, bidirectional, soft hyphen, tags) and other characters that draw nothing; line breaks and tabs become spaces first.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

/** Redacted before it is cut, so a cut can never leave half of a token or an address behind. Empty or not a string: null. */
function shown(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const text = redactText(value.replace(/[\r\n\t]+/g, ' ').replace(HIDDEN, ''), []).replace(EMAIL, '[redacted]').trim();
  if (text === '') return null;
  // Never half of a character pair at the cut.
  return text.length > max ? `${text.slice(0, max - 1).replace(/[\ud800-\udbff]$/, '')}…` : text;
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const said = (o: Record<string, unknown>, ...keys: string[]): string => {
  const key = keys.find((k) => Object.hasOwn(o, k) && typeof o[k] === 'string' && (o[k] as string).trim() !== '');
  return key === undefined ? '' : (o[key] as string);
};

/** One finding as a line of text: a string as it is; an object as "file:line - message". Null: it cannot be shown. */
function line(finding: unknown): string | null {
  if (typeof finding === 'string') return finding;
  if (!isObject(finding)) return null;
  const message = said(finding, 'message', 'description', 'title', 'text', 'detail');
  if (message === '') return null;
  const file = said(finding, 'file', 'path');
  const at = Number.isInteger(finding.line) ? `:${finding.line as number}` : '';
  return file === '' ? message : `${file}${at} - ${message}`;
}

/** The findings in any form an envelope holds them: a list, one text or one object. Blank texts are no finding. Only the lines that are shown are cleaned. */
function findingsOf(raw: unknown): { any: boolean; findings: string[]; findings_more: number; findings_unshown: number } {
  const all = (Array.isArray(raw) ? raw : isObject(raw) && Object.keys(raw).length > 0 ? [raw] : typeof raw === 'string' ? [raw] : []).filter((f) => typeof f !== 'string' || f.trim() !== '');
  const lines = all.map(line).filter((l): l is string => l !== null);
  const first = lines.slice(0, REVIEW_LIMITS.findings);
  const findings = first.map((l) => shown(l, REVIEW_LIMITS.findingChars)).filter((l): l is string => l !== null);
  return {
    any: all.length > 0,
    findings,
    findings_more: Math.max(0, lines.length - REVIEW_LIMITS.findings),
    // A line that is nothing once cleaned cannot be shown either.
    findings_unshown: all.length - lines.length + (first.length - findings.length),
  };
}

const LIVE: readonly string[] = ['pending', 'running', 'paused'];
/** A pass: `unproven` is a debater that asked for changes and proved nothing, which holds nothing back. */
const passed = (v: ShownVerdict): boolean => v === 'pass' || v === 'unproven';
const askedForChanges = (v: ShownVerdict): boolean => v === 'needs-fix' || v === 'fail';

/**
 * A run's answer by the gate's rules (`runActions/retryKind.ts`): only a run that succeeded answers, with a verdict word or any finding; `pass` in any case with space
 * around it is a pass and no other word is, and a pass the platform marked as not counted (`notCounted`) is none; `unverifiable` with a finding that names a defect is
 * `needs-fix`; any reviewer's `unverifiable` is that even with no usable criterion listed, because the pipeline sends it to a person; a reviewer that could not run the tests said nothing unless it also reported findings, and then it rejects.
 */
function answer(role: string, status: string, stored: unknown, notCounted: boolean): ReviewerSaid {
  const envelope = status === 'succeeded' && isObject(stored) ? stored : {};
  // A proven debater finding is shown with its command and what it printed, a line each, cleaned and cut like any finding.
  const standing = debaterStanding(role, envelope);
  const { any, ...findings } = findingsOf(standing === 'proven' ? readProofs(envelope).flatMap((p) => [`${p.finding} (${p.severity.replace('_', ' ')})`, `Command: ${p.command}`, `Output: ${p.output}`]) : envelope.findings);
  const word = typeof envelope.verdict === 'string' ? envelope.verdict.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g, '') : String(envelope.verdict ?? '');
  const environment = envelope.environment_failure === true;
  const unfinished = word === REVIEW_INCOMPLETE;
  const criteria = word === UNVERIFIABLE_WORD || unfinished ? readUnverifiable(envelope.unverifiable) : [];
  const verdict: ShownVerdict = LIVE.includes(status) ? 'running'
    : unfinished ? 'unverifiable'
    : environment ? (any ? (word === 'needs-fix' ? 'needs-fix' : 'fail') : 'none')
    : word === '' && !any ? 'none'
    : standing === 'without_proof' ? (notCounted ? 'not-counted' : 'unproven')
    : isPassWord(word) ? (notCounted ? 'not-counted' : 'pass')
    : word === 'needs-fix' || (envelope.verdict === UNVERIFIABLE_WORD && namesDefect(envelope.findings)) ? 'needs-fix'
    : criteria.length > 0 || envelope.verdict === UNVERIFIABLE_WORD ? 'unverifiable'
    : 'fail';
  return {
    role,
    verdict,
    ...findings,
    summary: shown(envelope.summary, REVIEW_LIMITS.summaryChars),
    not_checked: shown(envelope.not_checked, REVIEW_LIMITS.notCheckedChars),
    unverified: criteria.map((c) => shown(c.reason === '' ? c.criterion : `${c.criterion} - ${c.reason}`, REVIEW_LIMITS.findingChars)).filter((c): c is string => c !== null),
    earlier_asked_changes: false,
    earlier_findings: [],
    earlier_findings_more: 0,
    earlier_findings_unshown: 0,
  };
}

type Row = { id: string; parent_run_id: string | null; head_sha: string; created_at: Date; role: string; status: string; envelope: unknown; not_counted: boolean; pipeline: boolean };

/**
 * A later `pass` reads as the rejection the merge gate holds against it (`build/mergeGate.ts`): one on the same line (a run and the runs made from it, same role and
 * head; a run the pipeline started begins a new line), or, from anywhere on that head, findings of a reviewer that could not run the tests.
 */
function showHeldPasses(rows: Row[], newest: Map<ReviewerSaid, Row>): void {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const root = (row: Row): Row => {
    const seen = new Set<Row>();
    for (let parent; !row.pipeline && !seen.has(row) && (parent = byId.get(row.parent_run_id!)) && parent.role === row.role && parent.head_sha === row.head_sha; row = parent) seen.add(row);
    return row;
  };
  for (const [said, row] of newest) {
    if (!passed(said.verdict)) continue;
    const held = rows
      .filter((r) => r.role === row.role && r.head_sha === row.head_sha && (root(r) === root(row) || (isObject(r.envelope) && (r.envelope.environment_failure === true || r.envelope.verdict === REVIEW_INCOMPLETE))))
      .map((r) => answer(r.role, r.status, r.envelope, false).verdict)
      .filter((v) => askedForChanges(v) || v === 'unverifiable');
    if (held.length > 0) said.verdict = held.includes('needs-fix') ? 'needs-fix' : held[0]!;
  }
}

/** The newest reviewed commits, newest first; on each, every role's newest run, marked (with its findings) when an earlier one there asked for changes and it does not. */
export async function readReviewRounds(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string): Promise<ReviewRound[]> {
  const { rows } = await client.query<Row>(
    `SELECT r.id, r.parent_run_id, r.head_sha, r.created_at, r.role, r.status, r.envelope, ${passNotCountedSql('r.id', 'r.account_id')} AS not_counted,
            EXISTS (SELECT 1 FROM agent_run_idempotency_keys k WHERE k.account_id = r.account_id AND k.run_id = r.id AND starts_with(k.idempotency_key, 'advance:')) AS pipeline
       FROM agent_runs r
      WHERE r.account_id = $1 AND r.work_item_id = $2 AND r.head_sha IS NOT NULL AND r.status <> 'refused_spend'
        AND r.role = ANY($4::text[])
      ORDER BY r.created_at DESC, r.id LIMIT $3::int`,
    [accountId, workItemId, REVIEW_LIMITS.rows, [...REVIEWER_ROLES]],
  );
  const rounds = new Map<string, { at: Date; roles: Map<string, ReviewerSaid> }>();
  const newestRows = new Map<ReviewerSaid, Row>();
  for (const row of rows) {
    let round = rounds.get(row.head_sha);
    if (!round) {
      if (rounds.size === REVIEW_LIMITS.rounds) continue;
      rounds.set(row.head_sha, (round = { at: row.created_at, roles: new Map() }));
    }
    const newest = round.roles.get(row.role);
    const run = answer(row.role, row.status, row.envelope, row.not_counted === true);
    if (!newest) {
      round.roles.set(row.role, run);
      newestRows.set(run, row);
    }
    else if (!newest.earlier_asked_changes && askedForChanges(run.verdict) && !askedForChanges(newest.verdict)) {
      newest.earlier_asked_changes = true;
      newest.earlier_findings = run.findings;
      newest.earlier_findings_more = run.findings_more;
      newest.earlier_findings_unshown = run.findings_unshown;
    }
  }
  showHeldPasses(rows, newestRows);
  return [...rounds].map(([head, r]) => ({ head, at: r.at.toISOString(), reviewers: [...r.roles.values()].sort((a, b) => Number(passed(a.verdict)) - Number(passed(b.verdict)) || a.role.localeCompare(b.role)) }));
}
