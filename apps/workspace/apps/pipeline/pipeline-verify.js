// D#749 V4b: the check on the deployed app, for the Pipeline item card: its words, its pure model and the part of the panel that draws it.
// Loaded with import() the first time a card with a check is opened (pipeline-insight.js, `loadVerifyCard`), so none of it counts at boot.
// Model and page text is drawn with textContent only; this file never builds markup from it.
import { h } from "../_lib/dom.js";
import { approveSentenceFor } from "./pipeline-actions.js";
import { VERIFY_HEADING, formatWhen } from "./pipeline-insight.js";

export { VERIFY_HEADING };

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const ITEM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * D#749 V4b: the check on the deployed app, for the card. The server sends `verify` only while the post-merge check is on for the item's repository and the
 * item has a row, so a repository without it draws nothing, and switching it off takes the section away on the next refresh. Everything shown is words: a
 * row that has not started reads "Waiting to start" with no reason, a finished row says verified, failed or not verified, and a row that could not be checked
 * says why in a plain sentence for each of the closed reasons (a reason this build does not know gets the general sentence; the code itself is never shown).
 * The method is a badge, the step counts are numbers from the row, and the bug item a failed row filed is a button that opens it.
 */
export const VERIFY_STATUS_WORDS = {
  pending: "Waiting to start.",
  deploying: "Waiting to start.",
  running: "Being checked now.",
  verified: "Verified on the deployed app.",
  failed: "Failed: the deployed app has a problem.",
  unverified: "Not verified: the check could not be made.",
};
export const VERIFY_REASON_SENTENCES = {
  no_browser: "No browser was available to drive, so the app was not checked.",
  chrome_not_connected: "Chrome was not connected on your runner, so the app was not checked.",
  wrong_account: "The browser was signed in as a different account than the one set for checking, so nothing it did counts.",
  sign_in_refused: "The app refused the sign-in for the checking account, so it could not be checked.",
  deploy_failed: "The new version did not deploy, so there was nothing to check.",
  deployment_unreachable: "The deployed app could not be reached, so it was not checked.",
  commit_not_deployed: "The app was still running a different version than this merge, so it was not checked.",
  envelope_rejected: "The tester's answer could not be read, so its result was not trusted.",
  hollow_pass: "The tester said everything passed without showing its work, so the pass does not count.",
  journey_blocked: "A step could not be completed, so the check reached no verdict.",
  journeys_missing: "The tester did not report on every step it was given, so its result was not trusted.",
  run_failed: "The checking run itself failed before it gave an answer.",
  verify_disabled: "Checking was switched off before this one finished.",
  account_unverifiable: "The signed-in account could not be confirmed with this browser method, so the result was not trusted.",
  sign_in_expired: "The checking account's saved sign-in ended and was not renewed in time, so the check was not made.",
  no_visible_journeys: "Nothing in this request's checklist was checked in a browser, so the check reached no verdict on it.",
  versions_differ: "The app was updated while the check ran in parts, so the parts did not all check the same version. A person needs to check this.",
  over_daily_amount: "This check has too many points for the repository's daily checking amount, so a person needs to check the rest.",
  put_back_failed: "A change the check made was not put back, so the check stopped. A person needs to look at the app and check the rest.",
  method_changed: "How this repository is checked changed while the check ran in parts, so a person needs to check the rest.",
  budget_wait_expired: "The account's budget had no room for this check for a whole day, so a person needs to check it.",
};
export const VERIFY_REASON_UNKNOWN = "The check could not be made.";
/**
 * D#749: the closed code the server sends beside an `unverified` reason (`verify.detail`): why the tester's answer was refused, or how the runner ended a check that could not be made.
 * Fixed text; the code itself is never shown, and a code this build does not know draws no line.
 */
/** A failed check whose bug item the database would not take: the result is kept, and the card says what is missing. */
export const VERIFY_NO_BUG_SENTENCE = "The bug item for this could not be filed.";
/** D#6: a point's change that was left to the server, as the record says it stands. With no record the card claims nothing. */
const VERIFY_PUT_BACK_WORDS = { done: "Undo: put back by the server", pending: "Undo: the server is still putting it back", failed: "Undo: not everything could be put back" };
/** D#6: what a check saved that is not back yet, from the server's `verify.put_back`. */
function putBackSentence(p) {
  if (!p || typeof p !== "object") return null;
  const named = (list, start) => {
    const things = Array.isArray(list) ? list.filter((w) => typeof w === "string") : [];
    return things.length > 0 ? start + things.join(", ") + "." : "";
  };
  return [
    named(p.left, "Could not be put back: "),
    named(p.changed, "Changed by someone else during the check, so left as they set it: "),
    named(p.used, "Kept, because it was used: "),
    p.pending === true ? "A change the check made is still being put back." : "",
  ].filter((w) => w !== "").join(" ") || null;
}

