import { describe, expect, it } from "vitest";
import { answerToolListed, blockIn, combineReviewAnswer, reviewSchemaFor, structuredHow } from "../src/reviewAnswer.js";

describe("who is asked", () => {
  it.each(["code-reviewer", "security-reviewer", "acceptance-tester"])("%s is, only when switched on", (role) => {
    for (const switched of [undefined, "off", "", "1", "true", "ON"]) expect(reviewSchemaFor(role, switched), String(switched)).toBeUndefined();
    expect(reviewSchemaFor(role, "on")).toBeDefined();
  });
  it.each(["executor", "debater", "proposal-verifier", "constructor"])("%s is not", (role) => {
    expect(reviewSchemaFor(role, "on")).toBeUndefined();
  });
});

describe("the schema", () => {
  const words = (role: string) => (reviewSchemaFor(role, "on") as { properties: { verdict: { enum: string[] } } }).properties.verdict.enum;
  it("allows the words each prompt offers, and a checkpoint", () => {
    expect(words("code-reviewer")).toEqual(["pass", "needs-fix", "fail", "unverifiable", "checkpoint"]);
    expect(words("security-reviewer")).toEqual(["pass", "needs-fix", "fail", "checkpoint"]);
  });
  // The top level of a tool's input schema may not use these two.
  it("uses no oneOf, anyOf or allOf, and names its type", () => {
    for (const role of ["code-reviewer", "security-reviewer", "acceptance-tester"]) {
      const text = JSON.stringify(reviewSchemaFor(role, "on"));
      expect(text).not.toMatch(/"(oneOf|anyOf|allOf)"/);
      expect(reviewSchemaFor(role, "on")).toMatchObject({ type: "object" });
    }
  });
});

describe("the combined answer", () => {
  it("counts the same word in another case as the same verdict", () => {
    expect(combineReviewAnswer({ verdict: "pass" }, { verdict: " PASS " }).differ).toBeUndefined();
  });
  it("keeps a word the model made up out of the log", () => {
    expect(combineReviewAnswer({ verdict: "pass" }, { verdict: "secret words" }).differ).toEqual({ structured: "pass", block: "other" });
  });
  it("says how the answer came", () => {
    expect([structuredHow(1, {}, true), structuredHow(3, {}), structuredHow(0, undefined, true), structuredHow(5, undefined, false), structuredHow(0, undefined, false), structuredHow(1, null)]).toEqual(["at_once", "after_retry", "not_answered", "not_answered", "answer_tool_missing", "unusable"]);
    const init = (tools: string[]) => ({ type: "system", subtype: "init", tools });
    expect([answerToolListed(init(["Read", "StructuredOutput"])), answerToolListed(init(["Read"])), answerToolListed({ type: "assistant" })]).toEqual([true, false, undefined]);
  });
  it("reads a block as the sandbox does: a later broken one clears, a subagent's is not read, prose leaves it", () => {
    const line = (text: string, extra = {}) => ({ type: "assistant", message: { content: [{ type: "text", text }] }, ...extra });
    const block = '<!-- AGENT_OUTPUT -->\n```json\n{"verdict":"pass"}\n```\n<!-- /AGENT_OUTPUT -->';
    expect(blockIn(line(block))).toEqual({ block: { verdict: "pass" } });
    expect(blockIn(line(block.replace('"pass"}', '"pass"')))).toEqual({ block: undefined });
    expect(blockIn(line(block, { parent_tool_use_id: "t" }))).toBeNull();
    expect(blockIn(line("just prose"))).toBeNull();
  });
});


