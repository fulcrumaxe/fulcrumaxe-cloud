// apps/workspace/test/pipeline-verify.test.mjs
//
// D#749 V4b: the verify section of the Pipeline item card (pipeline-insight.js, pure half) on the repo's contract fixtures. The DOM half (real clicks, reload,
// the setting turned off, the badge pixels, the three viewports) is in e2e/pipeline-verify.spec.ts.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildInsight } from "../apps/pipeline/pipeline-insight.js";
import { verifySection, verifySourceView, verifyAttemptView, verifyPersonView, VERIFY_REFUSED_LEAD, VERIFY_REPORTED_FAIL_SENTENCE, VERIFY_UNSURE_SENTENCES, VERIFY_SANDBOX_SIGN_IN_SENTENCE, VERIFY_BUG_LABEL, VERIFY_DETAIL_SENTENCES, VERIFY_HEADING, VERIFY_HOLD_SENTENCES, VERIFY_METHOD_WORDS, VERIFY_REASON_SENTENCES, VERIFY_REASON_UNKNOWN, VERIFY_STATUS_WORDS, VERIFY_STEP_WORDS } from "../apps/pipeline/pipeline-verify.js";

const PACKAGES = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "packages");
const fx = (name) => JSON.parse(readFileSync(join(PACKAGES, "api", "fixtures", "v1", "getWorkItemActivity", name), "utf8"));
const BUG = "6b1f6c1e-3f5a-4e0e-9a55-0a7b1c2d3e11";