export const VERIFY_DETAIL_SENTENCES = {
  too_large: "The answer was too large to read.",
  not_json: "The answer was not in the expected form.",
  bad_shape: "The answer was missing parts it must have.",
  extra_key: "The answer held parts it must not have.",
  duplicate_journey: "The answer reported the same step twice.",
  bad_value: "The answer held a value that is not allowed.",
  unknown_journey: "The answer reported a step it was not given.",
  browser_not_connected: "The runner's browser was not ready when the check was due to start.",
  verify_signin_missing: "The runner's saved sign-in for the checking account is missing or expired. Run fx-runner verify-login on the runner, then Verify again.",
  verify_browser_unavailable: "The runner's test browser did not start, so the tester had no browser to use.",
  verify_answer_missing: "The tester finished without handing in an answer through the browser, so there was nothing to judge.",
  public_repo: "The check did not start because this repository is public, and a runner doesn't run on a public repository.",
  repo_visibility_unknown: "The check did not start because GitHub did not say whether this repository is public or private. Verify again in a few minutes.",
  verified_consent_stale: "The check did not start because this repository's verified-copy consent is out of date. Confirm it in the repository settings, then Verify again.",
  sandbox_stopped: "The check's sandbox stopped before it finished.",
  sandbox_start_unconfirmed: "The check's tester may never have started, and starting it again could pay for it twice, so a person needs to check.",
  sandbox_not_started: "The check's sandbox did not start, so nothing was checked.",
  sandbox_start_timed_out: "The check's sandbox did not start after three tries, so nothing was checked. At the last try it did not start in time.",
  sandbox_start_busy: "The check's sandbox did not start after three tries, so nothing was checked. At the last try the sandbox service said it was still in use.",
  sandbox_start_unpaid: "The sandbox service refused to start the check: it asked for payment. Nothing was checked.",
  sandbox_start_not_allowed: "The sandbox service refused to start the check: it did not allow this account. Nothing was checked.",
  practice_not_made: "Our check could not set up the practice objects it saves on, so it was not run. This is a fault of our check, not of the app. Verify again starts a new check.",
  run_timed_out: "The check ran out of time.",
  run_step_limit: "The check used all the steps it is allowed.",
  run_call_limit: "The check used all the model calls it is allowed.",
  run_money_limit: "The check used all the money it is allowed to spend.",
  answer_not_final: "The tester ended without handing in its final answer.",
  person_step: "A step needs something the checking sign-in is not allowed to do, so a person has to do it.",
  test_account_missing: "The account set for the check does not exist.",
  test_account_not_member: "The account set for the check is no longer a member of this workspace.",
  test_account_not_allowed: "The account set for the check is not allowed to sign in this way.",
  target_not_allowed: "The configured app address is not one a sandbox check may visit.",
  sandbox_not_set_up: "Sandbox checks are not fully set up on our side, so nothing was checked.",
  result_not_saved: "The check's run ended, but its outcome could not be recorded, so nothing was decided. Verify again starts a new check.",
  repo_not_reachable: "The repository lost its GitHub name before the check finished.",
  account_inactive: "The account stopped being active before the check finished.",
  run_cancelled: "The check was cancelled before it finished.",
  change_not_put_back: "Something the check changed was not put back, so it does not count as passed. Look at what it changed before you accept it.",
  change_left_standing: "The check did not undo something it changed, and the server put it back, so it does not count as passed.",
  nothing_saved: "A point says something is saved, but the check saved nothing, so it does not count as passed.",
  change_being_put_back: "A change the check made was still being put back when it ended, so nothing counts as passed yet.",
  save_unclear: "What a point says it did or saved does not fit what was recorded. A person has to look at the point.",
  request_not_completed: "A step's request was stopped by the checking browser's own rule or got no answer, so it could not be checked.",
};
export const VERIFY_METHOD_WORDS = {
  chrome_runner: "Chrome on your runner",
  playwright_runner: "Playwright on your runner",
  playwright_sandbox: "Playwright in the sandbox",
};
/**
 * Why a check that has not started is waiting (the server's `verify.hold.reason`, a closed word). Fixed text; the word itself is never shown. A reason this build does not know draws no line,
 * so the card then says only "Waiting to start". The line is drawn only while the row waits: a started or finished check carries no hold.
 */
export const VERIFY_HOLD_SENTENCES = {
  unconfigured: "The check has not started: the spending limits for checking the deployed app are not set up yet.",
  run_over_daily: "The check has not started: the limit for one check is set higher than the daily limit, so none can start until that is changed.",
  daily_cap: "The check has not started: this repository's daily checking budget is used. It starts when the day's budget renews.",
  daily_count: "The check has not started: this repository has run its checks for the day. It starts by itself on a new day (UTC).",
  needs_sign_in: "The check is waiting for a new sign-in of the checking account on the runner. It runs again once the runner has a fresh one.",
  account_budget: "The check has not started: the account's budget has no room for it. It starts when there is room.",
  sandbox_capacity: "The check has not started: there is no room for another sandbox right now. It starts when there is room.",
  sandbox_restart: "The check's sandbox did not start. It is being tried again by itself.",
};
/** A sandbox check signs in by itself: a parked one asks nothing of a person or a runner. */
export const VERIFY_SANDBOX_SIGN_IN_SENTENCE = "The app did not recognise the check's sign-in. The check runs again by itself with a new one.";
export const VERIFY_REFUSED_LEAD = "The app refused the check: ";
export const VERIFY_FOR_PERSON_LEAD = "This step is for you: ";
/** The server's words for a step it cannot name (no screen, no action): the card says which point instead. */
export const VERIFY_UNNAMED_STEP = "A step the check couldn't name.";
const unnamed = (title) => "a step the check couldn't name, on the point \u201C" + title + "\u201D";
export const VERIFY_PAGE_SHOWED_LEAD = "What the page showed: ";
export const VERIFY_REPORTED_FAIL_SENTENCE = "The tester saw this journey fail, but it may follow from a step that was refused or got no answer, here or on an earlier point, or from a change an earlier part of the check made and put back, so no bug was opened. A real bug may be behind it: a person needs to judge it.";
export const VERIFY_UNSURE_SENTENCES = {
  page_too_large: "The tester saw a fault here, but could not check the whole page: it was too big or stopped answering. A person needs to judge it.",
  text_hidden: "The tester saw a fault here, but part of the text was hidden from it, so it cannot be sure. A person needs to judge it.",
  // Said of a fault and of a point the tester could not check alike.
  text_unseen: "A text the tester looked for could not be seen or checked, most often behind another window or a dialog, or on a page too large, and no later wait for it found it. A person needs to judge it.",
};
export const VERIFY_PARTS_VERSIONS_SENTENCE = "The app was updated between parts.";
export const VERIFY_PARTS_AGAIN_SENTENCE = "Some points were asked again because staging changed.";
/** What the app refused as one line of text, or null: only strings, each once, bounded; "and more" when names are left out. */
function refusedLine(list, more, title) {
  const names = [...new Set((Array.isArray(list) ? list : []).filter((n) => typeof n === "string" && n !== "").map((n) => (n === VERIFY_UNNAMED_STEP && title !== undefined ? unnamed(title) : n)))];
  const cut = more === true || names.length > 20;
  if (names.length === 0) return cut ? VERIFY_REFUSED_LEAD + "more actions than can be listed here." : null;
  return VERIFY_REFUSED_LEAD + names.slice(0, 20).join(", ") + (cut ? " and more." : ".");
}
export const VERIFY_BUG_LABEL = "Open the bug item";
/** Verify again: drawn in this section only while the server lists `verify_again` among the item's actions (a finished check that ended failed or not verified). */
export const VERIFY_AGAIN_LABEL = "Verify again";
export const VERIFY_AGAIN_NOTE = "Verify again checks the deployed app once more for the same merge. This result stays in the history, and a merge that needed it does not count as a hands-free pass.";
export const VERIFY_AGAIN_STARTED = "Started. The deployed app is being checked again, and this section shows the new result when it is done.";
const criterionNumbers = (list) => (Array.isArray(list) ? list.filter((n) => Number.isInteger(n) && n >= 1 && n <= 30) : []);
const criterionList = (list) => (list.length === 1 ? "criterion " + list[0] : "criteria " + list.join(", "));
/** Which Spec criteria the browser covered and which were left to the code checks or to a person (numbers only; the server sends no Spec text). Null when no list has an entry. */
export function verifyCriteriaLines(criteria, unread = 0) {
  if (!isObj(criteria)) return null;
  const browser = criterionNumbers(criteria.browser);
  const checks = criterionNumbers(criteria.checks);
  const person = criterionNumbers(criteria.person);
  const notRead = Number.isInteger(unread) && unread > 0 ? unread : 0;
  if (browser.length === 0 && checks.length === 0 && person.length === 0 && notRead === 0) return null;
  return {
    browser: browser.length > 0 ? "Checked in the browser: " + criterionList(browser) + "." : null,
    checks: checks.length > 0 ? "Left to the code checks and reviews: " + criterionList(checks) + "." : null,
    person: person.length > 0 ? "Left for a person to check: " + criterionList(person) + "." : null,
    unread: notRead > 0 ? notRead + (notRead === 1 ? " more point was" : " more points were") + " not read (only the first 30 are), so a person should check " + (notRead === 1 ? "it." : "them.") : null,
  };
}
/**
 * D#749: what each attempt of the check did, journey by journey and step by step (the server's `verify.attempt_detail`, or `GET .../verify-attempts/{n}` for an older
 * attempt). Closed words come from here; the only free text is each step's label and, on the last step of a journey that did not pass, a note. Both are model and page
 * text: they are cut again and drawn as text only, never as markup.
 */
