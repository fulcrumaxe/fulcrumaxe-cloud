import type { Pool } from "pg";
import { cleanText } from "@fx/core/src/plan/roadmapFile.js";
import { markWorkPending } from "@fx/core/src/pendingWork.js";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { insertRunEvent, PREVIEW_WORKDIR } from "@fx/runner";

/** The run event that says how many of a run's follow-ups were not kept (`left_out`). The Runs app words it. */
export const FOLLOW_UPS_LEFT_OUT = "review.follow_ups_left_out";

/**
 * D#483 S5-b2d-1: the follow-ups a reviewer or an executor raised in its envelope (`follow_ups`), read and handed to the database's one writer.
 *
 * A follow-up is non-blocking by definition: a blocking problem is a finding with `needs-fix`. It is model text, so it is read only from a run that
 * SUCCEEDED, as plain strings, with control characters stripped and white space folded (the shared `cleanText`). The bounds (a title of 1 to 120
 * characters, a why of at most 600, 3 per run, 10 per parent) and the run's role are decided by `follow_ups_record` (migration 0960, restated by 1257 and 1258) alone, so the
 * reader keeps one character past each bound: an over-long item reaches the definer over-long and is dropped and counted there, never cut and kept.
 * The text is stored and shown as text; nothing in this PR puts it back into a prompt.
 */

export const MAX_FOLLOW_UP_TITLE = 120;
export const MAX_FOLLOW_UP_WHY = 600;
/** How many the reader hands on; the definer keeps at most 3 of them and counts the rest as dropped. */
export const MAX_FOLLOW_UPS_READ = 10;

/** How an entry says what it would change. An entry that changes no file is kept as a note on the item and never becomes an item of its own. */
// Short on purpose: the reviewers' fixed text has a ceiling (test/prompt/contextTrimming.test.ts).
const FILE_RULE = '`file`: the one path it would change, "" to only run or confirm.';
const FOLLOW_UP_SHAPE = '{"title":"<at most 120 characters>","why":"<at most 600 characters>","file":"<path>"}';

/** The one sentence the code reviewer, security reviewer and acceptance tester prompts gain. */
export const REVIEWER_FOLLOW_UPS_LINE =
  `If you see something worth doing later that does not block this change, you may add it to an optional \`follow_ups\` array next to the verdict, at most 3 items of ${FOLLOW_UP_SHAPE}; a problem that blocks the change is never a follow-up but a finding with "needs-fix". ${FILE_RULE}`;
/** The one sentence the executor prompt gains. */
export const EXECUTOR_FOLLOW_UPS_LINE =
  `If you noticed work worth doing later that this change does not need, you may add it to an optional \`follow_ups\` array in your final block, at most 3 items of ${FOLLOW_UP_SHAPE}; anything that blocks this change is not a follow-up, it belongs in the change itself (a reviewer would report it as a finding with "needs-fix"). ${FILE_RULE}`;

export const MAX_FOLLOW_UP_FILE = 200;
/** Leads the why of an entry that gave no usable path: it may change no file, or it may not have said which. */
export const NOTE_ONLY_PREFIX = "No file was named. ";

export interface FollowUp {
  title: string;
  why: string;
  /** No file would change: the definer records it as a note, never as an item of its own. */
  confirm_only?: true;
  /** The one path it names. The definer compares it with the follow-ups of the other parts of the same work. */
  file?: string;
}

/** The longest value looked at as a path: the bound on the path itself, the checkout directory in front, and a little room for spaces and slashes. */
const MAX_GIVEN_PATH = MAX_FOLLOW_UP_FILE + PREVIEW_WORKDIR.length + 16;

/** The text without the slashes at its two ends. A loop, not a pattern: an end-anchored `/+$` takes quadratic time on a long run of slashes. */
function withoutEndSlashes(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === "/") start += 1;
  while (end > start && text[end - 1] === "/") end -= 1;
  return text.slice(start, end);
}

/**
 * A path inside the repository as an agent gave it, or null: no `..`, no control characters, bounded. It is only ever shown as text. An agent may hand it as a
 * one-element array, with a slash at either end, or with the sandbox's own checkout directory in front; all of those are read as the path inside.
 */
