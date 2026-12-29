/**
 * The acceptance tester's list of behaviours: what each criterion does, the test that shows it, the line of that test that fails without it, how it was tried,
 * and whether the test went red with the change undone. Read from a model's answer, so every field is bounded and nothing in it is trusted beyond its shape. A
 * gap is something the list, held against the reviewed files, does not show; it is never a judgement about the code.
 */
import type { PoolClient } from "pg";

export const MAX_BEHAVIOURS = 40;
/**
 * `review_verdicts` codes, each with the gaps as reasons and the run they are read from. `behaviour_gaps`: the once per item that a pass is turned into
 * needs-fix for them. `behaviour_sent`: they go with a fix round that is made anyway. `behaviour_note`: no fix round is made for them.
 */
export const BEHAVIOUR_GAPS_CODE = "behaviour_gaps";
export const BEHAVIOUR_SENT_CODE = "behaviour_sent";
export const BEHAVIOUR_NOTE_CODE = "behaviour_note";
const MAX_FIELD = 200;
/** How the request for the list begins in a full review's prompt; a runner that finds it there may ask once for a list the answer lacks. */
export const BEHAVIOURS_ASK_MARK = "Also list `behaviours`";
/** Set by the runner on an answer whose list was asked for afterwards. */
export const BEHAVIOURS_ASKED_KEY = "behaviours_asked";
/** A file that is a document: a change of nothing else has no behaviour to show. */
export const DOC_PATH = /\.(md|mdx|rst|adoc)$|(^|\/)(LICENSE|CHANGELOG)$|^docs\/.*\.(txt|png|jpe?g|gif|svg)$/i;
/** For the item's card where the newest reviewed head's tester gave no list. */
const NO_LIST_SENTENCE = "The reviewer gave no list of behaviours and tests, so it is not known which of them a test shows.";
/** A line shorter than this, white space aside (a brace, a bare call), shows nothing about any behaviour. */
const MIN_ASSERTION = 8;
/** The names test files commonly have. */
export const TEST_PATH = /(^|\/)(__tests__|tests?|e2e|spec)\/|\.(test|spec)\.[a-z]+$|_test\.(go|py|rb|[cm]?[jt]sx?)$|(^|\/)tests?\.(py|[cm]?[jt]sx?)$|(^|\/)test_[^/]+\.py$|Tests?\.(java|kt|cs|swift)$/;
/** Tests written inside a source file, which no name shows (Rust). */
const INLINE_TEST = /#\[(cfg\(test\)|(\w+::)?test\b)/;
/**
 * Two writings of one line compare equal: no white space, and no comma that only ends a list. It runs over whole files, so each run of commas is taken once, with
 * the bracket after it if there is one: a pattern that only looks ahead for the bracket starts again at every comma of a run without one.
 */
const squashed = (value: string): string => value.replace(/\s+/g, "").replace(/,+([)\]}])?/g, (all: string, close?: string) => close ?? all);
/** A quoted line as it stands in the file: without backticks around it, a line number before or after it, or a diff's "+". */
const quoted = (value: string): string =>
  value.replace(/^`+|`+$/g, "").replace(/^(?:L|line )?\d+ ?[:|] ?/i, "").replace(/^\+ ?/, "").replace(/ ?\(line \d+\)$/i, "").replace(/^`+|`+$/g, "");

export interface Behaviour {
  /** The Spec criterion's number, 1 based; null when the entry names none. */
  criterion: number | null;
  behaviour: string;
  shows: "screen" | "data" | "neither" | null;
  test: { file: string; name: string } | null;
  /** The line of that test that fails when the behaviour is missing, with its white space evened out. */
  assertion: string;
  tried: string;
  undone: "red" | "stayed green" | "not done" | null;
}

export type GapWhy = "no_entry" | "no_test" | "test_file_missing" | "not_a_test_file" | "no_assertion" | "stayed_green";
export interface Gap {
  why: GapWhy;
  criterion: number | null;
  behaviour: string;
  file?: string;
  /** What a stored code names it by: the criterion's number for `no_entry`, else the entry's place in the list. */
  at: number;
}