export const VERIFY_JOURNEY_WORDS = { passed: "Passed", failed: "Failed", blocked: "Blocked", unproven: "Not proven", skipped: "Not run", not_judged: "Not judged" };
/** A step is "Recorded" when the tester wrote it down: nothing checked that step on its own, so it is not called passed. Only the stopping or failing step carries a verdict word. */
export const VERIFY_STEP_WORDS = { passed: "Recorded", failed: "Failed", not_passed: "Blocked here", not_reached: "Not reached" };
/** A point the check ended without answering, by the server's `not_checked` word. */
export const VERIFY_NOT_CHECKED_WORD = "Not checked";
export const VERIFY_NOT_CHECKED_SENTENCES = {
  time: "Not checked: the check ran out of time before this point.",
  steps: "Not checked: the check used all its steps before this point.",
  calls: "Not checked: the check used all its model calls before this point.",
  money: "Not checked: the check used all the money it may spend before this point.",
  stopped: "Not checked: the check stopped before this point.",
  not_final: "Not checked: the tester ended without reaching this point.",
};
export const VERIFY_JOURNEY_REASON_WORDS = {
  defect_found: "A problem was found.",
  blocked: "The tester was stopped before finishing this journey.",
  no_evidence: "The tester did not show a page fact, an undo and a reload, so the pass does not count.",
  not_answered: "The tester gave no answer for this one.",
  wrong_account: "Not judged: the account check failed. The browser was signed in as a different account than the checking account, so nothing it recorded is counted.",
  account_unverifiable: "Not judged: the account check could not confirm which account the browser was signed in as, so nothing it recorded is counted.",
};
/** The same closed reasons, said about one step: only the failing and the stopping step carry one. */
export const VERIFY_STEP_REASON_WORDS = { defect_found: "A problem was found on this step.", blocked: "The tester was stopped on this step." };
export const VERIFY_ATTEMPT_LOADING = "Loading this attempt.";
export const VERIFY_ATTEMPT_UNAVAILABLE = "This attempt could not be read.";
export const VERIFY_NO_JOURNEYS = "No steps were recorded for this attempt.";
export const VERIFY_TIMES_NOTE = "Times are for the whole attempt.";
const VERIFY_PART_WORDS = "Verified in part on the deployed app";
/** D#6: the points a passed check left to a person, and the person's answers. The criterion text and the note are untrusted: cut again here and drawn as text only. */
export const VERIFY_POINTS_HEADING = "Points for a person to check";
export const VERIFY_WORKS_LABEL = "Works";
export const VERIFY_BROKEN_LABEL = "Doesn't work";
export const VERIFY_NOTE_LABEL = "Note (optional)";
export const VERIFY_SAVED = "Saved.";
export const VERIFY_REPLACED_SENTENCE = "This check was replaced while you were looking at it, so your press was not saved. The card now shows the newest check.";
export const VERIFY_BUG_FILE_LABEL = "File a bug item";
export const VERIFY_BUG_FILE_NOTE = "No bug item is filed until you press this.";
export const VERIFY_BUG_FILED = "Filed.";
export const VERIFY_BUG_EXISTS = "This merge already has a bug item that covers these points, so no new one was filed. Open it below.";
export const VERIFY_NOTE_LEAD = "Note: ";
export const VERIFY_AGAIN_RESETS_NOTE = "If the app merged this change, pressing it also starts the repository's count of hands-free passes again from zero.";
export const VERIFY_SOURCE_HEADING = "What this bug item was filed for";
export const VERIFY_SOURCE_OPEN_LABEL = "Open the item that was checked";
const sourceLead = (n) => "A person checked pull request #" + n + " after it merged and found that this does not work:";
export const VERIFY_UNJUDGEABLE_SENTENCE = "These points cannot be answered here: this check was made before their text was kept. Verify again makes a check whose points can be answered.";
export const VERIFY_NOTE_MAX = 500;
const POINT_TEXT_CAP = 400;
const pointsWord = (n) => n + (n === 1 ? " point" : " points");
const pointTitle = (p) => (p.point === 0 ? "The " + pointsWord(p.count) + " past the first 30, answered together (read them in the Spec)" : "Criterion " + p.point);
/** The person section of a check, or null when the answer holds none this build can draw. */
export function verifyPersonView(pc) {
  if (!isObj(pc) || typeof pc.row_id !== "string" || !ITEM_ID.test(pc.row_id) || typeof pc.merge_sha !== "string" || !Array.isArray(pc.points)) return null;
  const points = pc.points
    .filter((p) => isObj(p) && Number.isInteger(p.point) && p.point >= 0 && p.point <= 999 && Number.isInteger(p.count) && p.count >= 1)
    .slice(0, 90)
    .map((p) => {
      const answer = p.answer === "works" || p.answer === "broken" ? p.answer : null;
      const by = shortText(p.by, 100);
      const when = typeof p.at === "string" ? formatWhen(p.at) : "";
      const word = answer === "works" ? VERIFY_WORKS_LABEL : VERIFY_BROKEN_LABEL;
      return {
        point: p.point,
        count: p.count,
        title: pointTitle(p),
        text: shortText(p.text, POINT_TEXT_CAP),
        why: shortText(p.why, WHY_CAP) || null,
        answer,
        note: shortText(p.note, VERIFY_NOTE_MAX),
        answered: answer === null ? "Not answered yet." : "Answered \"" + word + "\" by " + (by || "a member of this workspace") + (when === "" ? "." : ", " + when + "."),
      };
    });
  return {
    rowId: pc.row_id,
    mergeSha: pc.merge_sha,
    judgeable: pc.judgeable === true,
    canAnswer: pc.can_answer === true,
    verdict: pc.verdict === "works" || pc.verdict === "broken" ? pc.verdict : "open",
    points,
  };
}
/** D#6: what a bug item was filed for, from the server's `verify_source`; null when there is none this build can draw. */
export function verifySourceView(data) {
  const s = data && data.verify_source;
  if (!isObj(s) || typeof s.item_id !== "string" || !ITEM_ID.test(s.item_id) || !Number.isInteger(s.pr_number) || !Array.isArray(s.points)) return null;
  const points = s.points
    .filter((p) => isObj(p) && Number.isInteger(p.point) && p.point >= 0 && p.point <= 999 && Number.isInteger(p.count) && p.count >= 1)
    .slice(0, 90)
    .map((p) => ({ point: p.point, title: pointTitle(p), text: shortText(p.text, POINT_TEXT_CAP), note: shortText(p.note, VERIFY_NOTE_MAX) }));
  if (points.length === 0) return null;
  return { itemId: s.item_id.toLowerCase(), lead: sourceLead(s.pr_number), points };
}

