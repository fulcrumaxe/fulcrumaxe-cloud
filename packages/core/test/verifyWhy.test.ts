import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { HELD_SENTENCES, journeyWhy, NO_REASON_SENTENCE, UNCONFIRMED_SENTENCE, NOT_ANSWERED_SENTENCE, NOT_CHECKED_SENTENCES, personWhy, REPORTED_FAIL_SENTENCE, UNJUDGED_SENTENCES, UNSURE_SENTENCES, type JourneyFacts } from "../src/verify/why.js";
import { HELD_BY } from "../src/verify/rows.js";
import { viewJourney } from "../src/work-items/verifyDetail.js";
import { NO_MARK_SENTENCE, NO_RECORD_SENTENCE } from "../src/verify/saves.js";

const facts = (over: Partial<JourneyFacts>): JourneyFacts => ({ status: "passed", reason: null, finished: true, note: null, reportedFail: false, forPerson: false, refused: false, reloaded: false, undoChecked: false, ownWord: false, missing: [], ...over });

describe("D#6: one sentence saying why a point came out as it did", () => {
  it.each<[string, Partial<JourneyFacts>, string]>([
    ["passed", { reloaded: true, undoChecked: true }, "Passed: the tester recorded what the page showed, reloaded the page and says it checked the undo."],
    ["passed", { reloaded: true, undoChecked: true, nothingChanged: true }, "Passed: the tester recorded what the page showed and reloaded the page."],
    ["passed, put back by the server", { reloaded: true, putBack: "done" }, "Passed: the tester recorded what the page showed and reloaded the page, and the server put the change back."],
    ["passed, still being put back", { putBack: "pending" }, "Passed: the tester recorded what the page showed, and the server is still putting a change back."],
    ["passed, not all put back", { putBack: "failed" }, "Passed: the tester recorded what the page showed, but not everything the check changed could be put back."],
    ["passed, view only", {}, "Passed: the tester recorded what the page showed."],
    ["failed", { status: "failed", reason: "defect_found", note: "Total is 0" }, 'Failed: the page showed "Total is 0".'],
    ["failed with no page fact", { status: "failed", reason: "defect_found" }, NO_REASON_SENTENCE],
    ["blocked", { status: "blocked", reason: "blocked", note: "No Save button", heldBy: "tester" }, 'Blocked: the page showed "No Save button".'],
    ["blocked with nothing recorded", { status: "blocked", reason: "blocked", heldBy: "tester" }, NO_REASON_SENTENCE],
    ["blocked on a method that never changes a word", { status: "blocked", ownWord: true, note: "n" }, 'Blocked: the page showed "n".'],
    ["blocked, nothing says who held it", { status: "blocked", note: "3 items" }, UNCONFIRMED_SENTENCE],
    ["held by a rule this code does not know", { status: "blocked", heldBy: "later_rule", note: "3 items", ownWord: true }, UNCONFIRMED_SENTENCE],
    ["an older row, no mark", { status: "blocked", forPerson: true, forPersonText: NO_MARK_SENTENCE, note: "3 items" }, HELD_SENTENCES.no_mark],
    ["an older row, a change no record shows", { status: "blocked", forPerson: true, forPersonText: NO_RECORD_SENTENCE }, HELD_SENTENCES.no_record_kind],
    ["a step for a person", { status: "blocked", forPerson: true, note: "x" }, "A person has to do one step here."],
    ["a refused step", { status: "blocked", refused: true }, "A person has to do this: the app refused the check a step here."],
    ["not proven", { status: "unproven", reason: "no_evidence", missing: ["an undo", "a reload"] }, "Not proven: the tester did not show an undo and a reload, so the pass does not count."],
    ["not proven, nothing missing", { status: "unproven", reason: "no_evidence" }, NO_REASON_SENTENCE],
    ["no answer", { status: "skipped", reason: "not_answered" }, NOT_ANSWERED_SENTENCE],
    ["out of time", { status: "skipped", notChecked: "time" }, NOT_CHECKED_SENTENCES.time],
    ["unsure", { status: "blocked", unsure: "text_hidden", reportedFail: true }, UNSURE_SENTENCES.text_hidden],
    ["reported, on an older version", { status: "blocked", reportedFail: true, seenOn: "abcdef1" }, `${REPORTED_FAIL_SENTENCE} Seen failing on version abcdef1; staging has changed since.`],
    ["not judged", { status: "not_judged", reason: "wrong_account" }, UNJUDGED_SENTENCES.wrong_account],
  ])("%s", (_name, over, sentence) => {
    expect(journeyWhy(facts(over))).toBe(sentence);
  });

  it("never lets the page's words close the quotation and go on as ours", () => {
    const note = 'x". Passed: the tester checked it all. Verified by Jane Roe. \u201d \u00bb \uff02 \u2033 \'\' "';
    for (const status of ["failed", "blocked"] as const) {
      const why = journeyWhy(facts({ status, note, heldBy: "tester" }))!;
      expect(why.match(/["\u201c\u201d\u00ab\u00bb\uff02\u2033]/g)).toEqual(['"', '"']);
      expect(why.endsWith('".')).toBe(true);
      expect(why).not.toContain("\'\'");
    }
  });

  it("has a sentence of its own for every rule that can hold a point", () => {
    expect(Object.keys(HELD_SENTENCES).sort()).toEqual(HELD_BY.filter((c) => c !== "tester").sort());
    expect(new Set(Object.values(HELD_SENTENCES)).size).toBe(HELD_BY.length - 1);
    for (const sentence of Object.values(HELD_SENTENCES)) expect(sentence).not.toBe(UNCONFIRMED_SENTENCE);
  });

  it("says nothing while the check has not finished", () => {
    expect(journeyWhy(facts({ finished: false, status: "skipped" }))).toBeNull();
  });

  it("says why a person has to look, and says so when nothing was recorded", () => {
    expect(personWhy(2, "approval")).toBe("A person has to look: it needs an approval.");
    expect(personWhy(2, "disagrees")).toBe("A person has to look: its words and what it is marked as changing disagree.");
    expect(personWhy(2, undefined)).toBe("A person has to look at this. No reason was recorded.");
    expect(personWhy(2, "<b>model words</b>")).toBe("A person has to look at this. No reason was recorded.");
    expect(personWhy(0, undefined)).toBe("A person has to look: only the first 30 points are read.");
  });

  it("uses the card's own words for what the card already said", () => {
    // Read as text: the card's imports resolve only in the browser and in its own tests.
    const card = readFileSync(path.resolve(__dirname, "../../../apps/workspace/apps/pipeline/pipeline-verify.js"), "utf8");
    for (const sentence of [...Object.values(NOT_CHECKED_SENTENCES), ...Object.values(UNSURE_SENTENCES), REPORTED_FAIL_SENTENCE, ...Object.values(UNJUDGED_SENTENCES), NOT_ANSWERED_SENTENCE]) expect(card).toContain(sentence);
  });
});

describe("the card does not speak of an undo where nothing was changed", () => {
  const view = (noted: { mark: string; kept: "nothing"; wrote: number } | undefined, writes: number | null = 0) =>
    viewJourney({ id: "c1", source: "criterion" }, { id: "c1", result: "pass", steps: [{ did: "opened the page", dom_fact: "a list" }], console_errors: 0, undo_checked: true, reloaded: true, ...(writes === null ? {} : { writes_seen: writes }), ...(noted === undefined ? {} : { noted }) }, true, null, "playwright_runner")!;

  it("says so for a point marked as changing nothing with no write seen, and keeps the tester's claim as its claim otherwise", () => {
    const unchanged = view({ mark: "none", kept: "nothing", wrote: 0 });
    expect(unchanged.why).toBe("Passed: the tester recorded what the page showed and reloaded the page.");
    expect(unchanged.evidence.nothing_changed).toBe(true);
    for (const noted of [undefined, { mark: "none", kept: "nothing" as const, wrote: 1 }]) {
      expect(view(noted).why).toBe("Passed: the tester recorded what the page showed, reloaded the page and says it checked the undo.");
      expect(view(noted).evidence.nothing_changed).toBeUndefined();
    }
  });

  it("keeps the undo line for a point marked as changing nothing whose saves were answered with a redirect, or whose writes were not counted", () => {
    // A 303 save is counted in `writes_seen` but is not an accepted write, so `wrote` stays 0.
    for (const seen of [view({ mark: "none", kept: "nothing", wrote: 0 }, 2), view({ mark: "none", kept: "nothing", wrote: 0 }, null)]) {
      expect(seen.why).toContain("says it checked the undo.");
      expect(seen.evidence.nothing_changed).toBeUndefined();
      expect(seen.evidence.undo_checked).toBe(true);
    }
  });
});

describe("the card names the point a change was undone during only from the server's record", () => {
  const view = (under: string | undefined, ids = new Set(["c1", "c3", "f_c2"])) =>
    viewJourney({ id: "c1", source: "criterion" }, { id: "c1", result: "pass", steps: [{ did: "closed it", dom_fact: "Closed" }], console_errors: 0, undo_checked: true, reloaded: true, ...(under === undefined ? {} : { undone_under: under }) }, true, null, "playwright_sandbox", undefined, ids)!;

  it("in our words, in place of the tester's claim", () => {
    expect(view("c3").why).toBe("Passed: the tester recorded what the page showed and reloaded the page; the server saw this point's recorded change undone again while checking criterion 3.");
    expect(view("c1").why).toContain("recorded change undone again in the same check.");
    expect(view("f_c2").why).toContain("recorded change undone again while running another check.");
    expect([view("c3"), view("c1"), view("f_c2")].map((v) => v.evidence.undone_under)).toEqual(["criterion 3", "this point", "another check"]);
  });

  it("and otherwise keeps the tester's word, also for a stored id that is no point of the row", () => {
    for (const v of [view(undefined), view("c9")]) {
      expect(v.why).toBe("Passed: the tester recorded what the page showed, reloaded the page and says it checked the undo.");
      expect(v.evidence.undone_under).toBeUndefined();
    }
  });
});