function repositoryPath(v: unknown): string | null {
  const given: unknown = Array.isArray(v) && v.length === 1 ? v[0] : v;
  // The bound comes before any work on the text: an answer may be very long, and this process serves every account.
  if (typeof given !== "string" || given.length > MAX_GIVEN_PATH) return null;
  const trimmed = given.trim();
  if (withoutEndSlashes(trimmed) === withoutEndSlashes(PREVIEW_WORKDIR)) return null;
  const path = withoutEndSlashes(trimmed.startsWith(`${PREVIEW_WORKDIR}/`) ? trimmed.slice(PREVIEW_WORKDIR.length) : trimmed).replace(/^\.\//, "");
  if (path.length < 1 || path.length > MAX_FOLLOW_UP_FILE || /[\p{Cc}\p{Cf}\\]|^~|:\/\/|^[A-Za-z]:/u.test(path)) return null;
  return path.split("/").some((part) => part === "" || part === "." || part === "..") ? null : path;
}

const plain = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** A surrogate with no partner. JSON.stringify writes one as `\ud800`, which a jsonb cast refuses (22P02) and that would lose every item of the run. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * Cleaned text cut to `max` characters as the definer counts them (`char_length`: code points, not UTF-16 units), so an emoji counts once and a cut never
 * splits a pair. `cleanText` cuts by units, so it is asked for twice as many, enough for `max` code points of any width.
 * It leaves the control characters above ASCII (U+0085 and the rest of that range), so those go here.
 */
export function boundedText(text: string, max: number): string {
  return Array.from(cleanText(text, 2 * max).replace(LONE_SURROGATE, "").replace(/\p{Cc}/gu, "")).slice(0, max).join("");
}

/** The run's follow-ups, or `[]`: a run that did not succeed, no envelope, and a `follow_ups` that is absent, null, a string or an object all read as none. */
export function readFollowUps(status: string, envelope: unknown): FollowUp[] {
  if (status !== "succeeded" || !plain(envelope) || !Object.hasOwn(envelope, "follow_ups")) return [];
  const raw = envelope.follow_ups;
  if (!Array.isArray(raw)) return [];
  const out: FollowUp[] = [];
  for (const item of raw.slice(0, MAX_FOLLOW_UPS_READ)) {
    if (!plain(item) || typeof item.title !== "string" || (item.why !== undefined && typeof item.why !== "string")) continue;
    // A missing, empty or broken path makes the entry a note; it never refuses the review.
    const file = repositoryPath(item.file);
    const why = boundedText(item.why ?? "", MAX_FOLLOW_UP_WHY + 1);
    const said = file === null ? `${NOTE_ONLY_PREFIX}${why}`.trimEnd() : `${why} (file: ${boundedText(file, MAX_FOLLOW_UP_FILE)})`.trimStart();
    // The added words never cost the entry: where they would pass the bound, the why is kept as it was.
    out.push({ title: boundedText(item.title, MAX_FOLLOW_UP_TITLE + 1), why: Array.from(said).length <= MAX_FOLLOW_UP_WHY ? said : why, ...(file === null ? { confirm_only: true as const } : { file }) });
  }
  return out;
}

/**
 * Records one run's follow-ups, in a transaction of its own. Never throws: a failure is one fixed log line with the run id and nothing else (no model
 * text, no error text), and the review or the build that called it carries on exactly as it would have.
 *
 * D#483 S5-b2d-2a: when the definer recorded at least one, the sweep that makes them into work items is marked as having work (the same tick as the
 * auto-start pass), after the transaction committed so the sweep can see the rows. The marker is a hint that never throws or waits; a lost one is found by the tick's backstop.
 */
export async function recordRunFollowUps(pool: Pool, accountId: string, runId: string): Promise<void> {
  try {
    const recorded = await withTenant(pool, accountId, async (client) => {
      const run = (await client.query<{ status: string; envelope: unknown }>("SELECT status, envelope FROM agent_runs WHERE id = $1 AND account_id = $2", [runId, accountId])).rows[0];
      const items = run ? readFollowUps(run.status, run.envelope) : [];
      if (items.length === 0) return 0;
      const answer = (await client.query<{ r: { recorded?: unknown; dropped?: unknown; capped?: unknown } | null }>("SELECT follow_ups_record($1, $2::jsonb) AS r", [runId, JSON.stringify(items)])).rows[0]?.r;
      // What the limits (3 from one run) or a malformed entry left out is said on the run's log, once: nothing else would show that there was more.
      const count = (v: unknown): number => (typeof v === "number" ? v : 0);
      const raw = (run!.envelope as { follow_ups?: unknown }).follow_ups;
      const leftOut = count(answer?.dropped) + count(answer?.capped) + Math.max(0, (Array.isArray(raw) ? raw.length : 0) - items.length);
      if (leftOut > 0 && (await client.query("SELECT 1 FROM run_events WHERE account_id = $1 AND run_id = $2 AND kind = $3", [accountId, runId, FOLLOW_UPS_LEFT_OUT])).rows.length === 0) {
        await insertRunEvent(client, accountId, runId, FOLLOW_UPS_LEFT_OUT, { left_out: leftOut });
      }
      return count(answer?.recorded);
    });
    if (recorded > 0) void markWorkPending("proposal-verify-sweep");
  } catch {
    // fx-swallow-ok: a follow-up is never worth failing a review or a build over; the fixed line is the trace, and it carries no model or error text
    console.warn(JSON.stringify({ event: "follow_ups.record_failed", run_id: runId }));
  }
}