/** The only words the server names a point by. */
const UNDONE_UNDER = /^(?:this point|another check|criterion [1-9][0-9]?)$/;
const undoneWhen = (by) => (by === "this point" ? "in the same check" : by === "another check" ? "while running another check" : "while checking " + by);

const STEP_LABEL_CAP = 120;
const WHY_CAP = 400;
const STEP_NOTE_CAP = 200;
const shortText = (t, cap) => (typeof t === "string" ? t.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, " ").replace(/\s+/g, " ").trim().slice(0, cap) : "");
const yesNo = (b) => (b === true ? "yes" : "no");
function journeyTitle(j) {
  const n = Number.isInteger(j.criterion) && j.criterion >= 1 && j.criterion <= 30 ? j.criterion : null;
  if (j.source === "criterion" && n !== null) return "Criterion " + n;
  if (j.source === "recheck" && n !== null) return "Re-check of criterion " + n;
  if (j.source === "recheck" && /^f_c\d{1,2}$/.test(j.id)) return "Re-check from the original request, criterion " + j.id.slice(3);
  if (j.source === "standing") return "Standing check " + shortText(j.id, 40);
  return "Check " + shortText(j.id, 40);
}
/** One attempt for display, or null when the answer is not one this build can draw. */
export function verifyAttemptView(d) {
  if (!isObj(d) || !Number.isInteger(d.attempt) || typeof d.status !== "string" || !Object.hasOwn(VERIFY_STATUS_WORDS, d.status) || !Array.isArray(d.journeys)) return null;
  const journeys = [];
  for (const j of d.journeys.slice(0, 60)) {
    if (!isObj(j) || typeof j.id !== "string" || typeof j.status !== "string" || !Object.hasOwn(VERIFY_JOURNEY_WORDS, j.status)) continue;
    const ev = isObj(j.evidence) ? j.evidence : {};
    const steps = [];
    for (const s of (Array.isArray(j.steps) ? j.steps : []).slice(0, 20)) {
      if (!isObj(s) || typeof s.result !== "string" || !Object.hasOwn(VERIFY_STEP_WORDS, s.result)) continue;
      steps.push({
        index: Number.isInteger(s.index) ? s.index : steps.length + 1,
        label: shortText(s.label, STEP_LABEL_CAP),
        result: s.result,
        resultWord: VERIFY_STEP_WORDS[s.result],
        reason: typeof s.reason === "string" && Object.hasOwn(VERIFY_STEP_REASON_WORDS, s.reason) ? VERIFY_STEP_REASON_WORDS[s.reason] : null,
        note: shortText(s.note, STEP_NOTE_CAP) || null,
      });
    }
    const notChecked = typeof j.not_checked === "string" && Object.hasOwn(VERIFY_NOT_CHECKED_SENTENCES, j.not_checked) ? j.not_checked : null;
    journeys.push({
      id: j.id.slice(0, 40),
      title: journeyTitle(j),
      status: j.status,
      statusWord: notChecked !== null ? VERIFY_NOT_CHECKED_WORD : VERIFY_JOURNEY_WORDS[j.status],
      // D#6: the server's own sentence for why the point came out so; an older answer has none, and the card then says what it can.
      reason: shortText(j.why, WHY_CAP) || (notChecked !== null ? VERIFY_NOT_CHECKED_SENTENCES[notChecked] : j.reported_fail === true || Object.hasOwn(VERIFY_UNSURE_SENTENCES, j.seen_unsure ?? "") ? (Object.hasOwn(VERIFY_UNSURE_SENTENCES, j.seen_unsure ?? "") ? VERIFY_UNSURE_SENTENCES[j.seen_unsure] : VERIFY_REPORTED_FAIL_SENTENCE) +(typeof j.seen_on === "string" ? ` Seen failing on version ${j.seen_on}; staging has changed since.` : "") : typeof j.reason === "string" && Object.hasOwn(VERIFY_JOURNEY_REASON_WORDS, j.reason) ? VERIFY_JOURNEY_REASON_WORDS[j.reason] : null),
      stepsText: (Number.isInteger(j.steps_done) ? j.steps_done : steps.length) + (steps.length === 1 ? " step recorded" : " steps recorded"),
      // A journey that was not judged has no evidence verdict: the three facts are not shown, so they cannot read as a result.
      evidence: j.status === "not_judged" || notChecked !== null ? [] : ["Page fact seen: " + yesNo(ev.page_fact), ev.put_back_by_server === true ? (Object.hasOwn(VERIFY_PUT_BACK_WORDS, ev.put_back ?? "") ? VERIFY_PUT_BACK_WORDS[ev.put_back] : "Undo: left to the server") : ev.nothing_changed === true ? null : UNDONE_UNDER.test(ev.undone_under ?? "") ? "Undo: the server saw this point's recorded change undone again " + undoneWhen(ev.undone_under) : ev.undo_checked === true ? "Undo: the tester says it checked it" : "Undo checked: no", "Reload checked: " + yesNo(ev.reloaded)].filter((part) => part !== null),
      steps,
      refused: refusedLine(j.refused, j.refused_more, journeyTitle(j)),
      lookedOnly: j.judged_without_acting === true ? "Judged by looking, nothing was clicked." : null,
      forPerson: typeof j.for_person !== "string" || j.for_person === "" ? null : VERIFY_FOR_PERSON_LEAD + (j.for_person === VERIFY_UNNAMED_STEP ? unnamed(journeyTitle(j)) + "." : j.for_person),
    });
  }
  const times = [typeof d.started_at === "string" ? "Started " + formatWhen(d.started_at) : null, typeof d.finished_at === "string" ? "Finished " + formatWhen(d.finished_at) : null].filter((t) => t);
  const attempts = (Array.isArray(d.attempts) ? d.attempts : [])
    .filter((a) => isObj(a) && Number.isInteger(a.attempt) && typeof a.status === "string" && Object.hasOwn(VERIFY_STATUS_WORDS, a.status))
    .slice(-20)
    .map((a) => ({ n: a.attempt, label: "Attempt " + a.attempt + ": " + attemptWords(a) }));
  return { attempt: d.attempt, title: "Attempt " + d.attempt, times: times.length > 0 ? times.join(". ") + ". " + VERIFY_TIMES_NOTE : null, progress: progressLine(d), journeys, attempts };
}
/** What the card says about a check made in parts, or null for one made in one run. */
function progressLine(d) {
  const p = isObj(d.progress) ? d.progress : null;
  if (p === null || countOf(p.parts) === null || countOf(p.checked) === null || countOf(p.total) === null) return null;
  const finished = d.status === "verified" || d.status === "failed" || d.status === "unverified";
  const lead = finished ? "Checked in " + p.parts + (p.parts === 1 ? " part: " : " parts: ") + p.checked + " of " + p.total + " points." : "This check is made in parts: " + p.checked + " of " + p.total + " points checked so far.";
  const problem = !finished && countOf(p.problem_part) !== null && p.problem_part > 0 ? " Part " + p.problem_part + " found a problem, the rest is still running." : "";
  return lead + problem + (p.asked_again === true ? " " + VERIFY_PARTS_AGAIN_SENTENCE : p.commits_differ === true ? " " + VERIFY_PARTS_VERSIONS_SENTENCE : "");
}
const countOf = (n) => (Number.isInteger(n) && n >= 0 ? n : null);
function attemptWords(a) {
  if (a.status === "verified" && a.person_judged === "broken") return "Failed: a person found a problem";
  if (a.status === "verified" && a.person_judged === "works") return "Verified by the browser and a person";
  return a.status === "verified" && countOf(a.left_for_person) > 0 ? VERIFY_PART_WORDS : VERIFY_STATUS_WORDS[a.status].replace(/\.$/, "");
}
/** Bug 176: the server's own fixed sentence from a `{ sentence }` object (`verify.waits_for`, `waits_for_sibling`, `with_sibling`), shown as given; anything else draws nothing. */
export function verifyOwnSentence(o) {
  return isObj(o) && typeof o.sentence === "string" && o.sentence.trim() !== "" && o.sentence.length <= 300 ? o.sentence : null;
}
export function verifySection(data) {
  const v = data && data.verify;
  if (!isObj(v) || typeof v.status !== "string" || !Object.hasOwn(VERIFY_STATUS_WORDS, v.status)) return null;
  const held = v.status === "pending" || v.status === "deploying";
  const finished = v.status === "verified" || v.status === "failed";
  const total = isObj(v.journeys) ? countOf(v.journeys.total) : null;
  const passed = isObj(v.journeys) ? countOf(v.journeys.passed) : null;
  const failed = isObj(v.journeys) ? countOf(v.journeys.failed) : null;
  const counts = finished && total !== null && passed !== null && failed !== null ? passed + " of " + total + " steps passed" + (failed > 0 ? ", " + failed + " failed" : "") + "." : null;
  // Points are the Spec's: the repository's standing journeys that passed are named apart.
  const standing = (isObj(v.journeys) ? countOf(v.journeys.standing) : null) ?? 0;
  const checkedPoints = passed === null ? null : Math.max(0, passed - standing);
  const reason = v.status === "unverified" ? (typeof v.reason === "string" && Object.hasOwn(VERIFY_REASON_SENTENCES, v.reason) ? VERIFY_REASON_SENTENCES[v.reason] : VERIFY_REASON_UNKNOWN) : null;
  const when = !held && typeof v.at === "string" ? formatWhen(v.at) : "";
  // A pass with points left for a person says so in the first line, so it never reads as if everything was checked.
  const left = countOf(v.left_for_person);
  // Nothing was there for the browser to check: say how many points are a person's, not only that there is no verdict.
  const reasonWords = v.reason === "no_visible_journeys" && left > 0 ? "0 points checked, " + left + " left for a person. " + reason : reason;
  const person = verifyPersonView(v.person_check);
  const answered = (answer) => (person === null ? 0 : person.points.reduce((n, p) => n + (p.answer === answer ? p.count : 0), 0));
  const open = left === null ? 0 : Math.max(0, left - answered("works"));
  let statusWords = VERIFY_STATUS_WORDS[v.status];
  if (person !== null && person.verdict === "broken") {
    statusWords = "Failed: a person found that " + pointsWord(answered("broken")) + (answered("broken") === 1 ? " does" : " do") + " not work.";
  } else if (person !== null && person.verdict === "works" && checkedPoints !== null) {
    // Never "verified" alone: it says who checked how much.
    statusWords = "Verified on the deployed app: the browser checked " + pointsWord(checkedPoints) + " and a person " + answered("works") + ".";
  } else if (v.status === "verified" && open > 0) {
    statusWords = VERIFY_PART_WORDS + ": " + (checkedPoints === null ? "" : pointsWord(checkedPoints) + " checked, ") + open + " left for a person.";
  }
  // The answerable points replace the number-only lines; a row whose points cannot be answered keeps them and says why.
  const criteria = verifyCriteriaLines(v.criteria, v.criteria_unread);
  if (criteria !== null && criteria.checks !== null && shortText(v.checks_why, WHY_CAP) !== "") criteria.checks += " " + shortText(v.checks_why, WHY_CAP);
  if (criteria !== null && person !== null && person.judgeable) {
    criteria.person = null;
    criteria.unread = null;
  }
  const redo = v.status === "failed" || v.status === "unverified" || (person !== null && !person.judgeable);
  const holdWhy = held && isObj(v.hold) && typeof v.hold.reason === "string" && Object.hasOwn(VERIFY_HOLD_SENTENCES, v.hold.reason) ? (v.hold.reason === "needs_sign_in" && v.method === "playwright_sandbox" ? VERIFY_SANDBOX_SIGN_IN_SENTENCE : ((v.hold.reason === "daily_count" ? verifyOwnSentence(v.hold) : null) ?? VERIFY_HOLD_SENTENCES[v.hold.reason])) : null;
  const holdWhen = holdWhy !== null && typeof v.hold.since === "string" ? formatWhen(v.hold.since) : "";
  // A waiting row says what it waits for in the server's sentence instead of the bare "Waiting to start."; a row folded into a sibling's check says so beside the shared verdict.
  const waitsFor = held ? (verifyOwnSentence(v.waits_for) ?? verifyOwnSentence(v.waits_for_sibling) ?? verifyOwnSentence(v.not_opened)) : null;
  return {
    heading: VERIFY_HEADING,
    status: held ? "waiting" : v.status,
    text: waitsFor !== null ? waitsFor : statusWords + (when !== "" ? " " + when + "." : "") + (finished && standing > 0 ? " Besides the points, " + standing + (standing === 1 ? " standing journey passed." : " standing journeys passed.") : ""),
    together: verifyOwnSentence(v.with_sibling),
    reason: reason === null ? null : reasonWords,
    detail: v.status === "unverified" && typeof v.detail === "string" && Object.hasOwn(VERIFY_DETAIL_SENTENCES, v.detail) ? VERIFY_DETAIL_SENTENCES[v.detail] : null,
    putBack: putBackSentence(v.put_back),
    hold: holdWhy === null ? null : holdWhy + (holdWhen !== "" ? " Waiting since " + holdWhen + "." : ""),
    counts,
    method: !held && typeof v.method === "string" && Object.hasOwn(VERIFY_METHOD_WORDS, v.method) ? { id: v.method, label: VERIFY_METHOD_WORDS[v.method] } : null,
    criteria,
    person,
    account: v.account === "matched" ? "Signed in as the account set for checking." : null,
    attempt: verifyAttemptView(v.attempt_detail),
    refused: refusedLine(v.refused),
    liveVersion: typeof v.live_version === "string" && /^[0-9a-f]{7}$/.test(v.live_version) ? "Checked against the live version " + v.live_version + ", not deployed again." : null,
    // A bug item filed for a person's "doesn't work" stays linked if the answer is later changed.
    bugItemId: (v.status === "failed" || person !== null) &&typeof v.bug_item_id === "string" && ITEM_ID.test(v.bug_item_id) ? v.bug_item_id.toLowerCase() : null,
    // The server decides (its list of actions); this only checks the status is one the button belongs to.
    again: redo && Array.isArray(data.actions) && data.actions.includes("verify_again"),
    // Points left unanswered on a passed check leave the count of hands-free passes as it is; running the check again is a person step, which resets it.
    againResets: v.status === "verified" && person !== null && !person.judgeable,
  };
}

