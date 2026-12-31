import { beforeAll, describe, expect, it } from "vitest";
import { combineReviewAnswer } from "@fulcrumaxe/runner-protocol";
import { defectUnverifiableSql, environmentSql, findingsSql, namesDefect, passWordSql, unreadUnverifiableSql, verdictsDifferSql } from "@fx/core/src/runActions/retryKind.js";
import { readUnverifiable } from "@fx/core/src/work-items/unverifiable.js";
import { readVerdict } from "../../src/review/verdicts.js";
import { pgHarness } from "../helpers/pgHarness.js";

/**
 * For every pair of a final block and a structured answer, the two read together are never better than what either one alone says. The pairs are a full cross of
 * the verdict words, the forms findings and unchecked points come in and the flags, not single cases. Each answer is read as the merge gate reads it: once by the
 * pipeline's reader and once by the gate's own SQL. No field of the combined answer is taken at its word here: the rank comes from what those readers make of it.
 */

type Answer = Record<string, unknown>;
/** How far from a pass: 0 a pass; 1 nothing that counts yet (no verdict, or "could not check" that green checks may cover); 2 held until a fix or a person. */
type Rank = 0 | 1 | 2;

const WORDS: unknown[] = [undefined, "", 5, null, "pass", " PASS ", "needs-fix", "fail", "unverifiable", "checkpoint", "banana"];
const FINDINGS: unknown[] = [undefined, [], ["none"], ["a.ts:1 - x"], "a.ts:1 - x", { file: "a.ts" }];
const UNCHECKED: unknown[] = [undefined, ["AC1"], [{ criterion: "AC1", reason: "no browser" }]];
// The `false` pair is here so that a flag one place says `true` to is not taken back by the other place's `false`.
const FLAGS: Answer[] = [{}, { environment_failure: true }, { security_review_needed: true }, { environment_failure: false, security_review_needed: false }];

const ANSWERS: Answer[] = WORDS.flatMap((verdict) =>
  FINDINGS.flatMap((findings) =>
    UNCHECKED.flatMap((unverifiable) => FLAGS.map((flags) => ({ ...(verdict === undefined ? {} : { verdict }), ...(findings === undefined ? {} : { findings }), ...(unverifiable === undefined ? {} : { unverifiable }), ...flags }))),
  ),
);

type Read = (answer: Answer) => Rank;

/** As the pipeline reads a succeeded run, with the gate's rule for "could not check": green checks cover only a readable list from one verdict. */
const byReader: Read = (answer) => {
  const r = readVerdict("succeeded", answer);
  if (!r.hasVerdict) return 1;
  if (r.verdict === "pass") return r.environmentFailure ? 1 : 0;
  return r.unverifiable === true && readUnverifiable(answer.unverifiable).length > 0 && answer.verdicts_differ !== true ? 1 : 2;
};

/** A side with no verdict key and no defect (a handoff note) says nothing, but for points it lists as unchecked. */
const claim = (read: Read, a: Answer | undefined): Rank => {
  if (a === undefined) return 0;
  if (!Object.hasOwn(a, "verdict") && !namesDefect(a.findings)) return a.unverifiable === undefined ? 0 : 1;
  return read(a);
};
const outcome = (read: Read, a: Answer | undefined): Rank => (a === undefined ? 1 : read(a));

// null: a structured answer that is there and cannot be used. It says nothing and is not a pass.
const STRUCTURED: (Answer | null | undefined)[] = [undefined, null, ...ANSWERS];
const BLOCKS: (Answer | undefined)[] = [undefined, ...ANSWERS];
const PAIRS = () => STRUCTURED.flatMap((structured) => BLOCKS.map((block) => ({ structured, block, answer: combineReviewAnswer(structured, block).answer })));

function broken(read: Read, pairs: ReturnType<typeof PAIRS>): string[] {
  const out: string[] = [];
  for (const { structured, block, answer } of pairs) {
    const got = outcome(read, answer);
    const floor = Math.max(claim(read, structured ?? undefined), claim(read, block), structured === null || structured === undefined ? 1 : 0);
    const defect = [structured, block].some((side) => side != null && namesDefect(side.findings));
    const security = [structured, block].some((side) => side?.security_review_needed === true);
    if (got < floor || (defect && answer !== undefined && !namesDefect(answer.findings)) || (security && got === 0 && answer?.security_review_needed !== true)) out.push(JSON.stringify({ structured, block, answer }));
  }
  return out;
}

describe("a structured answer and a final block read together", () => {
  const h = pgHarness();
  let pairs: ReturnType<typeof PAIRS>;
  beforeAll(() => {
    pairs = PAIRS();
  }, 180_000);

  it("are never better than either alone, as the pipeline reads them", () => {
    expect(pairs.length).toBeGreaterThan(300_000);
    const found = broken(byReader, pairs);
    expect(found.slice(0, 5)).toEqual([]);
    expect(found).toHaveLength(0);
  }, 180_000);

  it("are never better than either alone, as the merge gate's own SQL reads them", async () => {
    const distinct = [...new Set([...ANSWERS, ...pairs.flatMap((p) => (p.answer === undefined ? [] : [p.answer]))].map((a) => JSON.stringify(a)))];
    const { rows } = await h.admin.query<{ text: string; verdictless: boolean; env: boolean; pass: boolean; defect: boolean; unverifiable: boolean; unread: boolean; differ: boolean }>(
      `SELECT r.text,
              (btrim(COALESCE(r.envelope ->> 'verdict', ''), E' \\t\\n\\r\\f\\x0B') = '' AND NOT ${findingsSql("r")}) AS verdictless,
              ${environmentSql("r")} AS env, ${passWordSql("r")} AS pass, ${defectUnverifiableSql("r")} AS defect,
              (lower(btrim(COALESCE(r.envelope ->> 'verdict', ''))) = 'unverifiable') AS unverifiable, ${unreadUnverifiableSql("r")} AS unread, ${verdictsDifferSql("r")} AS differ
         FROM (SELECT t AS text, t::jsonb AS envelope, 'succeeded' AS status, 'code-reviewer' AS role FROM unnest($1::text[]) t) r`,
      [distinct],
    );
    const ranks = new Map<string, Rank>(rows.map((r) => [r.text, r.verdictless ? 1 : r.pass ? (r.env ? 1 : 0) : r.unverifiable && !r.defect && !r.unread && !r.differ ? 1 : 2]));
    const found = broken((a) => ranks.get(JSON.stringify(a))!, pairs);
    expect(found.slice(0, 5)).toEqual([]);
    expect(found).toHaveLength(0);
  }, 180_000);

  it("ends a finding nested extremely deep as no verdict, not as an error", () => {
    let deep: unknown = "x";
    for (let i = 0; i < 200_000; i++) deep = [deep];
    for (const [structured, block] of [[{ verdict: "pass", findings: [deep] }, { verdict: "pass" }], [{ verdict: "pass" }, { verdict: "pass", findings: [deep] }]] as const) {
      expect(combineReviewAnswer(structured, block)).toEqual({ answer: undefined });
    }
  });
});
