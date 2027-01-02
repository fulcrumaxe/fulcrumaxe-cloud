/**
 * A review that did not finish in its first run. The reviewer ends at its time warning with a checkpoint: what it found wrong, what is still open and what it checked. The second
 * (and last) run gets that note as data and answers it by name: each finding (F1, ...) stands unless refuted, and each open point (O1, ...) needs an answer. The STORED note counts
 * in full. What did not fit into the second run's prompt cannot be answered, so it counts as not answered: a finding stays, and an open point means nothing passes.
 * Pure: the runner keeps the note on the first run, the worker writes it into the second run's prompt, and the writer of the second run's verdict merges the two.
 */

export interface ReviewNote {
  findings: string[];
  open: string[];
  checked: string[];
  /** Findings and open points the note named beyond what is kept. Nothing can answer them. */
  unkept?: number;
}

export const MAX_NOTE_ENTRIES = 30;
export const MAX_NOTE_ENTRY_CHARS = 1000;
/** What leads a finding the second run did not refute. */
export const CARRIED_PREFIX = '(found by the first run) ';

const MAX_UNANSWERED_LISTED = 10;
const MAX_CHECKED_CHARS = 500;
const MAX_CRITERION_CHARS = 400;

const record = (v: unknown): Record<string, unknown> | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const NOTHING = /^(none|n\/a|-|no findings|no defects found)?\.?$/i;

function entries(v: unknown): string[] {
  const list = Array.isArray(v) ? v : typeof v === 'string' || record(v) !== null ? [v] : [];
  const out: string[] = [];
  for (const e of list) {
    const text = (typeof e === 'string' ? e : e === null || e === undefined ? '' : JSON.stringify(e)).trim();
    if (!NOTHING.test(text)) out.push(text.slice(0, MAX_NOTE_ENTRY_CHARS));
  }
  return out;
}

/** The note in a checkpoint answer (or a stored one), or null when it names nothing. */
export function readReviewNote(value: unknown): ReviewNote | null {
  const o = record(value);
  if (!o) return null;
  const findings = entries(o.findings);
  const open = entries(o.open);
  const checked = entries(o.checked).slice(0, MAX_NOTE_ENTRIES);
  // An `open` that is neither a list, a text nor an object names something that cannot be read: one point, not kept.
  const unread = o.open !== undefined && o.open !== null && !Array.isArray(o.open) && typeof o.open !== 'string' && record(o.open) === null ? 1 : 0;
  const unkept = Math.max(findings.length - MAX_NOTE_ENTRIES, 0) + Math.max(open.length - MAX_NOTE_ENTRIES, 0) + unread + (typeof o.unkept === 'number' && o.unkept > 0 ? o.unkept : 0);
  if (findings.length + open.length + checked.length + unkept === 0) return null;
  return { findings: findings.slice(0, MAX_NOTE_ENTRIES), open: open.slice(0, MAX_NOTE_ENTRIES), checked, ...(unkept > 0 ? { unkept } : {}) };
}

/** Whether the note holds anything a new run would have to answer: a finding, an open point, or one that was not kept. */
export const noteLeftOpen = (note: ReviewNote | null): boolean => note !== null && note.findings.length + note.open.length + (note.unkept ?? 0) > 0;

/** The notes of a chain of runs, oldest first, as one: the same entry is listed once, and the numbering is the same every time the same notes are joined. */
export function joinReviewNotes(notes: ReadonlyArray<ReviewNote>): ReviewNote | null {
  if (notes.length === 0) return null;
  const joined = (pick: (n: ReviewNote) => string[]): string[] => [...new Set(notes.flatMap(pick))];
  const unkept = notes.reduce((sum, n) => sum + (n.unkept ?? 0), 0);
  return { findings: joined((n) => n.findings), open: joined((n) => n.open), checked: joined((n) => n.checked), ...(unkept > 0 ? { unkept } : {}) };
}