/**
 * The check section of one panel: the state of its own buttons, and the draw. `itemId` answers the item the panel shows now; `render`, `load` and `fold`
 * are the panel's own, `el` its root.
 */
export function createVerifyCard({ deps, el, fold, render, load, itemId }) {
  let vAgain = { phase: "idle", text: "" }; // the Verify again press: idle | sending | started | error
  async function verifyAgainCall() {
    const id = itemId();
    if (id === null || vAgain.phase === "sending") return;
    vAgain = { phase: "sending", text: "" };
    render();
    try {
      const answer = await deps.call("POST", "/api/v1/work-items/" + encodeURIComponent(id) + "/verify-again", undefined);
      if (itemId() !== id) return;
      vAgain = { phase: "started", text: verifyOwnSentence(answer) ?? VERIFY_AGAIN_STARTED };
    } catch (e) {
      if (itemId() !== id) return;
      vAgain = { phase: "error", text: approveSentenceFor(e && e.status === 429 ? "rate_limited" : e && e.code) };
    }
    render();
    const say = el.querySelector('[data-testid="pl-verify-again-say"]');
    if (say) say.focus({ preventScroll: true });
    load();
  }

  let vPerson = { busy: false, say: "" }; // the press on a point or on File a bug item, and what came of it
  let vNotes = new Map(); // check and point -> the note as typed and not yet sent, kept across redraws

  async function personPress(path, body, done) {
    const id = itemId();
    if (id === null || vPerson.busy) return;
    vPerson = { busy: true, say: "" };
    render();
    let say;
    try {
      const answer = await deps.call("POST", "/api/v1/work-items/" + encodeURIComponent(id) + path, body);
      say = typeof done === "function" ? done(answer) : done;
      if (itemId() === id && body.point !== undefined) vNotes.delete(noteKey(body.verify_row_id, body.point));
    } catch (e) {
      // 409: the check named in the press is no longer the newest one.
      say = e && e.code === "action_not_available" ? VERIFY_REPLACED_SENTENCE : approveSentenceFor(e && e.status === 429 ? "rate_limited" : e && e.code);
    }
    if (itemId() !== id) return;
    vPerson = { busy: false, say };
    render();
    const line = el.querySelector('[data-testid="pl-verify-person-say"]');
    if (line) line.focus({ preventScroll: true });
    load();
  }

  /** The panel redraws by replacing its nodes, so a note being typed takes focus and caret back after a redraw. */
  function keepTyping() {
    const active = typeof document !== "undefined" ? document.activeElement : null;
    const key = active && typeof active.getAttribute === "function" ? active.getAttribute("data-vp-note") : null;
    if (key === null) return;
    const at = [active.selectionStart, active.selectionEnd];
    queueMicrotask(() => {
      const again = el.querySelector('[data-vp-note="' + key + '"]');
      if (!again || again === document.activeElement) return;
      again.focus({ preventScroll: true });
      again.setSelectionRange(at[0], at[1]);
    });
  }

  const noteKey = (rowId, point) => rowId + ":" + point;

  function pointRow(person, p) {
    const textId = "pl-vp-" + p.point;
    const key = noteKey(person.rowId, p.point);
    // Only what this person typed is sent: a stored note stays with its writer and its answer (the server keeps it for the same person repeating the same answer).
    const press = (answer) => {
      const note = (vNotes.get(key) ?? "").trim();
      personPress("/verify-judgement", { verify_row_id: person.rowId, merge_sha: person.mergeSha, point: p.point, answer, ...(note === "" ? {} : { note }) }, VERIFY_SAVED);
    };
    const button = (answer, label) =>
      h(
        "button",
        {
          type: "button",
          class: "pl-act",
          "data-testid": "pl-verify-" + answer,
          "aria-label": label + ": " + p.title,
          "aria-describedby": textId,
          "aria-pressed": p.answer === answer ? "true" : "false",
          "aria-disabled": vPerson.busy ? "true" : "false",
          onClick: () => press(answer),
        },
        label
      );
    return h(
      "li",
      { "data-testid": "pl-verify-point", "data-point": String(p.point), "data-answer": p.answer ?? "none" },
      h("p", { id: textId }, h("strong", { "data-testid": "pl-verify-point-title" }, p.title), p.text ? [": ", h("span", { "data-testid": "pl-verify-point-text" }, p.text)] : null),
      p.why ? h("p", { class: "pl-muted", "data-testid": "pl-verify-point-why" }, p.why) : null,
      h("p", { class: "pl-muted", "data-testid": "pl-verify-point-answered" }, p.answered),
      p.note ? h("p", { "data-testid": "pl-verify-point-note" }, VERIFY_NOTE_LEAD + p.note) : null,
      person.canAnswer
        ? [
            h(
              "label",
              { class: "pl-muted" },
              VERIFY_NOTE_LABEL,
              " ",
              h("input", {
                type: "text",
                maxlength: String(VERIFY_NOTE_MAX),
                "data-testid": "pl-verify-note",
                "data-vp-note": key,
                "aria-label": VERIFY_NOTE_LABEL + ": " + p.title,
                value: vNotes.get(key) ?? "",
                onInput: (e) => vNotes.set(key, e.target.value),
              })
            ),
            " ",
            button("works", VERIFY_WORKS_LABEL),
            " ",
            button("broken", VERIFY_BROKEN_LABEL),
          ]
        : null
    );
  }

  function personBlock(v) {
    const person = v.person;
    if (person === null) return null;
    if (!person.judgeable) return h("p", { "data-testid": "pl-verify-unjudgeable" }, VERIFY_UNJUDGEABLE_SENTENCE);
    keepTyping();
    return h(
      "div",
      { class: "pl-verify-person", "data-testid": "pl-verify-person" },
      h("h4", null, VERIFY_POINTS_HEADING),
      h("ul", null, person.points.map((p) => pointRow(person, p))),
      person.verdict === "broken" && v.bugItemId === null && person.canAnswer
        ? [
            h(
              "button",
              {
                type: "button",
                class: "pl-act",
                "data-testid": "pl-verify-file-bug",
                "aria-disabled": vPerson.busy ? "true" : "false",
                onClick: () => personPress("/verify-judgement-bug", { verify_row_id: person.rowId, merge_sha: person.mergeSha }, (r) => (r && r.filed === false ? VERIFY_BUG_EXISTS : VERIFY_BUG_FILED)),
              },
              VERIFY_BUG_FILE_LABEL
            ),
            h("p", { class: "pl-muted" }, VERIFY_BUG_FILE_NOTE),
          ]
        : null
    );
  }

  /** An older attempt the person picked: { n, phase: "loading" | "ready" | "error", view }. Null shows the newest, which the activity read carries. */
  let vPick = null;

  async function pickAttempt(n, newest) {
    const id = itemId();
    if (id === null) return;
    if (n === newest) {
      vPick = null;
      render();
      return;
    }
    vPick = { n, phase: "loading", view: null };
    render();
    try {
      const view = verifyAttemptView(await deps.call("GET", "/api/v1/work-items/" + encodeURIComponent(id) + "/verify-attempts/" + encodeURIComponent(String(n))));
      if (itemId() !== id || vPick === null || vPick.n !== n) return;
      vPick = view === null ? { n, phase: "error", view: null } : { n, phase: "ready", view };
    } catch {
      // fx-swallow-ok: the card says the attempt could not be read, in its own words; the error text is not shown
      if (itemId() !== id || vPick === null || vPick.n !== n) return;
      vPick = { n, phase: "error", view: null };
    }
    render();
    const pick = el.querySelector('[data-testid="pl-verify-attempt-select"]');
    if (pick) pick.focus({ preventScroll: true });
  }

  function journeyRow(j, attemptNo) {
    return fold(
      "verify-journey:" + attemptNo + ":" + j.id,
      j.status === "failed" || j.status === "blocked" || j.status === "not_judged",
      { class: "pl-verify-journey", "data-testid": "pl-verify-journey", "data-journey": j.id, "data-status": j.status },
      [
        h("span", { class: "pl-verify-chip", "data-testid": "pl-verify-journey-status", "data-status": j.status }, j.statusWord),
        " ",
        h("span", { "data-testid": "pl-verify-journey-title" }, j.title),
        " ",
        h("span", { class: "pl-muted", "data-testid": "pl-verify-journey-steps" }, j.stepsText),
      ],
      j.reason ? h("p", { "data-testid": "pl-verify-journey-reason" }, j.reason) : null,
      j.lookedOnly ? h("p", { "data-testid": "pl-verify-journey-looked-only" }, j.lookedOnly) : null,
      j.refused ? h("p", { "data-testid": "pl-verify-journey-refused" }, j.refused) : null,
      j.forPerson ? h("p", { "data-testid": "pl-verify-journey-for-person" }, j.forPerson) : null,
      j.evidence.length > 0 ? h("p", { class: "pl-muted", "data-testid": "pl-verify-journey-evidence" }, j.evidence.join(". ") + ".") : null,
      j.steps.length > 0
        ? h(
            "ol",
            { class: "pl-verify-steps", "data-testid": "pl-verify-steps" },
            j.steps.map((s) =>
              h(
                "li",
                { "data-testid": "pl-verify-step", "data-result": s.result },
                h("span", { class: "pl-verify-chip", "data-result": s.result }, s.resultWord),
                " ",
                h("span", { "data-testid": "pl-verify-step-label" }, s.label),
                s.reason ? h("span", { class: "pl-muted", "data-testid": "pl-verify-step-reason" }, " " + s.reason) : null,
                s.note ? h("span", { class: "pl-muted", "data-testid": "pl-verify-step-note-lead" }, " " + VERIFY_PAGE_SHOWED_LEAD) : null,
                s.note ? h("span", { class: "pl-muted", "data-testid": "pl-verify-step-note" }, " " + s.note) : null
              )
            )
          )
        : h("p", { class: "pl-muted", "data-testid": "pl-verify-no-steps" }, VERIFY_NO_JOURNEYS)
    );
  }

  function attemptBlock(newestView) {
    if (!newestView) return null;
    if (vPick !== null && vPick.n === newestView.attempt) vPick = null;
    const shown = vPick !== null && vPick.phase === "ready" ? vPick.view : newestView;
    const options = newestView.attempts;
    return h(
      "div",
      { class: "pl-verify-attempt", "data-testid": "pl-verify-attempt", "data-attempt": String(vPick !== null ? vPick.n : newestView.attempt) },
      options.length > 1
        ? h(
            "label",
            { class: "pl-muted" },
            "Attempt ",
            h(
              "select",
              {
                "data-testid": "pl-verify-attempt-select",
                onChange: (e) => pickAttempt(Number(e.target.value), newestView.attempt),
              },
              options.map((o) => h("option", { value: String(o.n), selected: o.n === (vPick !== null ? vPick.n : newestView.attempt) ? true : null }, o.label))
            )
          )
        : null,
      vPick !== null && vPick.phase === "loading" ? h("p", { class: "pl-muted", role: "status", "data-testid": "pl-verify-attempt-loading" }, VERIFY_ATTEMPT_LOADING) : null,
      vPick !== null && vPick.phase === "error" ? h("p", { role: "status", "data-testid": "pl-verify-attempt-error" }, VERIFY_ATTEMPT_UNAVAILABLE) : null,
      vPick === null || vPick.phase === "ready"
        ? [
            shown.times ? h("p", { class: "pl-muted", "data-testid": "pl-verify-attempt-times" }, shown.times) : null,
            shown.progress ? h("p", { class: "pl-muted", "data-testid": "pl-verify-progress" }, shown.progress) : null,
            shown.journeys.length > 0 ? h("div", { "data-testid": "pl-verify-journeys" }, shown.journeys.map((j) => journeyRow(j, shown.attempt))) : null,
          ]
        : null
    );
  }

  function verifyBlock(v) {
    return h(
      "section",
      { class: "pl-ins-verify", "data-testid": "pl-verify", "data-status": v.status },
      h("h3", { class: "pl-detail-sub", "data-testid": "pl-verify-heading" }, v.heading),
      h("p", { role: "status", "data-testid": "pl-verify-status" }, v.text, v.method ? [" ", h("span", { class: "pl-verify-badge", "data-testid": "pl-verify-method", "data-method": v.method.id }, v.method.label)] : null),
      v.together ? h("p", { "data-testid": "pl-verify-together" }, v.together) : null,
      v.liveVersion ? h("p", { class: "pl-muted", "data-testid": "pl-verify-live-version" }, v.liveVersion) : null,
      v.reason ? h("p", { "data-testid": "pl-verify-reason" }, v.reason) : null,
      v.detail ? h("p", { class: "pl-muted", "data-testid": "pl-verify-detail" }, v.detail) : null,
      v.putBack ? h("p", { class: "pl-muted", "data-testid": "pl-verify-put-back" }, v.putBack) : null,
      v.hold ? h("p", { "data-testid": "pl-verify-hold" }, v.hold) : null,
      v.refused ? h("p", { "data-testid": "pl-verify-refused" }, v.refused) : null,
      v.counts ? h("p", { class: "pl-muted", "data-testid": "pl-verify-counts" }, v.counts) : null,
      v.criteria && v.criteria.browser ? h("p", { class: "pl-muted", "data-testid": "pl-verify-criteria-browser" }, v.criteria.browser) : null,
      v.criteria && v.criteria.checks ? h("p", { class: "pl-muted", "data-testid": "pl-verify-criteria-checks" }, v.criteria.checks) : null,
      v.criteria && v.criteria.person ? h("p", { "data-testid": "pl-verify-criteria-person" }, v.criteria.person) : null,
      v.criteria && v.criteria.unread ? h("p", { "data-testid": "pl-verify-criteria-unread" }, v.criteria.unread) : null,
      personBlock(v),
      // Outside the person block: it must still be read when a newer check, with no points, has taken this one's place.
      vPerson.say !== "" ? h("p", { role: "status", tabindex: "-1", "data-testid": "pl-verify-person-say" }, vPerson.say) : null,
      v.account ? h("p", { class: "pl-muted", "data-testid": "pl-verify-account" }, v.account) : null,
      attemptBlock(v.attempt),
      v.status === "failed" && v.bugItemId === null && v.person === null ? h("p", { class: "pl-muted", "data-testid": "pl-verify-no-bug" }, VERIFY_NO_BUG_SENTENCE) : null,
      v.bugItemId && deps.onOpenItem ? h("button", { type: "button", class: "pl-act", "data-testid": "pl-verify-bug", onClick: () => deps.onOpenItem(v.bugItemId) }, VERIFY_BUG_LABEL) : null,
      v.again
        ? [
            h("button", { type: "button", class: "pl-act", "data-testid": "pl-verify-again", "aria-disabled": vAgain.phase === "sending" ? "true" : "false", onClick: () => vAgain.phase !== "sending" && verifyAgainCall() }, VERIFY_AGAIN_LABEL),
            h("p", { class: "pl-muted", "data-testid": "pl-verify-again-note" }, VERIFY_AGAIN_NOTE),
            v.againResets ? h("p", { "data-testid": "pl-verify-again-resets" }, VERIFY_AGAIN_RESETS_NOTE) : null,
          ]
        : null,
      vAgain.text !== "" ? h("p", { role: "status", tabindex: "-1", "data-testid": "pl-verify-again-say", "data-phase": vAgain.phase }, vAgain.text) : null
    );
  }

  function sourceBlock(s) {
    return h(
      "section",
      { class: "pl-ins-verify", "data-testid": "pl-verify-source" },
      h("h3", { class: "pl-detail-sub" }, VERIFY_SOURCE_HEADING),
      h("p", null, s.lead),
      h(
        "ul",
        null,
        s.points.map((p) =>
          h(
            "li",
            { "data-testid": "pl-verify-source-point", "data-point": String(p.point) },
            h("p", null, h("strong", null, p.title), p.text ? [": ", h("span", { "data-testid": "pl-verify-source-text" }, p.text)] : null),
            p.note ? h("p", { "data-testid": "pl-verify-source-note" }, VERIFY_NOTE_LEAD + p.note) : null
          )
        )
      ),
      deps.onOpenItem ? h("button", { type: "button", class: "pl-act", "data-testid": "pl-verify-source-open", onClick: () => deps.onOpenItem(s.itemId) }, VERIFY_SOURCE_OPEN_LABEL) : null
    );
  }

  return {
    /** The sections for one activity answer (the item's check, and what a bug item was filed for), or null when it holds neither in a form this build can draw. */
    block(data) {
      const v = verifySection(data);
      const source = verifySourceView(data);
      if (source === null) return v === null ? null : verifyBlock(v);
      return [v === null ? null : verifyBlock(v), sourceBlock(source)];
    },
    /** The panel moved to another item. */
    reset() {
      vAgain = { phase: "idle", text: "" };
      vPerson = { busy: false, say: "" };
      vNotes = new Map();
      vPick = null;
    },
  };
}
