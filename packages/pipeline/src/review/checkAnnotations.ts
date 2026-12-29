import { createHash } from "node:crypto";
import { redactEventText } from "@fx/core/src/events/redact.js";
import { settleCheckRun } from "../build/checkRunSettle.js";
import { isRedConclusion } from "../build/mergeGate.js";
import { maskSplitKeys } from "../verify/splitKeys.js";

/**
 * Item 525: what the failed checks of one head said (their annotations: test, file, line, message), so a fix round knows what failed and not only which check.
 * Every word of it was written by code under test: it is untrusted, and each entry goes into the prompt as a finding of its own, so each is fenced by itself.
 * It decides nothing (no verdict, round or skip), and nothing here stores it. Anything that cannot be read gives fewer entries or none, never a stop.
 */
export const MAX_ANNOTATIONS = 10;
export const MAX_ANNOTATION_MESSAGE = 1_000;
export const MAX_ANNOTATION_TITLE = 200;
export const MAX_ANNOTATIONS_TOTAL = 6_000;
/** The most failed check runs whose annotations are read, and the most of one run's that are. */
const MAX_FAILED_RUNS = 20;
const PER_RUN = 50;
/** Only this much of a field is read at all: what is kept is far shorter. */
const RAW_READ = 8_000;
/** And only this much of all the annotations of one round, so that their number cannot make up for it: code under test chooses both. */
const ROUND_READ = 200_000;

export interface AnnotationReads {
  request(req: { method: "GET"; path: string; query?: Record<string, string | number> }): Promise<{ status: number; body: unknown }>;
}

/** Terminal colour codes, then control and format characters; line breaks stay. */
const clean = (raw: unknown, max: number): string => {
  if (typeof raw !== "string") return "";
  const plain = raw.slice(0, RAW_READ).replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").replace(/\r\n?/g, "\n").replace(/(?!\n)[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ");
  // Secrets are masked on the whole text, before the cut can leave half of one behind.
  return redactEventText(maskSplitKeys(plain)).trim().slice(0, max);
};

/**
 * Playwright leads its message with a line repeating the title, and on a retry a second one: room better kept for the error. The rule that fills the title line
 * out is left off when the title is as long as the line, so such a title is known by its separator and by what is under it: the error, indented by four, or on a
 * retry an empty line.
 * Line by line on the text already cut to what is read, never a pattern that looks again from every place in it.
 */
const unheaded = (raw: unknown): unknown => {
  if (typeof raw !== "string") return raw;
  const lines = raw.slice(0, RAW_READ).trimStart().split("\n");
  const titled = lines[0]!.includes("───") || (lines[0]!.includes(" › ") && (lines[1]?.trim() === "" || lines[1]?.startsWith("    ") === true));
  if (!/^\d{1,6}\) \[/.test(lines[0]!) || !titled) return raw;
  let i = 1;
  const blanks = (): void => {
    while (i < lines.length && lines[i]!.trim() === "") i += 1;
  };
  blanks();
  if (lines[i]?.trimStart().startsWith("Retry #") && lines[i]!.includes("───")) i += 1;
  blanks();
  return lines.slice(i).join("\n");
};

/** The browser project leads a browser test's title: the same test at another screen size is the same failure. */
const withoutProject = (title: string): string => title.replace(/^\[[^\]]{1,40}\]\s*›\s*/, "");

/** A position after the spec file in a title (`file.spec.ts:711:3 › ...`) moves with the change. */
const withoutPosition = (title: string): string => title.replace(/^([^›]{1,300}?):\d{1,6}:\d{1,6}(?= › )/, "$1");

/** As much of a test title (its describes and its own name) as is shown. A longer one ends in a mark of the whole, so two that start alike stay two failures. */
const SHOWN_TITLE = 250;
const shown = (title: string): string => {
  const still = withoutPosition(title);
  if (still.length <= SHOWN_TITLE) return title;
  // The cut moves by the position's length, so a test that moved keeps the same text once the position is left out.
  return `${title.slice(0, SHOWN_TITLE + title.length - still.length)}… [${createHash("sha256").update(still).digest("hex").slice(0, 8)}]`;
};

/**
 * GitHub cuts an annotation's title at its first comma, which can leave only the describe, the same for every test under it. The message's own title line has
 * all of it. It is taken only when `unheaded` took that line off and it starts with what GitHub kept.
 */
const wholeTitle = (raw: unknown, rest: unknown, cut: string): string => {
  if (typeof raw !== "string" || rest === raw) return cut;
  const whole = withoutProject(clean(raw.slice(0, RAW_READ).trimStart().split("\n", 1)[0], RAW_READ).replace(/\s*─+$/, "").replace(/^\d{1,6}\)\s*/, ""));
  return cut !== "" && whole.startsWith(cut) ? whole : cut;
};

/** What a runner says of any failed step: nothing about what failed. */
const EMPTY_WORDS = /^(Process completed with exit code \d+|The operation was canceled|The job .{0,80}was canceled.{0,80})\.?$/i;