describe("both places read together", () => {
  const could = { verdict: "unverifiable" };

  it("joins findings, unchecked criteria and follow-ups, drops what says nothing and exact repeats, in every form", () => {
    const { answer } = combineReviewAnswer(
      { ...could, findings: ["none", "a.ts:1 - x"], unverifiable: [{ criterion: "A", reason: "r" }], follow_ups: [{ title: "T" }] },
      { ...could, findings: { file: "b.ts", message: "y" }, unverifiable: [{ criterion: "B", reason: "r" }], follow_ups: [{ title: "T" }, { title: "U" }] },
    );
    expect(answer).toMatchObject({ findings: ["a.ts:1 - x", { file: "b.ts", message: "y" }], unverifiable: [{ criterion: "A", reason: "r" }, { criterion: "B", reason: "r" }], follow_ups: [{ title: "T" }, { title: "U" }] });
    expect(combineReviewAnswer({ ...could, findings: ["none"] }, { ...could, findings: "the total is wrong" }).answer).toMatchObject({ findings: ["the total is wrong"] });
  });

  it("two verdicts keep the findings and both summaries, and carry no list green CI could read", () => {
    const { answer } = combineReviewAnswer({ verdict: "pass", summary: "ready to merge" }, { verdict: "needs-fix", summary: "s".repeat(900), findings: ["x"], unverifiable: [{ criterion: "AC2", reason: "r" }] });
    expect(answer).not.toHaveProperty("unverifiable");
    expect(answer).toMatchObject({ verdict: "unverifiable", verdicts_differ: true, findings: ["x"], not_checked: "AC2" });
    expect(answer!.summary).toBe(`Structured answer (pass): ready to merge\nFinal block (needs-fix): ${"s".repeat(260)}`);
  });

  it("\"could not check\" without a readable list in one place is not covered by the other place's list", () => {
    const listed = { verdict: "unverifiable", unverifiable: [{ criterion: "AC1", reason: "r" }] };
    for (const [structured, block] of [[{ verdict: "unverifiable" }, listed], [listed, { verdict: "unverifiable", unverifiable: ["AC2"] }]] as const) {
      const { answer } = combineReviewAnswer(structured, block);
      expect(answer).not.toHaveProperty("unverifiable");
      expect(answer).toMatchObject({ verdict: "unverifiable", not_checked: expect.stringContaining("AC1") });
    }
  });

  it("a block with no verdict word that lists unchecked points differs from a pass", () => {
    expect(combineReviewAnswer({ verdict: "pass" }, { unverifiable: [{ criterion: "AC1", reason: "r" }] }).answer).toMatchObject({ verdict: "unverifiable", verdicts_differ: true, not_checked: "AC1" });
  });

  it("a block with no verdict word is not a second verdict, and its note is kept", () => {
    const out = combineReviewAnswer({ verdict: "needs-fix" }, { done: "half", next: "the rest", paths: ["a.ts"] });
    expect(out.differ).toBeUndefined();
    expect(out.answer).toEqual({ verdict: "needs-fix", done: "half", next: "the rest", paths: ["a.ts"] });
  });

  it("with no structured answer only what is stricter than a pass stands", () => {
    const alone = (block: Record<string, unknown>) => combineReviewAnswer(undefined, block).answer;
    for (const block of [{ verdict: "pass" }, { verdict: " PASS " }, { verdict: "unverifiable", unverifiable: [{ criterion: "c" }] }, { verdict: "unverifiable", findings: ["none"], unverifiable: [{ criterion: "c" }] }]) expect(alone(block), JSON.stringify(block)).toBeUndefined();
    for (const block of [{ verdict: "needs-fix" }, { verdict: "fail" }, { verdict: "unverifiable", findings: ["x"] }, { verdict: "checkpoint" }, { done: "half" }, { verdict: "unverifiable" }, { verdict: "unverifiable", unverifiable: ["AC1"] }]) expect(alone(block), JSON.stringify(block)).toEqual(block);
    expect(combineReviewAnswer(undefined, undefined).answer).toBeUndefined();
  });

  it("an answer that cannot be used leaves a needs-fix or fail block standing, and nothing that could count as a pass", () => {
    for (const verdict of ["needs-fix", "fail"]) expect(combineReviewAnswer(null, { verdict }).answer).toEqual({ verdict });
    for (const block of [{ verdict: "pass" }, { verdict: "unverifiable", unverifiable: [{ criterion: "c" }] }, undefined]) expect(combineReviewAnswer(null, block).answer).toBeUndefined();
  });
});