export interface ReviewNotePart {
  /** `F<n>` or `O<n>`: the second run answers by this name. Null for the summary and what was checked. */
  id: string | null;
  /** The text this part adds to the rendered note, heading and separator included, so the parts joined with nothing between them are the note. */
  text: string;
}

/** The note as the second run reads it, in the order it is cut from the end: the open points (only an answer can clear them), then the findings, the summary and what was checked. */
export function reviewNoteParts(note: ReviewNote | null, summary: string | undefined): ReviewNotePart[] {
  const parts: ReviewNotePart[] = [];
  const section = (heading: string, items: ReadonlyArray<{ id: string | null; line: string }>): void => {
    // The prompt's cleaning takes line breaks out, so each piece also ends with a space.
    items.forEach((item, i) => parts.push({ id: item.id, text: `${i === 0 ? `${heading} \n` : ''}${item.line} \n` }));
  };
  if (note) section('Still open (each has a name):', note.open.map((t, i) => ({ id: `O${i + 1}`, line: `O${i + 1}: ${t}` })));
  if (note) section('Found wrong (each has a name):', note.findings.map((t, i) => ({ id: `F${i + 1}`, line: `F${i + 1}: ${t}` })));
  if (summary !== undefined && summary.trim() !== '') section("The first run's summary:", [{ id: null, line: summary.trim() }]);
  if (note) section('Already checked:', note.checked.map((t) => ({ id: null, line: `- ${t}` })));
  return parts;
}

/** The entries of `value` that name a shown point and that `takes` accepts, as name to what was said. A point with any entry that is not accepted is not answered, whatever its other entries say. */
const answers = (value: unknown, shown: ReadonlySet<string>, takes: (entry: Record<string, unknown>) => string | null): Map<string, string> => {
  const out = new Map<string, string>();
  const against = new Set<string>();
  for (const a of Array.isArray(value) ? value : []) {
    const o = record(a);
    const id = typeof o?.id === 'string' ? o.id.trim().toUpperCase() : '';
    if (!o || !shown.has(id)) continue;
    const said = takes(o)?.trim() ?? '';
    if (said === '') against.add(id);
    else out.set(id, said.slice(0, 300));
  }
  for (const id of against) out.delete(id);
  return out;
};

/**
 * The verdict of a continued review that left an open point of the first run's note without an explicit answer. It is its own outcome: not a pass, not a complaint
 * about the code and nothing a fix round acts on. Every reader takes it to a person, and no green check, other run or re-check of a merge stands in for it.
 */
export const REVIEW_INCOMPLETE = 'review_incomplete';

/** The `review_started` reason that names the Spec version a review was started on: a later review narrows only from one of the same version. */
export const reviewSpecCode = (version: number): string => `spec_v${version}`;

/**
 * D#6 R3b, safeguard (b), over `agent_runs` aliased `ar`: the row is a `runner_local` runner run whose runner is of this account, not revoked, and registered by
 * someone who holds owner or admin on the account right now. One definition: the merge gate counts by it, and so does what may narrow a later review.
 */
export const RUNNER_ADMIN_OK_SQL = `(ar.runtime = 'runner' AND ar.execution_mode = 'runner_local' AND ar.runner_id IS NOT NULL AND EXISTS (
         SELECT 1 FROM runners rn
           JOIN account_members am ON am.account_id = rn.account_id AND am.user_id = rn.registered_by AND am.role IN ('owner', 'admin')
          WHERE rn.account_id = ar.account_id AND rn.id = ar.runner_id AND rn.revoked_at IS NULL))`;

/**
 * The second run's answer with the first run's note taken into account. `shown` is the names that were in the second run's prompt: an answer to any other name is no answer.
 * An open point is answered only by `answered: [{"id":"O1","checked":true,"result":"..."}]`: the JSON `true`, never words, with a result that says something; the results are
 * shown in the summary, so that a person sees what was claimed. While one is not answered, the verdict stored is
 * `REVIEW_INCOMPLETE`, whatever word the run wrote. Otherwise a finding of the note counts unless refuted by name with a reason (`refuted: [{"id":"F1","reason":"..."}]`),
 * and while one counts the answer is `needs-fix` (`fail` stays `fail`). The summary begins with this run's own words and then says which part came from the first run.
 */