/** A test that ran out of time says so once by itself and once with what it was doing: the first adds nothing beside the second. */
const BARE_TIMEOUT = /^Test timeout of \d+ms exceeded\.$/;

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Which failed test an entry of `readFailedAnnotations` is about, as a hash of the check's name, the spec file and the test's title, so that a later round
 * can tell the same failure again without keeping a word of it. The bracket at the end of a check's name (screen size, shard) is left out: the reader counts
 * one test at another screen size as the same failure. The line is left out, after the path and in the title (`file.spec.ts:711:3 › ...`): it moves with the
 * change. `null`: the entry names no test.
 */
export function failedTestKey(entry: string): string | null {
  const [check, at, test] = entry.split("\n");
  if (!check?.startsWith("check: ") || !at?.startsWith("at: ") || !test?.startsWith("test: ")) return null;
  const family = check.slice("check: ".length).replace(/\s*\([^()]*\)$/, "");
  const path = at.slice("at: ".length).replace(/:\d+$/, "");
  const title = withoutPosition(test.slice("test: ".length));
  return createHash("sha256").update(`${family}\n${path}\n${title}`).digest("hex").slice(0, 32);
}

/** The failed annotations of `headSha`, files the pull request changes first, one per failure whatever screen size or retry reported it, within the limits above. */
export async function readFailedAnnotations(http: AnnotationReads, at: { owner: string; name: string; headSha: string; prNumber: number }): Promise<string[]> {
  if (!/^[0-9a-f]{40}$/.test(at.headSha)) return [];
  const repo = `/repos/${at.owner}/${at.name}`;
  const get = async (path: string, query: Record<string, string | number>): Promise<unknown> => {
    const res = await http.request({ method: "GET", path: `${repo}/${path}`, query });
    if (res.status !== 200) throw new Error(`check annotations: status ${res.status}`);
    return res.body;
  };
  const list = await get(`commits/${at.headSha}/check-runs`, { filter: "latest", per_page: 100 });
  const red = (r: Record<string, unknown>): boolean => {
    const settled = settleCheckRun({ status: String(r.status), conclusion: typeof r.conclusion === "string" ? r.conclusion : null, completedAt: typeof r.completed_at === "string" ? r.completed_at : null });
    return settled.conclusion !== null && isRedConclusion(settled.conclusion);
  };
  const runs = (isObj(list) && Array.isArray(list.check_runs) ? list.check_runs : []).filter(
    (r): r is Record<string, unknown> & { id: number } => isObj(r) && Number.isSafeInteger(r.id) && r.head_sha === at.headSha && red(r) && isObj(r.output) && Number(r.output.annotations_count) > 0,
  );
  const seen = new Set<string>();
  const found: Array<{ path: string; test: string; bare: boolean; text: string }> = [];
  const length = (v: unknown): number => (typeof v === "string" ? Math.min(v.length, RAW_READ) : 0);
  let read = 0;
  for (const run of runs.slice(0, MAX_FAILED_RUNS)) {
    if (read >= ROUND_READ) break;
    const name = clean(run.name, MAX_ANNOTATION_TITLE).replace(/\n/g, " ");
    const annotations = await get(`check-runs/${run.id}/annotations`, { per_page: PER_RUN });
    for (const a of Array.isArray(annotations) ? annotations : []) {
      if (!isObj(a) || a.annotation_level !== "failure") continue;
      read += length(a.message) + length(a.title) + length(a.path);
      if (read > ROUND_READ) break;
      const rest = unheaded(a.message);
      const message = clean(rest, MAX_ANNOTATION_MESSAGE);
      if (message === "" || EMPTY_WORDS.test(message)) continue;
      const path = clean(a.path, MAX_ANNOTATION_TITLE).replace(/\n/g, " ");
      const title = shown(wholeTitle(a.message, rest, withoutProject(clean(a.title, MAX_ANNOTATION_TITLE).replace(/\n/g, " "))));
      const line = Number.isSafeInteger(a.start_line) ? (a.start_line as number) : 0;
      const key = `${path}:${line}:${title === "" ? message.split("\n")[0] : title}`;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({ path, test: `${path}:${title}`, bare: BARE_TIMEOUT.test(message), text: `check: ${name}\nat: ${path}${line > 0 ? `:${line}` : ""}${title === "" ? "" : `\ntest: ${title}`}\n${message}` });
    }
  }
  const kept = found.filter((f) => !f.bare || !found.some((o) => !o.bare && o.test === f.test));
  if (kept.length === 0) return [];
  let changed = new Set<unknown>();
  try {
    const files = await get(`pulls/${at.prNumber}/files`, { per_page: 100 });
    changed = new Set((Array.isArray(files) ? files : []).map((f) => (isObj(f) ? f.filename : undefined)));
  } catch {
    // fx-swallow-ok: the order is a help only; without the list the entries keep the order the checks gave them
  }
  const out: string[] = [];
  let total = 0;
  for (const entry of [...kept.filter((f) => changed.has(f.path)), ...kept.filter((f) => !changed.has(f.path))]) {
    if (out.length >= MAX_ANNOTATIONS || total + entry.text.length > MAX_ANNOTATIONS_TOTAL) break;
    total += entry.text.length;
    out.push(entry.text);
  }
  return out;
}
