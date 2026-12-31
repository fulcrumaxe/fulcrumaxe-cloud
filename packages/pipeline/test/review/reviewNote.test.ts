import { describe, expect, it } from "vitest";
import { joinReviewNotes, mergeReviewNote, readReviewNote, reviewNoteParts, type ReviewNote } from "@fx/core/src/work-items/reviewNote.js";
import { assembleReviewNotePrompt } from "../../src/build/continuation.js";

/** [unit] The note a reviewer's second run answers: the stored note counts in full, and only what reached the prompt can be answered. */
const BASE = "head\nEnd your final message with this block, and nothing after it:\n{}";
const seen = (note: ReviewNote) => assembleReviewNotePrompt(BASE, reviewNoteParts(note, "s"));
const all = (note: ReviewNote) => new Set([...note.findings.map((_, i) => `F${i + 1}`), ...note.open.map((_, i) => `O${i + 1}`)]);
const PASS = { verdict: "pass", findings: [] as string[], summary: "looked" };
const answerAll = (note: ReviewNote) => ({
  ...PASS,
  answered: note.open.map((_, i) => ({ id: `O${i + 1}`, checked: true, result: "checked, fine" })),
  refuted: note.findings.map((_, i) => ({ id: `F${i + 1}`, reason: "not a defect" })),
});