export function mergeReviewNote(envelope: Record<string, unknown>, note: ReviewNote, shown: ReadonlySet<string>, proven?: ReadonlySet<string>): Record<string, unknown> {
  const reasons = answers(envelope.refuted, shown, (e) => (typeof e.reason === 'string' && e.reason.trim() !== '' ? e.reason : null));
  const results = answers(envelope.answered, shown, (e) => (e.checked === true ? (typeof e.result === 'string' ? e.result : null) : null));
  const carried = note.findings.map((text, i) => ({ id: `F${i + 1}`, text })).filter((f) => !reasons.has(f.id));
  const refuted = note.findings.map((_, i) => `F${i + 1}`).filter((id) => reasons.has(id));
  const unanswered = note.open.map((text, i) => ({ id: `O${i + 1}`, text })).filter((o) => !results.has(o.id)).map((o) => `${o.id}: ${o.text}`);
  // `proven` is given for a reviewer whose findings count only with proof (the debater): the names it showed. A finding of the first run that it neither refuted nor showed
  // would otherwise come along without proof and read as a pass, so it counts as not answered and the review is held.
  if (proven !== undefined) unanswered.push(...carried.filter((f) => !(shown.has(f.id) && proven.has(f.id))).map((f) => `${f.id}: ${f.text}`));
  if (note.unkept !== undefined) unanswered.push(`${note.unkept} more point(s) of the first run's note were not kept`);
  const word = typeof envelope.verdict === 'string' ? envelope.verdict : '';
  const own = Array.isArray(envelope.findings) ? envelope.findings : typeof envelope.findings === 'string' ? [envelope.findings] : [];
  const checked = note.checked.join('; ');
  const lines = [
    `This run: ${typeof envelope.summary === 'string' && envelope.summary.trim() !== '' ? envelope.summary.trim() : 'no summary'}`,
    `From the first run's note: ${carried.length} finding(s) still count${carried.length > 0 ? ` (${carried.map((f) => f.id).join(', ')})` : ''}; ${refuted.length} refuted${refuted.length > 0 ? ` (${refuted.map((id) => `${id}: ${reasons.get(id)}`).join('; ')})` : ''}.`,
    ...(results.size > 0 ? [`Open points it says it checked: ${[...results].slice(0, MAX_UNANSWERED_LISTED).map(([id, said]) => `${id}: ${said}`).join('; ')}${results.size > MAX_UNANSWERED_LISTED ? `; and ${results.size - MAX_UNANSWERED_LISTED} more` : ''}.`] : []),
    ...(unanswered.length > 0 ? [`Open points without an answer: ${unanswered.slice(0, MAX_UNANSWERED_LISTED).join('; ')}${unanswered.length > MAX_UNANSWERED_LISTED ? `; and ${unanswered.length - MAX_UNANSWERED_LISTED} more` : ''}.`] : []),
    `Checked in the first run: ${checked === '' ? 'nothing listed' : checked.length > MAX_CHECKED_CHARS ? `${checked.slice(0, MAX_CHECKED_CHARS)}...` : checked}.`,
  ];
  const out: Record<string, unknown> = { ...envelope, summary: lines.join('\n') };
  const findings = carried.length > 0 ? { findings: [...carried.map((f) => CARRIED_PREFIX + f.text), ...own] } : {};
  if (unanswered.length === 0) return carried.length > 0 ? { ...out, ...findings, verdict: word.trim().toLowerCase() === 'fail' ? 'fail' : 'needs-fix' } : out;
  const listed = unanswered.map((text) => ({ criterion: text.slice(0, MAX_CRITERION_CHARS), reason: text.startsWith('F') ? 'the first run found it and the second neither refuted nor showed it' : 'the first run left it open and the second did not say it checked it' }));
  return { ...out, ...findings, verdict: REVIEW_INCOMPLETE, said_verdict: word.slice(0, 40), unverifiable: listed };
}