export interface GapInput {
  list: readonly Behaviour[] | null;
  /** How many numbered criteria the Spec has that are read. */
  criteria: number;
  /** The numbers of the criteria that are about a screen: those always need a test. */
  screenCriteria: ReadonlySet<number>;
  /** False where the repository has no test files at all: nothing is asked to name one. */
  hasTests: boolean;
  /** A file of the reviewed commit: its text, false when the commit has no such file, null when it could not be read (then nothing is said about it). */
  file: (path: string) => string | false | null;
}

const evened = (value: string): string => value.replace(/\s+/g, " ").trim();
/** Cut by characters: a cut through the two halves of one would leave a text that cannot be encoded. */
const text = (value: unknown): string => (typeof value === "string" ? Array.from(evened(value)).slice(0, MAX_FIELD).join("") : "");
const oneOf = <T extends string>(value: unknown, words: readonly T[]): T | null => words.find((w) => w === value) ?? null;
const numberOf = (value: unknown): number | null => {
  const n = typeof value === "string" && /^\s*\d{1,4}\s*$/.test(value) ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : null;
};

/** The list in an answer; null when the answer carries none that can be read. */
export function readBehaviours(envelope: Record<string, unknown> | null): Behaviour[] | null {
  const raw = envelope !== null && Object.hasOwn(envelope, "behaviours") ? envelope.behaviours : undefined;
  if (!Array.isArray(raw)) return null;
  const out: Behaviour[] = [];
  for (const entry of raw.slice(0, MAX_BEHAVIOURS)) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    const behaviour = text(e.behaviour);
    const criterion = numberOf(e.criterion);
    if (behaviour === "" && criterion === null) continue;
    const t = typeof e.test === "object" && e.test !== null ? (e.test as Record<string, unknown>) : null;
    // What says where in the file, or which run of it (`::test_x`, `#L12`, ` (desktop)`, `:12:5`), is not part of its name.
    const file = text(t?.file).replace(/^(\.\/)+/, "").replace(/(::|#).*$/, "").replace(/ \([^()]*\)$/, "").replace(/(:\d+){1,2}$/, "");
    out.push({
      criterion,
      behaviour,
      shows: oneOf(e.shows, ["screen", "data", "neither"]),
      test: file === "" ? null : { file, name: text(t?.name) },
      assertion: quoted(text(e.assertion)),
      tried: text(e.tried),
      undone: oneOf(e.undone, ["red", "stayed green", "not done"]),
    });
  }
  return out.length > 0 ? out : null;
}

const repoPath = (path: string): boolean => !path.startsWith("/") && !path.split("/").includes("..");

/** A criterion no test can show: said so, not about a screen or data, and the entry names how it was checked. */
function checkedWithoutTest(b: Behaviour, screenCriteria: ReadonlySet<number>): boolean {
  return b.shows === "neither" && !(b.criterion !== null && screenCriteria.has(b.criterion)) && b.tried !== "" && b.tried.toLowerCase() !== "not on screen";
}

/**
 * What the list does not show, whatever the verdict beside it. A test counts only with a line of it that is really in the file: a neighbouring test named for a
 * behaviour it does not check has no such line. With no list there is nothing to hold against anything.
 */
export function findGaps(input: GapInput): Gap[] {
  const gaps: Gap[] = [];
  if (input.list === null) return gaps;
  const listed = new Set(input.list.map((b) => b.criterion));
  for (let n = 1; n <= input.criteria; n++) if (!listed.has(n)) gaps.push({ why: "no_entry", criterion: n, behaviour: "", at: n });
  const texts = new Map<string, string | false | null>();
  const contentOf = (path: string): string | false | null => {
    if (!texts.has(path)) {
      const content = repoPath(path) ? input.file(path) : false;
      texts.set(path, typeof content === "string" ? squashed(content) : content);
    }
    return texts.get(path)!;
  };
  input.list.forEach((b, i) => {
    const of = { criterion: b.criterion, behaviour: b.behaviour };
    if (b.test === null) {
      if (!checkedWithoutTest(b, input.screenCriteria) && input.hasTests) gaps.push({ why: "no_test", ...of, at: i });
      return;
    }
    const content = contentOf(b.test.file);
    if (content === false) gaps.push({ why: "test_file_missing", ...of, file: b.test.file, at: i });
    // A source file named as the test proves nothing. Said only where the repository's tests are known by name: one with other names is not known.
    else if (input.hasTests && !TEST_PATH.test(b.test.file) && !(content === null ? b.test.file.endsWith(".rs") : INLINE_TEST.test(content))) gaps.push({ why: "not_a_test_file", ...of, file: b.test.file, at: i });
    else {
      const line = squashed(b.assertion).replace(/,+$/, "");
      if (line.length < MIN_ASSERTION || (content !== null && !content.includes(line))) gaps.push({ why: "no_assertion", ...of, file: b.test.file, at: i });
    }
    if (b.undone === "stayed green") gaps.push({ why: "stayed_green", ...of, at: i });
  });
  return gaps;
}

const WHYS: readonly GapWhy[] = ["no_entry", "no_test", "test_file_missing", "not_a_test_file", "no_assertion", "stayed_green"];
const NAMES_A_FILE: ReadonlySet<GapWhy> = new Set<GapWhy>(["test_file_missing", "not_a_test_file", "no_assertion"]);

/** Gaps as plain codes (`no_test_0_3`), so a driver event can hold them: several numbers to a code, a code at most 64 characters, so none is dropped. */
export function gapCodes(gaps: readonly Gap[]): string[] {
  const codes: string[] = [];
  for (const why of WHYS) {
    let code: string = why;
    for (const g of gaps.filter((x) => x.why === why)) {
      if (code.length + String(g.at).length + 1 > 64) {
        codes.push(code);
        code = why;
      }
      code += `_${g.at}`;
    }
    if (code !== why) codes.push(code);
  }
  return codes;
}

/** The gaps the codes name, read back against the same list. Anything else in `codes` is passed over. */
export function gapsFromCodes(codes: readonly string[], list: readonly Behaviour[] | null): Gap[] {
  const gaps: Gap[] = [];
  for (const code of codes) {
    const why = WHYS.find((w) => code.startsWith(`${w}_`));
    if (why === undefined) continue;
    for (const at of code.slice(why.length + 1).split("_").map(Number)) {
      if (why === "no_entry") {
        gaps.push({ why, criterion: at, behaviour: "", at });
        continue;
      }
      const b = list?.[at];
      if (b !== undefined) gaps.push({ why, criterion: b.criterion, behaviour: b.behaviour, ...(NAMES_A_FILE.has(why) && b.test !== null ? { file: b.test.file } : {}), at });
    }
  }
  return gaps;
}

/** For the person: which behaviour is not proven. Null when nothing is missing. */
export function notShownSentence(gaps: readonly Gap[]): string | null {
  const named = gaps.map((g) => (g.behaviour === "" ? `criterion ${g.criterion}` : g.criterion === null ? g.behaviour : `${g.behaviour} (criterion ${g.criterion})`));
  const unique = [...new Set(named)];
  if (unique.length === 0) return null;
  const more = unique.length > 5 ? `, and ${unique.length - 5} more` : "";
  return `The checker found behaviours without proof: ${unique.slice(0, 5).join("; ")}${more}.`;
}

const SENTENCE: Record<GapWhy, string> = {
  no_entry: "the reviewer showed nothing for it",
  no_test: "no test shows it",
  test_file_missing: "the test file named for it is not in the branch",
  not_a_test_file: "the file named as its test is not a test file",
  no_assertion: "no line of the named test that fails without it was found",
  stayed_green: "its test stayed green with the change undone",
};

/** All gaps as one finding for the fix round. */
export function gapsFinding(gaps: readonly Gap[]): string {
  const lines = gaps.map((g) => `- ${g.criterion === null ? "" : `criterion ${g.criterion}: `}${g.behaviour === "" ? "" : `${g.behaviour}: `}${SENTENCE[g.why]}${g.file === undefined ? "" : ` (${g.file})`}`);
  return ["Not shown by a test or a try. For each, add or repair a test that fails without the change, or make the behaviour work:", ...lines].join("\n");
}

/** How far back a list is looked for: merges of the base branch in a row. */
const MAX_MERGE_HOPS = 20;

/**
 * The head whose tester list speaks for `headSha`, and the newest tester run there. A head made by a merge of the base branch gets a short review that is asked for
 * no list, so until a review of the newer head gives one, what was recorded for the head it was made from stands.
 */
export async function readListHead(client: PoolClient, workItemId: string, headSha: string): Promise<{ headSha: string; runId: string | null }> {
  let head = headSha;
  for (let hop = 0; ; hop++) {
    const run = (
      await client.query<{ id: string; envelope: Record<string, unknown> | null }>(
        "SELECT id, envelope FROM agent_runs WHERE work_item_id = $1::uuid AND role = 'acceptance-tester' AND head_sha = $2 AND status = 'succeeded' ORDER BY created_at DESC, id DESC LIMIT 1",
        [workItemId, head],
      )
    ).rows[0];
    const found = { headSha: head, runId: run?.id ?? null };
    if (hop >= MAX_MERGE_HOPS || (run !== undefined && readBehaviours(run.envelope) !== null)) return found;
    // Both ways a head is made with a short review: the queue's own merge of the base branch, and a round in which an agent resolved a conflict or renumbered files.
    const from = (
      await client.query<{ from_sha: string }>(
        `SELECT from_sha FROM head_refreshes WHERE work_item_id = $1::uuid AND to_sha = $2
         UNION SELECT from_sha FROM merge_conflict_rounds WHERE work_item_id = $1::uuid AND to_sha = $2 ORDER BY from_sha LIMIT 1`,
        [workItemId, head],
      )
    ).rows[0]?.from_sha;
    if (from === undefined) return found;
    head = from;
  }
}

/**
 * What the newest reviewed head recorded about the tester's list: the gap codes (none where there was no list) and the run they name.
 * Where that head was made by a merge of the base branch and reviewed without a list, what the head it was made from recorded.
 */
async function readNewestRecord(client: PoolClient, workItemId: string): Promise<{ reasons: string[]; envelope: Record<string, unknown> | null } | undefined> {
  const newest = (
    await client.query<{ head_sha: string | null }>("SELECT head_sha FROM work_item_driver_events WHERE work_item_id = $1::uuid AND kind = 'review_verdicts' AND code IS NULL ORDER BY seq DESC LIMIT 1", [workItemId])
  ).rows[0]?.head_sha;
  if (!newest) return undefined;
  const source = await readListHead(client, workItemId, newest);
  const { rows } = await client.query<{ reasons: string[]; envelope: Record<string, unknown> | null }>(
    `SELECT n.reasons, r.envelope FROM work_item_driver_events n JOIN agent_runs r ON r.id = n.run_id AND r.account_id = n.account_id
      WHERE n.work_item_id = $1::uuid AND n.kind = 'review_verdicts' AND n.code IN ('${BEHAVIOUR_NOTE_CODE}', '${BEHAVIOUR_SENT_CODE}', '${BEHAVIOUR_GAPS_CODE}')
        AND n.head_sha = $2
        AND NOT EXISTS (SELECT 1 FROM agent_runs x WHERE x.account_id = r.account_id AND x.work_item_id = r.work_item_id AND x.role = r.role AND x.head_sha = r.head_sha AND x.status = 'succeeded' AND x.created_at > r.created_at)
      ORDER BY n.seq DESC LIMIT 1`,
    [workItemId, source.headSha],
  );
  return rows[0];
}

/** The gaps of the newest reviewed head, rebuilt from the codes and the run they name. None where that head has none. */
export async function readNewestGaps(client: PoolClient, workItemId: string): Promise<Gap[]> {
  const row = await readNewestRecord(client, workItemId);
  // A list asked for afterwards is told and held on; its gaps are no finding for a fix round.
  return row === undefined || row.envelope?.[BEHAVIOURS_ASKED_KEY] === true ? [] : gapsFromCodes(row.reasons, readBehaviours(row.envelope));
}

/** The sentence for the item's card. Null where the newest reviewed head has no gaps and its tester gave a list, or was not asked. */
export async function readNotShownSentence(client: PoolClient, workItemId: string): Promise<string | null> {
  const row = await readNewestRecord(client, workItemId);
  if (row === undefined) return null;
  const list = readBehaviours(row.envelope);
  if (row.reasons.length === 0 && list === null) return NO_LIST_SENTENCE;
  return notShownSentence(gapsFromCodes(row.reasons, list));
}