describe("the first run's note and the second run's answer", () => {
  it("long findings do not push the open points out of the prompt, and a finding that did not fit cannot be refuted", () => {
    const note = { findings: Array.from({ length: 5 }, (_, i) => `finding ${i} ${"x".repeat(850)}`), open: ["tenant isolation not checked", "migration not run"], checked: [] };
    const { prompt, shown } = seen(note);
    expect(prompt).toContain("O1: tenant isolation not checked");
    expect(prompt).toContain("O2: migration not run");
    expect(shown).toContain("F1");
    expect(shown).not.toContain("F5");
    const out = mergeReviewNote(answerAll(note), note, new Set(shown));
    expect(out.verdict).toBe("needs-fix");
    expect((out.findings as string[]).some((f) => f.includes("finding 4 "))).toBe(true);
  });

  it("open points that did not fit count as not answered: a pass over them goes to a person", () => {
    const note = { findings: [], open: Array.from({ length: 30 }, (_, i) => `open check number ${i} ${"y".repeat(150)}`), checked: [] };
    const { shown } = seen(note);
    expect(shown.length).toBeGreaterThan(10);
    expect(shown.length).toBeLessThan(30);
    const out = mergeReviewNote(answerAll(note), note, new Set(shown));
    expect(out.verdict).toBe("review_incomplete");
    expect((out.unverifiable as Array<{ criterion: string }>)[0]!.criterion).toContain(`O${shown.length + 1}: `);
  });

  it("a pass needs an answer to every open point; with all answered and every finding refuted it stays a pass", () => {
    const note = { findings: ["the total is wrong"], open: ["not run"], checked: ["read"] };
    expect(mergeReviewNote(answerAll(note), note, all(note)).verdict).toBe("pass");
    for (const answered of [undefined, [], [{ id: "O1", result: "done" }], [{ id: "O1", checked: 1 }], [{ id: "O2", checked: true }]]) {
      const out = mergeReviewNote({ ...answerAll(note), answered, findings: ["a small remark"] }, note, all(note));
      expect(out, JSON.stringify(answered)).toMatchObject({ verdict: "review_incomplete", said_verdict: "pass", findings: ["a small remark"] });
      expect(out.summary).toContain("O1: not run");
    }
    // An open point outranks a finding, and the findings are kept. With the point answered, a finding stands: "fail" stays "fail".
    expect(mergeReviewNote(PASS, note, all(note))).toMatchObject({ verdict: "review_incomplete", findings: ["(found by the first run) the total is wrong"] });
    const answered = [{ id: "O1", checked: true, result: "ran it" }];
    expect(mergeReviewNote({ verdict: "PASS", answered }, note, all(note)).verdict).toBe("needs-fix");
    expect(mergeReviewNote({ verdict: " FAIL ", answered }, note, all(note)).verdict).toBe("fail");
  });

  it("a debater answers each finding of the first run: one it neither refutes nor shows holds the review, never a pass", () => {
    const note = { findings: ["the draft is lost", "a second thing"], open: [], checked: [] };
    const merged = (envelope: Record<string, unknown>, proven: string[]) => mergeReviewNote(envelope, note, all(note), new Set(proven));
    // Ignored: held, whatever word the second run wrote.
    expect(merged(PASS, [])).toMatchObject({ verdict: "review_incomplete", said_verdict: "pass" });
    expect(merged({ ...PASS, verdict: "needs-fix" }, ["F1"])).toMatchObject({ verdict: "review_incomplete" });
    // Every finding refuted or shown: the refuted one is gone, the shown one stands.
    expect(merged({ ...PASS, refuted: [{ id: "F2", reason: "true but not severe" }] }, ["F1"])).toMatchObject({ verdict: "needs-fix", findings: ["(found by the first run) the draft is lost"] });
    expect(merged({ ...PASS, refuted: [{ id: "F1", reason: "no" }, { id: "F2", reason: "no" }] }, []).verdict).toBe("pass");
    // A name the prompt did not carry cannot be answered by showing it.
    expect(mergeReviewNote(PASS, note, new Set(["F1"]), new Set(["F1", "F2"])).verdict).toBe("review_incomplete");
  });

  it("an answer with no result, or one contradicted by another for the same point, leaves the point open; what was claimed is shown", () => {
    const note = { findings: [], open: ["not run"], checked: [] };
    const yes = { id: "O1", checked: true, result: "ran it, green" };
    for (const answered of [[{ id: "O1", checked: true }], [{ id: "O1", checked: true, result: "  " }], [{ id: "O1", checked: true, result: true }], [yes, { id: "O1", checked: false }], [{ id: "o1", result: "could not" }, yes]]) {
      expect(mergeReviewNote({ ...PASS, answered }, note, all(note)).verdict, JSON.stringify(answered)).toBe("review_incomplete");
    }
    const out = mergeReviewNote({ ...PASS, answered: [yes] }, note, all(note));
    expect(out.verdict).toBe("pass");
    expect(out.summary).toContain("Open points it says it checked: O1: ran it, green.");
  });

  it("an open list of a kind that cannot be read counts as one point not kept", () => {
    for (const open of [3, true, false]) {
      const note = readReviewNote({ findings: [], open, checked: [] })!;
      expect(note, String(open)).toMatchObject({ open: [], unkept: 1 });
      expect(readReviewNote(note)).toEqual(note);
      expect(mergeReviewNote(PASS, note, all(note)).verdict).toBe("review_incomplete");
    }
    expect(readReviewNote({ findings: [], open: null, checked: [] })).toBeNull();
  });

  it("the second run's own summary comes first, and a long list of checks is cut", () => {
    const note = { findings: [], open: [], checked: Array.from({ length: 30 }, () => `checked ${"z".repeat(400)}`) };
    const summary = mergeReviewNote(PASS, note, new Set()).summary as string;
    expect(summary.startsWith("This run: looked")).toBe(true);
    expect(summary.length).toBeLessThan(800);
  });

  it("points beyond what is kept cannot be answered, however often the note is read again", () => {
    const note = readReviewNote({ findings: [], open: Array.from({ length: 33 }, (_, i) => `p${i}`), checked: [] })!;
    expect(note.open).toHaveLength(30);
    expect(readReviewNote(note)).toEqual(note);
    expect(mergeReviewNote(answerAll(note), note, all(note)).verdict).toBe("review_incomplete");
  });

  it("notes of a chain are joined oldest first, the same entry once", () => {
    const joined = joinReviewNotes([
      { findings: ["a"], open: ["x"], checked: [] },
      { findings: ["a", "b"], open: ["y"], checked: ["c"] },
    ]);
    expect(joined).toEqual({ findings: ["a", "b"], open: ["x", "y"], checked: ["c"] });
  });
});