/** The closed reason list, read from the store that owns it, so a reason added there without a sentence here fails this file. */
function coreList(name) {
  const src = readFileSync(join(PACKAGES, "core", "src", "verify", "rows.ts"), "utf8");
  const m = src.match(new RegExp(`export const ${name} = \\[([^\\]]*)\\] as const`));
  if (!m) throw new Error(`no ${name} in rows.ts`);
  return [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
}
const row = (over) => ({ verify: { status: "unverified", reason: "run_failed", method: "playwright_runner", journeys: null, account: null, bug_item_id: null, pr_number: 57, at: "2026-11-10T12:00:00.000Z", ...over } });

describe("D#749 V4b: verify section words", () => {
  it("has a plain sentence for each of the 21 closed reasons, and no others", () => {
    const codes = coreList("VERIFY_REASON_CODES");
    expect(codes).toHaveLength(21);
    expect(Object.keys(VERIFY_REASON_SENTENCES).sort()).toEqual([...codes].sort());
    for (const code of codes) {
      const s = verifySection(row({ reason: code }));
      expect(s.reason, code).toBe(VERIFY_REASON_SENTENCES[code]);
      expect(s.reason, code).not.toMatch(/_|null|undefined/);
      expect(s.reason.endsWith("."), code).toBe(true);
    }
    expect(new Set(Object.values(VERIFY_REASON_SENTENCES)).size).toBe(21);
  });

  it("names every method with words, and the same methods the store allows", () => {
    expect(Object.keys(VERIFY_METHOD_WORDS).sort()).toEqual(coreList("VERIFY_METHODS").sort());
    for (const [id, label] of Object.entries(VERIFY_METHOD_WORDS)) {
      expect(verifySection(row({ method: id })).method).toEqual({ id, label });
      expect(label).not.toMatch(/_/);
    }
  });

  it("covers every row status", () => {
    expect(Object.keys(VERIFY_STATUS_WORDS).sort()).toEqual(coreList("VERIFY_ROW_STATUSES").sort());
  });
});

describe("D#749: the detail line beside an unverified reason", () => {
  it("has a plain sentence for each closed detail code the store allows, and no others", () => {
    const codes = coreList("VERIFY_DETAIL_CODES");
    expect(Object.keys(VERIFY_DETAIL_SENTENCES).sort()).toEqual([...codes].sort());
    for (const code of codes) {
      const s = verifySection(row({ reason: "run_failed", detail: code }));
      expect(s.detail, code).toBe(VERIFY_DETAIL_SENTENCES[code]);
      expect(s.detail, code).not.toMatch(/_|null|undefined/);
      expect(s.detail.endsWith("."), code).toBe(true);
    }
  });

  it("draws no line for no detail, an unknown code, or a row that is not unverified", () => {
    for (const detail of [null, undefined, "", "push_failed", "__proto__", 3]) expect(verifySection(row({ detail })).detail, String(detail)).toBeNull();
    expect(verifySection(row({ status: "verified", reason: null, detail: "verify_answer_missing" })).detail).toBeNull();
  });

  it("the tool-less run: no browser server names the browser and the sign-in line tells the person what to run", () => {
    expect(verifySection(row({ detail: "verify_browser_unavailable" })).detail).toMatch(/test browser did not start/);
    expect(verifySection(row({ detail: "verify_signin_missing" })).detail).toMatch(/fx-runner verify-login/);
  });
});

describe("D#749 V4b: verify section states", () => {
  it("a verified row says so, with the method and the counts", () => {
    const s = verifySection(fx("200-verify-verified.json"));
    expect(s).toMatchObject({ heading: VERIFY_HEADING, status: "verified", reason: null, counts: "3 of 3 steps passed.", method: { id: "playwright_runner", label: "Playwright on your runner" }, bugItemId: null });
    expect(s.text.startsWith("Verified on the deployed app.")).toBe(true);
    expect(s.account).toBe("Signed in as the account set for checking.");
  });

  it("the account line is drawn only when the stored account check is matched; null, mismatch and unverifiable draw none", () => {
    expect(verifySection(fx("200-verify-verified-no-account-check.json")).account).toBeNull();
    for (const account of [null, undefined, "mismatch", "unverifiable", "yes", true]) expect(verifySection(row({ status: "verified", reason: null, account })).account, String(account)).toBeNull();
    expect(verifySection(row({ status: "verified", reason: null, account: "matched" })).account).toBe("Signed in as the account set for checking.");
  });

  it("says which criteria the browser covered and which were left to the code checks, as numbers only", () => {
    const s = verifySection(fx("200-verify-verified.json"));
    expect(s.criteria).toEqual({ browser: "Checked in the browser: criteria 1, 2, 4.", checks: "Left to the code checks and reviews: criterion 3.", person: null, unread: null });
    expect(verifySection(row({ status: "verified", reason: null, criteria: { browser: [], checks: [2, 3] } })).criteria).toEqual({ browser: null, checks: "Left to the code checks and reviews: criteria 2, 3.", person: null, unread: null });
    for (const criteria of [undefined, null, "x", {}, { browser: [], checks: [] }, { browser: ["1; DROP", -1, 99, 1.5], checks: "no" }]) expect(verifySection(row({ status: "verified", reason: null, criteria })).criteria, JSON.stringify(criteria)).toBeNull();
  });
  it("a pass with points left for a person says so in its first line and lists them; it never reads as fully checked", () => {
    const part = (n, person) => verifySection(row({ status: "verified", reason: null, left_for_person: n, criteria: { browser: [1], checks: [], person } }));
    expect(part(2, [2, 3]).text).toMatch(/^Verified in part on the deployed app: 2 left for a person\./);
    expect(part(2, [2, 3]).criteria.person).toBe("Left for a person to check: criteria 2, 3.");
    expect(part(1, [4]).text).toMatch(/^Verified in part on the deployed app: 1 left for a person\./);
    // With the browser's count known, both numbers are said.
    expect(verifySection(row({ status: "verified", reason: null, journeys: { total: 3, passed: 3, failed: 0, other: 0 }, left_for_person: 2 })).text).toMatch(/^Verified in part on the deployed app: 3 points checked, 2 left for a person\./);
    // A check with nothing for the browser says so with the same two numbers, and is not a failure.
    const none = verifySection(row({ reason: "no_visible_journeys", left_for_person: 2 }));
    expect(none.reason).toMatch(/^0 points checked, 2 left for a person\. /);
    expect(none.status).toBe("unverified");
    // None left, or a row from before the count was recorded, reads as it always did.
    for (const n of [0, undefined, "2", -1]) expect(part(n, []).text, String(n)).toMatch(/^Verified on the deployed app\./);
    // A failed check keeps its own first line; the points are still listed.
    const failed = verifySection(row({ status: "failed", reason: null, left_for_person: 1, criteria: { browser: [1], checks: [], person: [2] } }));
    expect(failed.text).toMatch(/^Failed/);
    expect(failed.criteria.person).toBe("Left for a person to check: criterion 2.");
  });
  it("a no_visible_journeys row reads as not checked in a browser, with no counts", () => {
    const s = verifySection(row({ status: "unverified", reason: "no_visible_journeys", criteria: { browser: [], checks: [1, 2] } }));
    expect(s.reason).toBe(VERIFY_REASON_SENTENCES.no_visible_journeys);
    expect(s.counts).toBeNull();
  });
  it("a failed row says so, counts the failures and offers the bug item", () => {
    const s = verifySection(fx("200-verify-failed.json"));
    expect(s).toMatchObject({ status: "failed", counts: "1 of 3 steps passed, 2 failed.", bugItemId: BUG, method: { id: "chrome_runner" } });
  });

  it("a failed row with no bug item, or an id that is not an id, offers none", () => {
    expect(verifySection(row({ status: "failed", reason: null, journeys: { total: 2, passed: 1, failed: 1, other: 0 }, bug_item_id: null })).bugItemId).toBeNull();
    expect(verifySection(row({ status: "failed", reason: null, bug_item_id: "../../etc/passwd" })).bugItemId).toBeNull();
    expect(verifySection(row({ status: "verified", reason: null, bug_item_id: BUG })).bugItemId).toBeNull();
  });

  it("an unverified row gives the reason sentence and no counts, even if counts were sent", () => {
    const s = verifySection(fx("200-verify-unverified-wrong-account.json"));
    expect(s).toMatchObject({ status: "unverified", reason: VERIFY_REASON_SENTENCES.wrong_account, counts: null, bugItemId: null, account: null });
    expect(verifySection(row({ journeys: { total: 3, passed: 3, failed: 0, other: 0 } })).counts).toBeNull();
  });

  it("a row that has not started reads waiting to start, with no reason, no method, no time and no code", () => {
    for (const status of ["pending", "deploying"]) {
      const s = verifySection(row({ status, reason: "deploy_failed", method: "chrome_runner" }));
      expect(s).toMatchObject({ status: "waiting", text: "Waiting to start.", reason: null, method: null, counts: null, bugItemId: null });
      expect(JSON.stringify(s)).not.toMatch(/deploy_failed|chrome_runner|pending|deploying/);
    }
    expect(verifySection(fx("200-verify-waiting.json")).text).toBe("Waiting to start.");
  });

  it("a waiting row held by a hold or waiting for room says why, in a fixed sentence and with when the wait began; never the code", () => {
    const codes = [...coreList("VERIFY_HOLD_REASONS"), ...coreList("VERIFY_RUN_WAITS")];
    expect(codes).toEqual(["unconfigured", "run_over_daily", "daily_cap", "daily_count", "needs_sign_in", "account_budget", "sandbox_capacity", "sandbox_restart"]);
    expect(VERIFY_HOLD_SENTENCES.sandbox_restart).toBe("The check's sandbox did not start. It is being tried again by itself.");
    expect(Object.keys(VERIFY_HOLD_SENTENCES).sort()).toEqual([...codes].sort());
    expect(new Set(Object.values(VERIFY_HOLD_SENTENCES)).size).toBe(codes.length);
    for (const status of ["pending", "deploying"]) {
      for (const code of codes) {
        const s = verifySection(row({ status, reason: null, hold: { reason: code, since: "2026-11-10T11:30:00.000Z" } }));
        expect(s.status, code).toBe("waiting");
        expect(s.text).toBe("Waiting to start.");
        expect(s.hold.startsWith(VERIFY_HOLD_SENTENCES[code]), code).toBe(true);
        expect(s.hold).toMatch(/Waiting since .+\.$/);
        expect(s.hold).not.toMatch(/_|null|undefined|Invalid/);
        expect(VERIFY_HOLD_SENTENCES[code]).not.toMatch(/_/);
      }
    }
    const fixture = verifySection(fx("200-verify-waiting-held.json"));
    expect(fixture.hold.startsWith(VERIFY_HOLD_SENTENCES.daily_cap)).toBe(true);
  });

  it("D#6: a check held by the day's count shows the server's sentence, and its own words without one", () => {
    const held = (sentence) => verifySection(row({ status: "deploying", reason: null, hold: { reason: "daily_count", since: "2026-11-10T11:30:00.000Z", ...(sentence === undefined ? {} : { sentence }) } })).hold;
    expect(held("7 checks have run for this repository today.").startsWith("7 checks have run for this repository today.")).toBe(true);
    expect(held().startsWith(VERIFY_HOLD_SENTENCES.daily_count)).toBe(true);
  });

  it("no hold line without a known reason, and none on a row that has started or finished (a stale hold is not shown)", () => {
    expect(verifySection(fx("200-verify-waiting.json")).hold).toBeNull();
    expect(verifySection(row({ status: "pending", reason: null, hold: { reason: "from_the_future", since: "2026-11-10T11:30:00.000Z" } })).hold).toBeNull();
    expect(verifySection(row({ status: "pending", reason: null, hold: "daily_cap" })).hold).toBeNull();
    for (const status of ["running", "verified", "failed", "unverified"]) {
      expect(verifySection(row({ status, hold: { reason: "daily_cap", since: "2026-11-10T11:30:00.000Z" } })).hold, status).toBeNull();
    }
    // A reason with no readable time still gives the sentence, never a blank "since".
    const noTime = verifySection(row({ status: "deploying", reason: null, hold: { reason: "unconfigured", since: "not a date" } }));
    expect(noTime.hold).toBe(VERIFY_HOLD_SENTENCES.unconfigured);
  });

  it("bug 176: a row that waits for its turn or for a sibling shows the server's sentence as given, in place of the bare waiting", () => {
    const turn = verifySection(fx("200-verify-waits-for-turn.json"));
    expect(turn).toMatchObject({ status: "waiting", text: fx("200-verify-waits-for-turn.json").verify.waits_for.sentence, together: null });
    expect(turn.text).toMatch(/^Waits for issue #4242's check to finish\./);
    const sib = verifySection(fx("200-verify-waits-for-sibling.json"));
    expect(sib).toMatchObject({ status: "waiting", text: fx("200-verify-waits-for-sibling.json").verify.waits_for_sibling.sentence });
    // Both present: the turn comes first. Held rows only; a started or finished row keeps its own words.
    expect(verifySection(row({ status: "pending", reason: null, waits_for: { pr_number: 1, issue_number: null, sentence: "A." }, waits_for_sibling: { pr_number: null, key: "k", sentence: "B." } })).text).toBe("A.");
    for (const status of ["running", "verified", "failed", "unverified"]) {
      expect(verifySection(row({ status, waits_for: { pr_number: 1, issue_number: 2, sentence: "A." } })).text, status).not.toBe("A.");
    }
    // Unreadable values draw nothing: the row reads as it does without the field.
    for (const bad of [null, "x", 3, {}, { sentence: "" }, { sentence: "  " }, { sentence: 5 }, { sentence: "x".repeat(301) }]) {
      const s = verifySection(row({ status: "pending", reason: null, waits_for: bad, waits_for_sibling: bad, with_sibling: bad }));
      expect(s.text, JSON.stringify(bad)).toBe("Waiting to start.");
      expect(s.together, JSON.stringify(bad)).toBeNull();
    }
  });

  it("a merged item with no check although one is due shows the server's sentence in place of the bare waiting", () => {
    const sentence = "Not checked: the merged pull request could not be matched to this request.";
    expect(verifySection(row({ status: "pending", reason: null, not_opened: { sentence } }))).toMatchObject({ status: "waiting", text: sentence });
  });

  it("bug 176: a child checked with its sibling shows the shared verdict and the together sentence; absent, nothing is added", () => {
    const f = fx("200-verify-with-sibling.json");
    const s = verifySection(f);
    expect(s.together).toBe(f.verify.with_sibling.sentence);
    expect(s.together).toBe("Checked together with #58, which merged last and included this merge.");
    expect(s).toMatchObject({ status: "verified", counts: "2 of 2 steps passed." });
    expect(s.text.startsWith("Verified on the deployed app.")).toBe(true);
    const plain = verifySection(fx("200-verify-verified.json"));
    expect(plain.together).toBeNull();
    expect(plain.text).toBe(verifySection({ verify: { ...fx("200-verify-verified.json").verify, waits_for: undefined } }).text);
    expect(verifySection(fx("200-verify-waiting.json")).text).toBe("Waiting to start.");
  });

  it("a running row says it is being checked and shows its method", () => {
    expect(verifySection(fx("200-verify-running.json"))).toMatchObject({ status: "running", reason: null, method: { id: "playwright_runner" } });
    expect(verifySection(fx("200-verify-running.json")).text.startsWith("Being checked now.")).toBe(true);
  });

  it("a reason this build does not know gets the general sentence and never its code", () => {
    const s = verifySection(row({ reason: "from_the_future" }));
    expect(s.reason).toBe(VERIFY_REASON_UNKNOWN);
    expect(JSON.stringify(s)).not.toContain("from_the_future");
    expect(verifySection(row({ reason: null })).reason).toBe(VERIFY_REASON_UNKNOWN);
  });

  it("draws nothing for an answer without it or with a malformed one", () => {
    expect(verifySection(fx("200-ok.json"))).toBeNull();
    for (const verify of [undefined, null, "x", 3, [], {}, { status: "bogus" }, { status: 5 }]) expect(verifySection({ verify })).toBeNull();
    expect(verifySection(null)).toBeNull();
    expect(buildInsight(fx("200-ok.json")).verify).toBeNull();
    expect(buildInsight(fx("200-verify-failed.json")).verify.status).toBe("failed");
  });

  it("garbage counts and methods are left out rather than printed", () => {
    const s = verifySection(row({ status: "verified", reason: null, method: "hacked", journeys: { total: -1, passed: "3", failed: null } }));
    expect(s.counts).toBeNull();
    expect(s.method).toBeNull();
    expect(s.text).not.toMatch(/null|undefined|NaN/);
  });

  it("the bug item button label is plain words", () => {
    expect(VERIFY_BUG_LABEL).toBe("Open the bug item");
  });
});

describe("D#749: the journeys and steps of an attempt", () => {
  const detail = fx("200-verify-failed.json").verify.attempt_detail;

  it("words the undo as the tester's claim, and says nothing of it where nothing was changed", () => {
    const line = (evidence) => verifyAttemptView({ ...detail, journeys: [{ ...detail.journeys[0], evidence: { page_fact: true, reloaded: true, ...evidence } }] }).journeys[0].evidence;
    expect(line({ undo_checked: true })).toEqual(["Page fact seen: yes", "Undo: the tester says it checked it", "Reload checked: yes"]);
    expect(line({ undo_checked: true, nothing_changed: true })).toEqual(["Page fact seen: yes", "Reload checked: yes"]);
    expect(line({ undo_checked: true, undone_under: "criterion 3" })).toEqual(["Page fact seen: yes", "Undo: the server saw this point's recorded change undone again while checking criterion 3", "Reload checked: yes"]);
    expect(line({ undo_checked: true, undone_under: "this point" })[1]).toBe("Undo: the server saw this point's recorded change undone again in the same check");
    expect(line({ undo_checked: true, undone_under: "another check" })[1]).toBe("Undo: the server saw this point's recorded change undone again while running another check");
    expect(line({ undo_checked: true, undone_under: "<b>whatever</b>" })).toEqual(["Page fact seen: yes", "Undo: the tester says it checked it", "Reload checked: yes"]);
  });

  it("turns the server's attempt into journeys with a chip word, a title, evidence words and steps", () => {
    const v = verifyAttemptView(detail);
    expect(v.title).toBe("Attempt 2");
    expect(v.times).toMatch(/^Started .+\. Finished .+\. Times are for the whole attempt\.$/);
    expect(v.journeys.map((j) => [j.title, j.statusWord, j.stepsText])).toEqual([["Criterion 1", "Passed", "1 step recorded"], ["Criterion 2", "Failed", "2 steps recorded"]]);
    expect(v.journeys[1].evidence).toEqual(["Page fact seen: yes", "Undo checked: no", "Reload checked: no"]);
    expect(v.journeys[1].steps.map((s) => [s.index, s.resultWord, s.reason, s.note])).toEqual([[1, "Recorded", null, null], [2, "Failed", "A problem was found on this step.", "an error banner says: Could not save"]]);
    expect(v.attempts.map((a) => a.label)).toEqual(["Attempt 1: Not verified: the check could not be made", "Attempt 2: Failed: the deployed app has a problem"]);
  });

  it("D#6: standing journeys are named apart, and are not points", () => {
    const s = verifySection(row({ status: "verified", reason: null, journeys: { total: 5, passed: 5, failed: 0, other: 0, standing: 2 }, left_for_person: 2 }));
    expect(s.text).toMatch(/^Verified in part on the deployed app: 3 points checked, 2 left for a person\./);
    expect(s.text).toContain("Besides the points, 2 standing journeys passed.");
  });

  it("a step the tester only recorded is never called passed; the stopping step says so, and the journey line speaks of the journey", () => {
    const d = structuredClone(detail);
    d.journeys[1] = { ...d.journeys[1], status: "blocked", reason: "blocked", steps: [{ index: 1, label: "opened", result: "passed", reason: null, note: null }, { index: 2, label: "pressed Save", result: "not_passed", reason: "blocked", note: "a sign-in form is shown" }] };
    const j = verifyAttemptView(d).journeys[1];
    expect(j.statusWord).toBe("Blocked");
    expect(j.reason).toBe("The tester was stopped before finishing this journey.");
    expect(j.steps.map((s) => [s.resultWord, s.reason])).toEqual([["Recorded", null], ["Blocked here", "The tester was stopped on this step."]]);
    expect(JSON.stringify(verifyAttemptView(d))).not.toMatch(/get past/);
    for (const w of Object.values(VERIFY_STEP_WORDS)) expect(w).not.toBe("Passed");
  });

  it("a journey that was not judged says why in words, shows no evidence facts, and is never called passed", () => {
    for (const [reason, text] of [["wrong_account", /^Not judged: the account check failed\./], ["account_unverifiable", /^Not judged: the account check could not confirm/]]) {
      const d = structuredClone(detail);
      d.journeys[0] = { ...d.journeys[0], status: "not_judged", reason };
      const j = verifyAttemptView(d).journeys[0];
      expect(j.statusWord).toBe("Not judged");
      expect(j.reason).toMatch(text);
      expect(j.evidence).toEqual([]);
      expect(j.reason).not.toMatch(/_/);
    }
    const d = structuredClone(detail);
    d.journeys[0].status = "unproven";
    expect(verifyAttemptView(d).journeys[0].statusWord).toBe("Not proven");
  });

  it("a check made in parts says how far it is, and when the parts saw different versions", () => {
    const line = (status, progress) => verifyAttemptView({ ...detail, status, progress }).progress;
    expect(line("pending", { parts: 1, checked: 6, total: 14, commits_differ: false })).toBe("This check is made in parts: 6 of 14 points checked so far.");
    expect(line("verified", { parts: 3, checked: 14, total: 14, commits_differ: true })).toBe("Checked in 3 parts: 14 of 14 points. The app was updated between parts.");
    expect(line("pending", { parts: 1, checked: 6, total: 14, commits_differ: false, problem_part: 1 })).toBe("This check is made in parts: 6 of 14 points checked so far. Part 1 found a problem, the rest is still running.");
    expect(line("verified", { parts: 3, checked: 14, total: 14, commits_differ: true, asked_again: true })).toBe("Checked in 3 parts: 14 of 14 points. Some points were asked again because staging changed.");
    expect(line("failed", undefined)).toBeNull();
    expect(line("failed", { parts: "3", checked: 1, total: 2 })).toBeNull();
  });

  it("is on the section the card draws, and absent when the server sent none", () => {
    expect(verifySection(fx("200-verify-failed.json")).attempt.journeys).toHaveLength(2);
    expect(verifySection(fx("200-verify-verified.json")).attempt).toBeNull();
  });

  it("cuts and cleans model text, and drops what it does not know instead of drawing a code", () => {
    const hostile = structuredClone(detail);
    hostile.journeys[1].steps[0].label = "a\u0007b‮c " + "x".repeat(300);
    hostile.journeys[1].steps[1].note = "n".repeat(500);
    hostile.journeys.push({ ...hostile.journeys[0], id: "c9", status: "mystery" });
    hostile.journeys[0].steps[0].result = "mystery";
    const v = verifyAttemptView(hostile);
    expect(v.journeys).toHaveLength(2);
    expect(v.journeys[1].steps[0].label.length).toBeLessThanOrEqual(120);
    expect(v.journeys[1].steps[0].label).not.toMatch(/[\u0007‮]/);
    expect(v.journeys[1].steps[1].note.length).toBe(200);
    expect(v.journeys[0].steps).toHaveLength(0);
  });

  it("reads nothing from an answer that is not an attempt", () => {
    for (const bad of [null, "x", {}, { attempt: 1, status: "mystery", journeys: [] }, { attempt: 1, status: "failed", journeys: "no" }]) expect(verifyAttemptView(bad)).toBeNull();
  });
});

describe("D#6: points a check never reached", () => {
  const unchecked = (why) => ({ attempt: 1, status: "unverified", journeys: [{ id: "c1", source: "criterion", status: "passed", steps: [] }, { id: "c2", source: "criterion", status: "skipped", reason: "not_answered", not_checked: why, steps: [] }], attempts: [] });

  it.each([["time", "ran out of time"], ["steps", "all its steps"], ["calls", "all its model calls"], ["money", "all the money"], ["stopped", "stopped"], ["not_final", "tester ended"]])("names the point as not checked (%s), in plain words", (why, words) => {
    const j = verifyAttemptView(unchecked(why)).journeys[1];
    expect(j.statusWord).toBe("Not checked");
    expect(j.reason).toContain(words);
    expect(j.reason.startsWith("Not checked: ")).toBe(true);
    expect(j.evidence).toEqual([]);
  });

  it("says which limit ended the check, for each", () => {
    for (const code of ["run_timed_out", "run_step_limit", "run_call_limit", "run_money_limit", "answer_not_final"]) {
      const s = verifySection(row({ method: "playwright_sandbox", detail: code }));
      expect(s.detail, code).toBe(VERIFY_DETAIL_SENTENCES[code]);
      expect(s.detail, code).not.toMatch(/_|null|undefined/);
    }
  });
});

describe("D#6 P5: a check run in the sandbox", () => {
  const ends = { sandbox_stopped: "The check's sandbox stopped before it finished.", result_not_saved: null, repo_not_reachable: null, account_inactive: null, sandbox_not_started: null, run_timed_out: null, person_step: null, test_account_missing: null, test_account_not_member: null, test_account_not_allowed: null, target_not_allowed: null, sandbox_not_set_up: null, run_cancelled: "The check was cancelled before it finished." };

  it("has its own sentence for each way it ends", () => {
    for (const [code, exact] of Object.entries(ends)) {
      const s = verifySection(row({ method: "playwright_sandbox", detail: code }));
      expect(s.method.label, code).toBe("Playwright in the sandbox");
      expect(s.detail, code).toBe(VERIFY_DETAIL_SENTENCES[code]);
      expect(s.detail, code).not.toMatch(/_|null|undefined|runner/);
      if (exact) expect(s.detail).toBe(exact);
    }
    expect(new Set(Object.keys(ends).map((c) => VERIFY_DETAIL_SENTENCES[c])).size).toBe(Object.keys(ends).length);
  });

  it("never tells anyone to sign in on a runner when the app did not know its session", () => {
    const held = (method) => verifySection({ verify: { status: "pending", reason: null, method, journeys: null, account: null, bug_item_id: null, pr_number: 57, at: "2026-11-10T12:00:00.000Z", hold: { reason: "needs_sign_in", since: "2026-11-10T12:00:00.000Z" } } });
    expect(held("playwright_sandbox").hold.startsWith(VERIFY_SANDBOX_SIGN_IN_SENTENCE)).toBe(true);
    expect(held("playwright_sandbox").hold).not.toMatch(/runner/);
    expect(held("playwright_runner").hold).toMatch(/runner/);
  });

  it("names what the app refused, for the row and for a journey, and nothing when there is nothing", () => {
    expect(verifySection(row({ refused: ["POST workItemApprove", 7, ""] })).refused).toBe(VERIFY_REFUSED_LEAD + "POST workItemApprove.");
    expect(verifySection(row({})).refused).toBeNull();
    const attempt = { attempt: 1, status: "unverified", reason: "journey_blocked", method: "playwright_sandbox", started_at: null, finished_at: null, attempts: [], journeys: [{ id: "c1", source: "criterion", criterion: 1, status: "blocked", reason: "blocked", steps_done: 0, evidence: {}, console_errors: 0, steps: [], refused: ["GET billing"] }] };
    expect(verifyAttemptView(attempt).journeys[0].refused).toBe(VERIFY_REFUSED_LEAD + "GET billing.");
    // D#6 P5: a failure seen while something was refused is said as what it is, beside what was refused.
    const seen = { ...attempt, journeys: [{ ...attempt.journeys[0], reason: null, reported_fail: true }] };
    expect(verifyAttemptView(seen).journeys[0]).toMatchObject({ reason: VERIFY_REPORTED_FAIL_SENTENCE, refused: VERIFY_REFUSED_LEAD + "GET billing." });
    expect(verifyAttemptView({ ...seen, journeys: [{ ...seen.journeys[0], seen_on: "abc1234" }] }).journeys[0].reason).toBe(VERIFY_REPORTED_FAIL_SENTENCE + " Seen failing on version abc1234; staging has changed since.");
    // D#6: a fault seen on a look that could not be relied on says that, and never the code.
    for (const why of ["page_too_large", "text_hidden", "text_unseen"]) {
      const said = verifyAttemptView({ ...seen, journeys: [{ ...seen.journeys[0], seen_unsure: why }] }).journeys[0].reason;
      expect(said).toBe(VERIFY_UNSURE_SENTENCES[why]);
      expect(said).not.toContain(why);
    }
    // The tester's own "blocked" on such a point says why too, not only that it was blocked.
    expect(verifyAttemptView({ ...attempt, journeys: [{ ...attempt.journeys[0], reason: "blocked", seen_unsure: "text_unseen" }] }).journeys[0].reason).toBe(VERIFY_UNSURE_SENTENCES.text_unseen);
    const line = (patch) => verifyAttemptView({ ...attempt, journeys: [{ ...attempt.journeys[0], ...patch }] }).journeys[0].refused;
    expect(line({ refused: ["GET billing", "GET billing"], refused_more: true })).toBe(VERIFY_REFUSED_LEAD + "GET billing and more.");
    expect(line({ refused: undefined, refused_more: true })).toBe(VERIFY_REFUSED_LEAD + "more actions than can be listed here.");
    expect(line({ refused: Array.from({ length: 21 }, (_, i) => "GET n" + i) })).toMatch(/GET n19 and more\.$/);
    // D#6: a pass by looking alone says so to whoever approves.
    expect(verifyAttemptView({ ...attempt, journeys: [{ ...attempt.journeys[0], judged_without_acting: true }] }).journeys[0].lookedOnly).toBe("Judged by looking, nothing was clicked.");
    expect(verifyAttemptView(attempt).journeys[0].lookedOnly).toBe(null);
    // D#6: a step left to a person is not something the app refused.
    const left = verifyAttemptView({ ...attempt, journeys: [{ ...attempt.journeys[0], refused: undefined, for_person: "Pipeline: approve the item." }] }).journeys[0];
    expect(left).toMatchObject({ forPerson: "This step is for you: Pipeline: approve the item.", refused: null });
    // A step with no screen and no action to name is said plainly, with the point's title.
    const unnamed = verifyAttemptView({ ...attempt, journeys: [{ ...attempt.journeys[0], for_person: "A step the check couldn't name.", refused: ["A step the check couldn't name."] }] }).journeys[0];
    const words = "a step the check couldn't name, on the point \u201C" + unnamed.title + "\u201D";
    expect(unnamed.title).not.toBe("");
    expect(unnamed.forPerson).toBe("This step is for you: " + words + ".");
    expect(unnamed.refused).toBe(VERIFY_REFUSED_LEAD + words + ".");
  });
});

it("points that were not read, and a partial pass in the attempt list, are said", () => {
  const section = verifySection({ verify: { status: "verified", at: "2026-12-20T10:00:00.000Z", criteria: { browser: [1], checks: [], person: [] }, left_for_person: 3, criteria_unread: 3 } });
  expect(section.text).toMatch(/^Verified in part on the deployed app: 3 left for a person/);
  expect(section.criteria.unread).toBe("3 more points were not read (only the first 30 are), so a person should check them.");
  const view = verifyAttemptView({ attempt: 2, status: "verified", journeys: [{ id: "f_c2", source: "recheck", status: "passed" }], attempts: [{ attempt: 1, status: "verified", left_for_person: 0 }, { attempt: 2, status: "verified", left_for_person: 2 }] });
  expect(view.attempts.map((a) => a.label)).toEqual(["Attempt 1: Verified on the deployed app", "Attempt 2: Verified in part on the deployed app"]);
  expect(view.journeys[0].title).toBe("Re-check from the original request, criterion 2");
});

describe("D#6: points a person judges", () => {
  const point = (over) => ({ point: 2, count: 1, text: "The export opens in a spreadsheet", answer: null, note: null, by: null, at: null, ...over });
  const check = (points, over) => ({ row_id: BUG, merge_sha: "a".repeat(40), verdict: "open", judgeable: true, can_answer: true, points, ...over });
  const passedRow = (person, over, actions = []) => ({
    actions,
    verify: { status: "verified", method: "playwright_runner", journeys: { total: 4, passed: 4, failed: 0, other: 0 }, at: "2026-12-20T10:00:00.000Z", criteria: { browser: [1], checks: [], person: [2, 3] }, left_for_person: 2, person_check: person, ...over },
  });

  it("counts only the unanswered points as left, and replaces the numbers line with the points", () => {
    const s = verifySection(passedRow(check([point({ answer: "works", by: "Ada", at: "2026-12-20T11:00:00.000Z" }), point({ point: 3 })])));
    expect(s.text).toMatch(/^Verified in part on the deployed app: 4 points checked, 1 left for a person\./);
    expect(s.criteria.person).toBeNull();
    expect(s.person.points.map((p) => p.title)).toEqual(["Criterion 2", "Criterion 3"]);
    expect(s.person.points[0].answered).toMatch(/^Answered "Works" by Ada, /);
    expect(s.person.points[1].answered).toBe("Not answered yet.");
  });

  it("all works: says how much the browser and the person each checked, never simply verified in the browser", () => {
    const s = verifySection(passedRow(check([point({ answer: "works" }), point({ point: 3, answer: "works" })], { verdict: "works" })));
    expect(s.text).toMatch(/^Verified on the deployed app: the browser checked 4 points and a person 2\./);
    expect(s.text).not.toMatch(/in the browser\./);
    expect(s.again).toBe(false);
  });

  it("one does not work: the check reads failed, offers verify again, and keeps a filed bug item linked", () => {
    const person = check([point({ answer: "broken", note: "The file is empty" }), point({ point: 3, answer: "works" })], { verdict: "broken" });
    const s = verifySection(passedRow(person, { status: "failed" }, ["verify_again"]));
    expect(s.status).toBe("failed");
    expect(s.text).toMatch(/^Failed: a person found that 1 point does not work\./);
    expect(s.again).toBe(true);
    expect(s.bugItemId).toBeNull();
    expect(verifySection(passedRow(person, { status: "failed", bug_item_id: BUG })).bugItemId).toBe(BUG);
  });

  it("many unread criteria are one point that says how many", () => {
    const s = verifySection(passedRow(check([point({ point: 0, count: 75, text: null })]), { left_for_person: 75, criteria: { browser: [1], checks: [], person: [] }, criteria_unread: 75 }));
    expect(s.person.points[0].title).toBe("The 75 points past the first 30, answered together (read them in the Spec)");
    expect(s.criteria.unread).toBeNull();
  });

  it("a check whose points have no text offers verify again instead of buttons", () => {
    const s = verifySection(passedRow(check([], { judgeable: false }), {}, ["verify_again"]));
    expect(s.person.judgeable).toBe(false);
    expect(s.criteria.person).toBe("Left for a person to check: criteria 2, 3.");
    expect(s.again).toBe(true);
    // The check had passed in part, so running it again resets the hands-free count: the card says so before the press.
    expect(s.againResets).toBe(true);
    expect(verifySection(passedRow(check([point()]), {}, ["verify_again"])).againResets).toBe(false);
    expect(verifySection(passedRow(null, { status: "failed" }, ["verify_again"])).againResets).toBe(false);
  });

  it("a bug item shows the checked item and each point that does not work, and draws nothing for an answer it cannot read", () => {
    const source = (over) => ({ verify_source: { item_id: BUG, issue_number: 4, pr_number: 12, points: [{ point: 2, count: 1, text: "x".repeat(900), note: "The file is empty" }], ...over } });
    const view = verifySourceView(source());
    expect(view).toMatchObject({ itemId: BUG, lead: "A person checked pull request #12 after it merged and found that this does not work:", points: [{ title: "Criterion 2", note: "The file is empty" }] });
    expect(view.points[0].text).toHaveLength(400);
    for (const bad of [{}, { verify_source: null }, source({ item_id: "x" }), source({ pr_number: "12" }), source({ points: [] })]) expect(verifySourceView(bad)).toBeNull();
    expect(buildInsight({ stage: "triaged", runs: [], comments: [], ...source() }).verify?.status).toBe("source");
  });

  it("draws nothing for an answer it cannot read, and cuts untrusted text", () => {
    for (const bad of [null, {}, "x", { row_id: "x", merge_sha: "a", points: [] }, { row_id: BUG, merge_sha: 3, points: [] }]) expect(verifySection(passedRow(bad)).person, JSON.stringify(bad)).toBeNull();
    const s = verifySection(passedRow(check([point({ text: "x".repeat(900), note: "n".repeat(900), answer: "works" })])));
    expect(s.person.points[0].text).toHaveLength(400);
    expect(s.person.points[0].note).toHaveLength(500);
    const view = verifyAttemptView({ attempt: 2, status: "verified", journeys: [], attempts: [{ attempt: 1, status: "verified", left_for_person: 1, person_judged: "broken" }, { attempt: 2, status: "verified", left_for_person: 1, person_judged: "works" }] });
    expect(view.attempts.map((a) => a.label)).toEqual(["Attempt 1: Failed: a person found a problem", "Attempt 2: Verified by the browser and a person"]);
  });
});

describe("D#6: what a check saved and what became of it", () => {
  const put = (put_back) => verifySection(row({ reason: "hollow_pass", put_back })).putBack;

  it("says what is still being put back, and names what was given up on", () => {
    expect(put(undefined)).toBeNull();
    expect(put({ pending: true, left: [] })).toBe("A change the check made is still being put back.");
    expect(put({ pending: false, left: ["a notice", "a comment"] })).toBe("Could not be put back: a notice, a comment.");
    expect(put({ pending: true, left: ["a notice"] })).toBe("Could not be put back: a notice. A change the check made is still being put back.");
  });

  it("says why something was left on purpose, and does not call it a failure to put back", () => {
    expect(put({ pending: false, left: [], changed: ["a track choice", "the interview setting"] })).toBe("Changed by someone else during the check, so left as they set it: a track choice, the interview setting.");
    expect(put({ pending: false, left: ["a notice"], used: ["an interview"] })).toBe("Could not be put back: a notice. Kept, because it was used: an interview.");
  });

  it("never says the tester checked an undo that the server does", () => {
    const attempt = { attempt: 1, attempts: [1], status: "verified", journeys: [{ id: "c1", source: "criterion", text: "Dismiss the notice", status: "passed", reason: null, steps_done: 0, evidence: { page_fact: true, undo_checked: false, reloaded: true, put_back_by_server: true, put_back: "done" }, console_errors: 0, steps: [] }] };
    expect(verifyAttemptView(attempt).journeys[0].evidence).toEqual(["Page fact seen: yes", "Undo: put back by the server", "Reload checked: yes"]);
    for (const [put_back, line] of [["pending", "Undo: the server is still putting it back"], ["failed", "Undo: not everything could be put back"], [undefined, "Undo: left to the server"]]) {
      const evidence = { ...attempt.journeys[0].evidence, put_back };
      expect(verifyAttemptView({ ...attempt, journeys: [{ ...attempt.journeys[0], evidence }] }).journeys[0].evidence[1]).toBe(line);
    }
  });
});

describe("D#6: why a point came out as it did", () => {
  it("shows the server's sentence for a journey, a passed one too, and for a person's point", () => {
    const view = verifyAttemptView({ attempt: 1, status: "verified", journeys: [{ id: "c1", source: "criterion", criterion: 1, status: "passed", reason: null, steps_done: 0, evidence: {}, steps: [], why: "Passed: the tester recorded what the page showed." }], attempts: [] });
    expect(view.journeys[0].reason).toBe("Passed: the tester recorded what the page showed.");
    const person = verifyPersonView({ row_id: "11111111-1111-4111-8111-111111111111", merge_sha: "a".repeat(40), judgeable: true, verdict: "open", points: [{ point: 2, count: 1, text: "x", why: "A person has to look: it needs an approval." }] });
    expect(person.points[0].why).toBe("A person has to look: it needs an approval.");
  });
});

describe("a second try that checks what the app already runs", () => {
  it("says which version it checked and that nothing was deployed, and nothing otherwise", () => {
    expect(verifySection(row({ live_version: "abc1234" })).liveVersion).toBe("Checked against the live version abc1234, not deployed again.");
    expect(verifySection(row({})).liveVersion).toBeNull();
    for (const bad of [null, 7, "", "ABC1234", "abc12345", "<b>abc</b>"]) expect(verifySection(row({ live_version: bad })).liveVersion, String(bad)).toBeNull();
  });
});
