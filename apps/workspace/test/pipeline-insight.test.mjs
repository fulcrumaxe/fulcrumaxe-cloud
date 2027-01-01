// apps/workspace/test/pipeline-insight.test.mjs
//
// D#483 P4: the Pipeline detail's "What's happening" section. The model half (pipeline-insight.js, pure) is tested on the
// contract fixtures for every state; the panel half (same file) runs against a small stand-in for the few
// DOM calls it makes (no jsdom here), with a fake call() and a fake interval. The full DOM (phone and tablet layout,
// hostile text under the production CSP) is in e2e/pipeline-insight.spec.ts.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FLAG_WORDS, limitResetTail, RECEIPTS_HEADING, receiptsSection, formatWhen, NEEDS_YOU_APP, SETUP_PAUSE_WORDS, START_DECISION_WORDS, PHASES, REFRESH_MS, SENTENCES, stateFlags, buildInsight, createInsightPanel,firstLine, groupRounds, noticeBanner, SPEC_REFUSED_SENTENCES, SPEC_REFUSED_GENERIC, SUPERSEDED_SENTENCE, SUPERSEDED_LINK_LABEL, phaseOf, pullUrl, queueLine, conflictLine, CONFLICT_SENTENCES, CONFLICT_NO_BRANCH, queuedToMerge, stackedLine, STACKED_SENTENCES, siblingConflictLine, SIBLING_CONFLICT_SENTENCE, QUEUE_SENTENCES, QUEUE_TIMEOUT_HINT, zoneTime, readyBanner, mergeBlockSentence, blockingSentence, BLOCKING_SENTENCES, PUBLIC_REFUSED_SENTENCE, REVIEW_BLOCK_SENTENCE, UNKNOWN_BLOCK_SENTENCE, reasonWord, roleWord, runView, statusWord, stepView, usdText,
} from "../apps/pipeline/pipeline-insight.js";
import { PERSON_MERGES_REASONS, loadCardParts } from "../apps/pipeline/pipeline-insight.js";

const PACKAGES = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "packages");
const fx = (name) => JSON.parse(readFileSync(join(PACKAGES, "api", "fixtures", "v1", "getWorkItemActivity", name), "utf8"));
const OK = fx("200-ok.json");
const REVIEW_PASSED = fx("200-review-passed.json");
const EMPTY = fx("200-empty.json");
const NOT_FEASIBLE = fx("200-not-feasible.json");
const NEEDS_HUMAN = fx("200-needs-human.json");
const NEEDS_HUMAN_PR_OPEN = fx("200-needs-human-pr-open.json");
const CHECK_FAILED = fx("200-check-failed.json");

describe("phases and words", () => {
  it("labels every pipeline role with its phase, and an unknown role plainly", () => {
    expect(phaseOf("project-manager")).toBe("Triage & Spec");
    for (const r of ["technical-architect", "product-owner", "performance-expert", "security-expert", "cost-analyst"]) expect(phaseOf(r)).toBe("Panel");
    expect(phaseOf("executor")).toBe("Build");
    for (const r of ["code-reviewer", "acceptance-tester", "security-reviewer", "debater"]) expect(phaseOf(r)).toBe("Review");
    for (const r of ["deploy-verifier", "proposal-verifier"]) expect(phaseOf(r)).toBe("Verify");
    expect(phaseOf("discovery-analyst")).toBe("Discovery");
    expect(phaseOf("something-new")).toBe("Run");
    expect(Object.keys(PHASES).length).toBeGreaterThan(8);
    expect(roleWord("code-reviewer")).toBe("Code reviewer");
    expect(roleWord("deploy-verifier")).toBe("Deploy verifier");
    expect(roleWord("proposal-verifier")).toBe("Proposal verifier");
    expect(roleWord("discovery-analyst")).toBe("Discovery analyst");
    expect(roleWord("something-new")).toBe("something-new");
    expect(roleWord(undefined)).toBe("Agent");
  });

  it("names every run status, never the raw code", () => {
    expect(statusWord("succeeded")).toBe("finished");
    expect(statusWord("running")).toBe("running");
    expect(statusWord("timed_out")).toBe("timed out");
    expect(statusWord("killed_spend")).toBe("stopped at the spend limit");
    expect(statusWord("from_the_future")).toBe("ended");
  });

  it("firstLine skips blank lines and cuts a long one", () => {
    expect(firstLine("\n\n  hello there  \nsecond")).toBe("hello there");
    expect(firstLine("x".repeat(300)).length).toBe(110);
    expect(firstLine("x".repeat(300)).endsWith("…")).toBe(true);
    expect(firstLine(null)).toBe("");
    expect(usdText(1.5)).toBe("$1.50");
    expect(usdText(null)).toBe("");
  });
});

describe("rounds", () => {
  it("a role's first comment is Round 1 and its later ones are the challenge round", () => {
    const { round1, challenge } = groupRounds(OK.comments);
    expect(round1.map((c) => c.who)).toEqual(["Technical architect", "Product owner", "Security expert"]);
    expect(challenge.map((c) => c.who)).toEqual(["Technical architect", "Security expert"]);
    expect(round1[0].preview).toBe("Round 1. The change fits the existing route layer.");
    expect(round1[0].body).toContain("No new table is needed.");
    expect(new Set([...round1, ...challenge].map((c) => c.key)).size).toBe(5);
  });

  it("handles no comments, a null role and a third comment", () => {
    expect(groupRounds([])).toEqual({ round1: [], challenge: [] });
    expect(groupRounds(undefined)).toEqual({ round1: [], challenge: [] });
    const g = groupRounds([{ role: null, body: "a" }, { role: null, body: "b" }, { role: null, body: "c" }]);
    expect(g.round1).toHaveLength(1);
    expect(g.challenge).toHaveLength(2);
  });
});

describe("one run as a section", () => {
  it("a running run opens by default, a finished one does not, and the newest 40 lines are kept", () => {
    const running = runView(OK.runs[5]);
    expect(running).toMatchObject({ phase: "Review", role: "Code reviewer", live: true, openByDefault: true, statusWord: "running", cost: "" });
    const done = runView(OK.runs[4]);
    expect(done).toMatchObject({ phase: "Build", openByDefault: false, cost: "$1.40", summary: "Added the activity route and the panel. Tests pass." });
    const many = runView({ ...OK.runs[4], lines: Array.from({ length: 60 }, (_, i) => ({ at: "t", text: "line " + i })) });
    expect(many.lines).toHaveLength(40);
    expect(many.lines[39]).toBe("line 59");
    expect(many.hiddenLines).toBe(20);
  });

  it("a blank summary is no summary; a run with no lines has none", () => {
    expect(runView({ ...OK.runs[0], summary: "   " }).summary).toBeNull();
    expect(runView({ ...OK.runs[0], summary: null }).summary).toBeNull();
    expect(runView({ ...OK.runs[1], lines: [] }).lines).toEqual([]);
  });

  it("a refused run's section carries the words for its own refusal code", () => {
    const refused = { ...OK.runs[0], status: "refused_spend", failure_reason: "role_not_runner_eligible" };
    expect(runView(refused).statusWord).toBe("not started: this role can't run on your runner");
  });

  it("labels a deploy verifier run with its phase and role word", () => {
    const view = runView({ ...OK.runs[0], role: "deploy-verifier" });
    expect(view.phase).toBe("Verify");
    expect(view.role).toBe("Deploy verifier");
  });
});

describe("recorded pipeline steps", () => {
  it("writes the merge gate's recorded result and fixed reason codes in words, and nothing it was not told", () => {
    const merged = stepView({ kind: "continue_work_item", state: "done", code: null, result: "merged", reasons: [], at: "t" });
    expect(merged.text).toBe("Continue request · done · Merge gate: merged");
    const held = stepView(REVIEW_PASSED.steps[1]);
    expect(held.text).toContain("Merge gate: not merged, a person merges");
    expect(held.reasons).toEqual(["auto-merge is not allowed"]);
    expect(stepView({ kind: "continue_work_item", state: "refused", code: "advance_unavailable", result: null, reasons: [], at: "t" }).text).toBe("Continue request · refused · reason: advance unavailable");
    // A Continue refused for want of a build slot says so in words (S5-j2b), one sentence for each of the two wait codes.
    const slot = (code) => stepView({ kind: "continue_work_item", state: "refused", code, result: null, reasons: [], at: "t" }).text;
    expect(slot("waiting_for_build_slot_repo")).toBe("Continue request · refused · reason: this repository's build slots are all taken");
    expect(slot("waiting_for_build_slot_account")).toBe("Continue request · refused · reason: your account's build slots are all taken");
    expect(stepView(null)).toBeNull();
  });

  it("names reviewer-specific gate codes and falls back to the code with spaces", () => {
    expect(reasonWord("verdict_not_pass_code_reviewer")).toBe("the code review did not pass");
    expect(reasonWord("missing_run_acceptance_tester")).toBe("no acceptance test run on this commit");
    expect(reasonWord("run_not_succeeded_security_reviewer")).toBe("the security review did not finish");
    expect(reasonWord("some_new_code")).toBe("some new code");
  });

  it("D#6 R3c: the advisory reason reads as reviews passed on the person's machine, not as missing reviews", () => {
    expect(reasonWord("local_reviews_passed_advisory")).toBe("Reviews passed on your machine. A person merges this pull request.");
  });

  describe("D#598 P3b: the stacked stop (C3 R-598-P5b-6)", () => {
    const gate = (reasons) => ({ kind: "continue_work_item", state: "done", code: null, result: "ready_human_merges", reasons, at: "t" });

    it("says the fixed sentence with the parent's pull request number, and shows the number code nowhere else", () => {
      const row = stepView(gate(["stacked_on_open_pr", "stacked_on_pr_40", "ci_not_green"]));
      expect(row.reasons).toEqual(["This builds on #40, which hasn't merged yet.", "CI is not green"]);
      expect(row.reasons.join(" ")).not.toMatch(/stacked_on_pr|stacked on pr|undefined|null/);
    });

    it.each([
      ["no number was recorded", ["stacked_on_open_pr"]],
      ["the number code is not a pull request number", ["stacked_on_open_pr", "stacked_on_pr_0"]],
      ["the number code is not a number", ["stacked_on_open_pr", "stacked_on_pr_x"]],
      ["the number is too long to be one", ["stacked_on_open_pr", "stacked_on_pr_12345678901"]],
    ])("%s: a plain sentence with no number, never '#undefined' or '#null'", (_n, reasons) => {
      const row = stepView(gate(reasons));
      expect(row.reasons).toHaveLength(1);
      expect(row.reasons[0]).toBe("This builds on a pull request that hasn't merged yet.");
      expect(row.reasons.join(" ")).not.toMatch(/undefined|null|NaN|#/);
    });

    it("a number code without the stop says only what it is", () => {
      expect(stepView(gate(["stacked_on_pr_40"])).reasons).toEqual([]);
    });

    it("a person-readable stop for the reason code alone", () => {
      expect(reasonWord("stacked_on_open_pr")).toBe("This builds on a pull request that hasn't merged yet.");
      expect(reasonWord("merge_repo_busy")).toBe("Another merge on this repository is finishing; this one goes next.");
    });

    // D#483 S5-j2a2: the order check's stops. The queue's own sentence for a migration out of order is reused as it is.
    it("an unreadable order check names what really asks again (a check finishing green, a reopen or ready, the Check the merge press), or a hand merge, and promises no next try", () => {
      const text = reasonWord("ordered_resource_unreadable");
      expect(text).toMatch(/finishes green/);
      expect(text).toMatch(/reopened or marked ready/);
      expect(text).toMatch(/press Check the merge/);
      expect(text).toMatch(/merge it yourself on GitHub/);
      expect(text).not.toMatch(/next try|checks again/i);
    });

    it("the order check's stops have a sentence on the reason line and on the blocking line, never the raw code, null or undefined", () => {
      expect(reasonWord("ordered_resource_out_of_order")).toBe(BLOCKING_SENTENCES.ordered_resource_out_of_order);
      for (const code of ["ordered_resource_unreadable", "ordered_resource_path_too_long", "overlap_unreviewed", "runner_ordered_unsupported", "overlap_facts_missing"]) {
        for (const text of [reasonWord(code), blockingSentence(code), stepView({ kind: "merge_gate", state: "done", result: "ready_human_merges", reasons: [code] }).reasons[0]]) {
          expect(text, code).not.toMatch(/[_<>]|undefined|null/);
          expect(text.length, code).toBeGreaterThan(20);
        }
        expect(Object.hasOwn(BLOCKING_SENTENCES, code), code).toBe(true);
        expect(PERSON_MERGES_REASONS).not.toContain(code);
      }
      expect(blockingSentence("runner_ordered_unsupported")).toBe("Update the runner on your machine so it can check migration order.");
      expect(reasonWord("overlap_unreviewed")).toMatch(/fresh review/);
      // The queue tick's wait for a pull request ahead in GitHub's queue is a step fact, not a gate stop: it has a reason line and no blocking sentence.
      expect(reasonWord("merge_hold_expired")).toMatch(/24 hours/);
      // D#845 ON-10e2b: a hold the repository's visibility alone causes names its cause and leaves the person to merge.
      expect(reasonWord("public_repo_clamp")).toMatch(/public/);
      expect(reasonWord("no_required_checks")).toMatch(/a person merges.*require your CI check/);
      expect(mergeBlockSentence({ steps: [{ kind: "continue_work_item", result: "ready_human_merges", reasons: ["no_required_checks"] }] })).toBeFalsy();
      expect(reasonWord("public_repo_clamp")).not.toMatch(/[_<>]|undefined|null/);
      expect(reasonWord("merge_hold_expired")).not.toMatch(/[_<>]|undefined|null/);
      expect(reasonWord("ordered_resource_waiting")).toBe("Waiting for a pull request ahead of it in GitHub's merge queue, so the migration numbers stay in order.");
      expect(stepView({ kind: "merge_gate", state: "done", reasons: ["ordered_resource_waiting"] }).reasons[0]).not.toMatch(/[_<>]|undefined|null/);
    });

    it("the two-plane stops have sentences, never raw codes", () => {
      expect(reasonWord("public_pr_not_open")).toMatch(/public pull request is not open/);
      expect(reasonWord("runner_merge_unavailable")).toMatch(/A person merges the public pull request/);
    });

    // D#694 B7-1: a queue repository and an older runner. The same copy on the reason line and on the blocking line, and the stop is not a "a person presses merge" one.
    it("a runner too old for the repository's merge queue: the card says to update it", () => {
      const copy = "Update the runner on your machine so it can use this repository's merge queue.";
      expect(reasonWord("runner_update_required")).toBe(copy);
      expect(blockingSentence("runner_update_required")).toBe(copy);
      expect(PERSON_MERGES_REASONS).not.toContain("runner_update_required");
    });

    it("D#6 CLOUD-POSTS-FX-GATE1: a foreign fx-gate1 has a sentence on the reason line and the blocking line, and still blocks", () => {
      for (const text of [reasonWord("gate1_status_foreign"), blockingSentence("gate1_status_foreign")]) {
        expect(text).toMatch(/Gate 1 check/);
        expect(text).not.toMatch(/[_<>]|undefined|null/);
      }
      expect(Object.hasOwn(BLOCKING_SENTENCES, "gate1_status_foreign")).toBe(true);
      expect(PERSON_MERGES_REASONS).not.toContain("gate1_status_foreign");
    });

    it("the runner-merge stops have sentences, never raw codes", () => {
      for (const code of ["runner_merge_timeout", "runner_merge_failed", "runner_report_mismatch", "pairing_changed", "public_branch_person_managed", "public_head_unrecorded", "public_head_not_reviewed", "no_pull_request", "go_not_applicable"]) {
        const word = reasonWord(code);
        expect(word).toMatch(/runner|pairing|public|pull request/i);
        expect(word).not.toMatch(/_/);
        // A real sentence, not the fallback that shows the code with its underscores as spaces.
        expect(word).not.toBe(code.replace(/_/g, " "));
        expect(word.length).toBeGreaterThan(code.length + 15);
      }
    });
  });
});

describe("the Ready to merge banner reads the real state", () => {
  it("shows only at review_passed, with the real auto-merge state and a PR link", () => {
    expect(readyBanner(OK)).toBeNull();
    expect(readyBanner(EMPTY)).toBeNull();
    const on = readyBanner(REVIEW_PASSED);
    expect(on).toMatchObject({ title: "Ready to merge", autoMerge: true, url: "https://github.com/acme/docs/pull/57" });
    expect(on.autoMergeText).toBe("Auto-merge is on for this repo: it merges once the merge gate and CI are green.");
    const off = readyBanner({ ...REVIEW_PASSED, auto_merge: false });
    expect(off.autoMerge).toBe(false);
    expect(off.autoMergeText).toBe("Auto-merge is off for this repo: a person merges the pull request on GitHub.");
    expect(off.autoMergeText).not.toContain("is on");
  });

  it("builds a link only from a validated repo and a real PR number", () => {
    const base = { repo: { owner: "acme", name: "docs" }, pr_number: 9 };
    expect(pullUrl(base)).toBe("https://github.com/acme/docs/pull/9");
    for (const bad of [
      { ...base, pr_number: null }, { ...base, pr_number: 0 }, { ...base, pr_number: "9" }, { ...base, repo: null },
      { ...base, repo: { owner: "a/b", name: "docs" } }, { ...base, repo: { owner: "acme", name: "docs?x=1" } },
      { ...base, repo: { owner: "javascript:alert(1)//", name: "x" } },
    ]) expect(pullUrl(bad), JSON.stringify(bad)).toBeNull();
    // No real PR number: the search for the executor's branch, never /pull/<issue>.
    expect(readyBanner({ ...REVIEW_PASSED, pr_number: null }).url).toBe("https://github.com/acme/docs/pulls?q=is%3Apr+head%3Afx%2Fissue-42");
    expect(pullUrl({ ...base, pr_number: null, issue_number: null })).toBeNull();
  });

  it("links the REAL pull request when the issue number and the PR number differ, never the issue", () => {
    // The fixture: issue 42, pull request 57. /pull/42 would open the issue.
    expect(REVIEW_PASSED.issue_number).toBe(42);
    expect(REVIEW_PASSED.pr_number).toBe(57);
    expect(readyBanner(REVIEW_PASSED).url).toBe("https://github.com/acme/docs/pull/57");
    expect(readyBanner(REVIEW_PASSED).url).not.toContain("/pull/42");
  });

  it("a PR number equal to the issue number is the issue leaking through (one number space): it is not linked as a pull request", () => {
    const leaked = { ...REVIEW_PASSED, pr_number: 42 };
    expect(pullUrl(leaked)).toBe("https://github.com/acme/docs/pulls?q=is%3Apr+head%3Afx%2Fissue-42");
    expect(pullUrl(leaked)).not.toContain("/pull/42");
  });
});

describe("the Ready to merge banner is honest about what still blocks the merge", () => {
  const gateStep = (reasons) => ({ kind: "continue_work_item", state: "done", code: null, result: "ready_human_merges", reasons, at: "2026-10-27T10:00:00Z" });
  const withGate = (reasons, extra = {}) => ({ ...REVIEW_PASSED, steps: [gateStep(reasons)], ...extra });

  it("only auto_merge_not_allowed (or no reasons) keeps today's ready banner, unchanged", () => {
    for (const reasons of [[], ["auto_merge_not_allowed"], ["auto_merge_not_allowed", "human_merge_only"]]) {
      const b = readyBanner(withGate(reasons, { auto_merge: false }));
      expect(b).toMatchObject({ blocked: false, title: "Ready to merge", detail: "Every required reviewer passed.", autoMerge: false, url: "https://github.com/acme/docs/pull/57" });
      expect(b.autoMergeText).toBe("Auto-merge is off for this repo: a person merges the pull request on GitHub.");
    }
  });

  it("no required check of one's own: the banner says the cloud won't merge and how to change that, never that it will", () => {
    const b = readyBanner(withGate(["no_required_checks"], { auto_merge: true }));
    expect(b).toMatchObject({ blocked: true, personMerges: true, title: "A person needs to merge this", autoMergeText: "", url: "https://github.com/acme/docs/pull/57" });
    expect(b.detail).toBe("The cloud won't merge this one: no required check of your own could be read on the base branch. Require your own CI check on the base branch (in its protection rule or ruleset), then press Check the merge, or merge it yourself on GitHub.");
    expect(JSON.stringify(b)).not.toMatch(/Auto-merge is on|it merges once/);
    // Something else that still blocks is named first.
    expect(readyBanner(withGate(["no_required_checks", "ci_not_green"], { auto_merge: true }))).toMatchObject({ title: "Not ready to merge yet", detail: "Checks haven't passed yet." });
  });

  it.each([
    ["public_pr_not_open", "The public pull request isn't open yet"],
    ["pr_draft", "The pull request is a draft"],
    ["ci_not_green", "Checks haven't passed yet"],
    ["repo_ci_missing", "The repository has no checks of its own yet"],
    ["no_branch_protection", "The base branch has no protection rules yet"],
    ["head_sha_malformed", "The pull request's latest commit could not be read"],
    ["run_timestamp_invalid", "A review has an invalid time, so it can't be counted yet"],
    ["stacked_on_open_pr", "It builds on a pull request that hasn't merged yet"],
    ["stacked_on_pr_40", "It builds on a pull request that hasn't merged yet"],
    ["merge_call_refused", "GitHub refused the merge"],
    ["merge_conflict", "The pull request has a merge conflict"],
    ["conflict_round_running", "A merge-conflict fix round is running."],
    ["branch_behind", "The branch is behind its base branch"],
    ["branch_protection_refused", "Branch protection refused the merge"],
    ["merge_queue_waiting", "The pull request is waiting in the merge queue"],
    ["ordered_resource_out_of_order", "Another change has to merge before this one"],
    ["merge_repo_busy", "Another merge on this repository is finishing; this one goes next."],
    ["renumber_out_of_scope", "The automatic renumber changed more than the numbered files, so a person needs to look at it"],
    ["merge_dependency_closed", "The pull request it builds on was closed without merging"],
    ["pairing_changed", "The public repository's pairing changed"],
    ["no_pull_request", "There is no pull request on record to merge"],
    ["go_not_applicable", "The merge could not go through your runner"],
    ["verdict_not_pass_code_reviewer", REVIEW_BLOCK_SENTENCE],
    ["missing_run_security_reviewer", REVIEW_BLOCK_SENTENCE],
    ["run_not_succeeded_debater", REVIEW_BLOCK_SENTENCE],
    ["something_new_the_card_has_never_seen", UNKNOWN_BLOCK_SENTENCE],
  ])("%s blocks with one fixed sentence, no merge sentence and no link to GitHub", (code, sentence) => {
    expect(blockingSentence(code)).toBe(sentence);
    const b = readyBanner(withGate(["auto_merge_not_allowed", code]));
    expect(b).toMatchObject({ blocked: true, title: "Not ready to merge yet", detail: sentence + ".", url: null, autoMergeText: "" });
    expect(b.detail).not.toContain(code);
  });

  it("history_rewritten (D#519 section 5) names nothing, so it is one sentence that already ends in a stop, no link to GitHub", () => {
    const sentence = "This branch's history was rewritten, so its reviews no longer apply.";
    expect(blockingSentence("history_rewritten")).toBe(sentence);
    expect(readyBanner(withGate(["auto_merge_not_allowed", "history_rewritten"]))).toMatchObject({ blocked: true, title: "Not ready to merge yet", detail: sentence, url: null, autoMergeText: "" });
  });

  it("names the first blocking reason, leaving the person-merges ones out", () => {
    expect(mergeBlockSentence(withGate(["auto_merge_not_allowed", "ci_not_green", "pr_draft"]))).toBe("Checks haven't passed yet");
  });

  it("the public pull request not being open is named before the reasons that are about a pull request that is not there", () => {
    expect(mergeBlockSentence(withGate(["pr_draft", "ci_not_green", "auto_merge_not_allowed", "public_pr_not_open"]))).toBe("The public pull request isn't open yet");
  });

  it("the sentences are fixed: every one is in the table, none carries markup or a raw code", () => {
    for (const v of [...Object.values(BLOCKING_SENTENCES), REVIEW_BLOCK_SENTENCE, UNKNOWN_BLOCK_SENTENCE, PUBLIC_REFUSED_SENTENCE]) expect(v).not.toMatch(/[_<>]|undefined|null/);
  });

  it("a paired item whose public change was refused never reads ready, whatever the gate's reasons (even none)", () => {
    const refused = { state: "refused", code: "scan_refused", sentence: "Refused: the scan found something that must not be public", repo: "acme/docs-public", branch: "fx/issue-42", pr_number: null, pr_url: null, head_sha: null, actions: [] };
    for (const steps of [[], [gateStep([])], [gateStep(["auto_merge_not_allowed"])]]) {
      const b = readyBanner({ ...REVIEW_PASSED, steps, public_change: refused });
      expect(b).toMatchObject({ blocked: true, detail: PUBLIC_REFUSED_SENTENCE + ".", url: null });
    }
  });

  it("a paired item with no public pull request on record never reads ready", () => {
    const pushed = { state: "pushed_pr_not_opened", code: null, sentence: "Pushed, PR not opened", repo: "acme/docs-public", branch: "fx/issue-42", pr_number: null, pr_url: null, head_sha: "a".repeat(40), actions: [] };
    expect(readyBanner({ ...REVIEW_PASSED, steps: [], public_change: pushed })).toMatchObject({ blocked: true, detail: "The public pull request isn't open yet." });
    const opened = { ...pushed, state: "pr_opened", pr_number: 9, pr_url: "https://github.com/acme/docs-public/pull/9" };
    expect(readyBanner({ ...REVIEW_PASSED, steps: [gateStep(["auto_merge_not_allowed"])], public_change: opened })).toMatchObject({ blocked: false, title: "Ready to merge" });
  });
});

describe("D#6: a review waiting for the runner's daily limit", () => {
  const SENTENCE = "This review is waiting for the runner's daily run limit. It starts again on its own after the limit resets at midnight UTC.";
  const WAIT = { notice: { kind: "review_limit_wait", reason: SENTENCE, resets_at: "2026-11-01T00:00:00.000Z" } };
  it("the banner is the server's sentence plus the reset instant in the viewer's zone, not UTC", () => {
    const b = noticeBanner(WAIT);
    expect(b).toMatchObject({ kind: "review_limit_wait", title: "", lead: "", reason: SENTENCE });
    expect(b.tail).toBe(limitResetTail("2026-11-01T00:00:00.000Z"));
    // The same instant reads differently in different zones, and never as the UTC midnight in a zone that is not UTC.
    const ny = limitResetTail("2026-11-01T00:00:00.000Z", "America/New_York");
    const nz = limitResetTail("2026-11-01T00:00:00.000Z", "Pacific/Auckland");
    expect(ny).toContain("Oct 31, 2026");
    expect(ny).toMatch(/8:00\s?PM/);
    expect(nz).toContain("Nov 1, 2026");
    expect(nz).toMatch(/1:00\s?PM/);
    expect(ny).not.toBe(nz);
  });
  it("a missing or malformed instant adds nothing to the sentence", () => {
    for (const bad of [undefined, null, "", "not a date", 5]) expect(limitResetTail(bad)).toBe("");
    expect(noticeBanner({ notice: { kind: "review_limit_wait", reason: SENTENCE } })).toMatchObject({ tail: "", reason: SENTENCE });
  });
});

describe("D#483: a build waiting for a slot", () => {
  const WAITING = { notice: { kind: "build_slot_wait", reason: "Waiting for a build slot. All build slots for this repository are in use; issue #65 is holding one. This build starts by itself after that." } };
  it("the banner is the server's whole sentence, with no words of the card's own", () => {
    expect(noticeBanner(WAITING)).toEqual({ kind: "build_slot_wait", title: "", lead: "", tail: "", reason: WAITING.notice.reason });
  });
  it("the timeline row says waiting, with the reason in words, never 'the pipeline started'", () => {
    const row = stepView({ kind: "advance_work_item", state: "done", code: null, result: "waiting", reasons: ["waiting_for_build_slot_repo"], at: "t" });
    expect(row.text).toContain("the build is waiting for a build slot");
    expect(row.text).not.toContain("the pipeline started");
    expect(row.reasons).toEqual(["this repository's build slots are all taken"]);
  });
});

describe("the notice banner", () => {
  it("not_feasible and needs_human are read from the response; nothing else draws", () => {
    expect(noticeBanner(NOT_FEASIBLE)).toMatchObject({ kind: "not_feasible", title: "Stopped before building. ", reason: NOT_FEASIBLE.notice.reason });
    expect(noticeBanner(NEEDS_HUMAN)).toMatchObject({ kind: "needs_human", title: "Needs a person. ", reason: NEEDS_HUMAN.notice.reason });
    for (const data of [OK, EMPTY, null, undefined, {}, { notice: null }, { notice: { kind: "other", reason: "x" } }, { notice: { kind: "needs_human" } }, { notice: { kind: "needs_human", reason: 7 } }]) {
      expect(noticeBanner(data), JSON.stringify(data)).toBeNull();
    }
    expect(noticeBanner(CHECK_FAILED)).toMatchObject({ kind: "check_failed", title: "Couldn't check the build. ", reason: CHECK_FAILED.notice.reason });
    // D#6 R4d-5b: the server sends the whole sentence (the runner protocol's copy); the card adds no words around it.
    for (const kind of ["no_file_list", "respec_failed"]) {
      const data = { notice: { kind, reason: "The sentence from the server." } };
      expect(noticeBanner(data)).toEqual({ kind, title: "", lead: "", tail: "", reason: "The sentence from the server." });
    }
    expect(buildInsight(NOT_FEASIBLE).notice.kind).toBe("not_feasible");
    expect(buildInsight(OK).notice).toBeNull();
  });

  it("needs_human names the pull request when the record has one; with none, or with pr_number equal to issue_number, it keeps today's lead", () => {
    expect(NEEDS_HUMAN_PR_OPEN.pr_number).toBe(813);
    expect(NEEDS_HUMAN_PR_OPEN.issue_number).toBe(742);
    expect(noticeBanner(NEEDS_HUMAN_PR_OPEN)).toMatchObject({
      kind: "needs_human",
      title: "Needs a person. ",
      lead: "The build stopped after opening pull request #813. The executor's own account: ",
      reason: NEEDS_HUMAN_PR_OPEN.notice.reason,
    });
    expect(noticeBanner(NEEDS_HUMAN)).toMatchObject({ lead: "The build stopped without a pull request. The executor's own account: " });
    for (const data of [
      { ...NEEDS_HUMAN, pr_number: null },
      { ...NEEDS_HUMAN, pr_number: 0 },
      { ...NEEDS_HUMAN, pr_number: -1 },
      { ...NEEDS_HUMAN, pr_number: 1.5 },
      { ...NEEDS_HUMAN, pr_number: "813" },
      { ...NEEDS_HUMAN, pr_number: 42, issue_number: 42 },
    ]) {
      expect(noticeBanner(data).lead, JSON.stringify(data)).toBe("The build stopped without a pull request. The executor's own account: ");
    }
  });
});

describe("D#7 DP8-f1: halted and waiting on an answer", () => {
  it("draws each state alone, both, and neither", () => {
    expect(stateFlags({ ...OK, halted: true, waiting_on_answer: false }).map((f) => f.kind)).toEqual(["halted"]);
    expect(stateFlags({ ...OK, halted: false, waiting_on_answer: true }).map((f) => f.kind)).toEqual(["waiting_on_answer"]);
    expect(stateFlags({ ...OK, halted: true, waiting_on_answer: true }).map((f) => f.kind)).toEqual(["halted", "waiting_on_answer"]);
    expect(stateFlags({ ...OK, halted: false, waiting_on_answer: false })).toEqual([]);
    expect(buildInsight({ ...OK, halted: true, waiting_on_answer: true }).flags).toHaveLength(2);
  });

  it("uses the approved wording for the waiting state", () => {
    expect(FLAG_WORDS.waiting_on_answer).toBe("Waiting for your answer");
  });

  it("anything but a real true draws nothing, and an older server that sends neither field draws nothing", () => {
    for (const v of [undefined, null, "true", 1, 0, "", {}]) expect(stateFlags({ ...OK, halted: v, waiting_on_answer: v })).toEqual([]);
    const old = { ...OK };
    delete old.halted;
    delete old.waiting_on_answer;
    expect(stateFlags(old)).toEqual([]);
    expect(stateFlags(null)).toEqual([]);
    expect(stateFlags(undefined)).toEqual([]);
  });
});

describe("buildInsight over every state", () => {
  it("nothing recorded: no runs, no panel, no Spec, no steps, nothing running", () => {
    const m = buildInsight(EMPTY);
    expect(m).toMatchObject({ banner: null, runningText: "Nothing is running right now.", totalsText: "0 agent runs finished", runs: [], steps: [], spec: null, commentCount: 0 });
  });

  it("mid-pipeline: every run kept oldest first, the running one named, finished cost summed", () => {
    const m = buildInsight(OK);
    expect(m.runs.map((r) => r.phase)).toEqual(["Triage & Spec", "Panel", "Panel", "Panel", "Build", "Review"]);
    expect(m.runningText).toBe("Running now: Code reviewer");
    expect(m.totalsText).toBe("5 agent runs finished · $1.97 so far");
    expect(m.spec).toEqual({ version: 2, body: expect.stringContaining("Spec (Acceptance)") });
    expect(m.commentCount).toBe(5);
    expect(m.steps.map((s) => s.text)).toEqual(["Continue request · done · the pipeline started"]);
  });

  it("a failed run stays in the list, collapsed, with its own word", () => {
    const failed = { ...OK, runs: [{ ...OK.runs[4], status: "failed", summary: null, lines: [] }] };
    const m = buildInsight(failed);
    expect(m.runs).toHaveLength(1);
    expect(m.runs[0]).toMatchObject({ statusWord: "failed", openByDefault: false, live: false });
    expect(m.runningText).toBe("Nothing is running right now.");
  });

  it("a long text passes through whole (the server caps it) and the truncation flags carry over", () => {
    const long = "w".repeat(20000);
    const m = buildInsight({ ...OK, spec: { version: 1, body: long }, runs_truncated: true, comments_truncated: true });
    expect(m.spec.body).toHaveLength(20000);
    expect(m.runsTruncated).toBe(true);
    expect(m.commentsTruncated).toBe(true);
  });
});

// ── the view, against a small stand-in for the DOM calls it makes ──────────────────────────────────
class FakeNode {}
class FakeEl extends FakeNode {
  constructor(tag) { super(); this.tag = tag; this.attrs = {}; this.kids = []; this.on = {}; this.className = ""; this.open = false; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  addEventListener(t, f) { this.on[t] = f; }
  appendChild(c) { this.kids.push(c); if (c instanceof FakeEl) c.parent = this; return c; }
  replaceChildren(...c) { this.kids.forEach((k) => k instanceof FakeEl && (k.parent = null)); this.kids = c; c.forEach((k) => k instanceof FakeEl && (k.parent = this)); }
  contains(n) { return n === this || this.kids.some((k) => k instanceof FakeEl && k.contains(n)); }
  querySelectorAll(sel) { const m = /^\[([\w-]+)\]$/.exec(sel); return findAll(this, (e) => e !== this && !!m && e.getAttribute(m[1]) !== null); }
  focus() { globalThis.document.activeElement = this; }
  get textContent() { return this.kids.map((k) => (k instanceof FakeEl ? k.textContent : k.text)).join(""); }
}
const findAll = (el, test, out = []) => (test(el) && out.push(el), el.kids.forEach((k) => k instanceof FakeEl && findAll(k, test, out)), out);
const byId = (root, id) => findAll(root, (e) => e.getAttribute("data-testid") === id);
const flush = () => vi.advanceTimersByTimeAsync(0);

describe("the view", () => {
  // The parts only an open card draws are a module of their own; loaded here so each draw below has them.
  beforeAll(() => loadCardParts());
  let timers;
  beforeEach(() => {
    vi.useFakeTimers();
    timers = [];
    vi.stubGlobal("Node", FakeNode);
    vi.stubGlobal("document", { hidden: false, activeElement: null, createElement: (t) => new FakeEl(t), createTextNode: (text) => ({ text }) });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function make(replies) {
    const calls = [];
    const call = vi.fn(async (method, url, body, signal) => {
      calls.push({ url, signal });
      const r = typeof replies === "function" ? replies(url, calls.length) : replies;
      if (r instanceof Error) throw r;
      return structuredClone(r);
    });
    const panel = createInsightPanel({
      call,
      setInterval: (fn, ms) => (timers.push({ fn, ms }), timers.length),
      clearInterval: () => {},
    });
    return { panel, call, calls };
  }

  it("shows a loading sentence first, then the runs, and asks the activity route for the item", async () => {
    const { panel, calls } = make(OK);
    panel.start("item-1");
    expect(panel.el.textContent).toBe(SENTENCES.loading);
    await flush();
    expect(calls[0].url).toBe("/api/v1/work-items/item-1/activity");
    expect(byId(panel.el, "pl-ins-run")).toHaveLength(6);
    expect(byId(panel.el, "pl-ins-run").map((e) => e.getAttribute("data-phase"))).toEqual(["Triage & Spec", "Panel", "Panel", "Panel", "Build", "Review"]);
    // Running runs are open, finished are closed.
    expect(byId(panel.el, "pl-ins-run").map((e) => e.open)).toEqual([false, false, false, false, false, true]);
    expect(byId(panel.el, "pl-panel")[0].open).toBe(false);
    expect(byId(panel.el, "pl-spec")[0].open).toBe(false);
    expect(byId(panel.el, "pl-comment")).toHaveLength(5);
    expect(timers[0].ms).toBe(REFRESH_MS);
  });

  it("empty states are sentences, never null or undefined", async () => {
    const { panel } = make(EMPTY);
    panel.start("item-2");
    await flush();
    const text = panel.el.textContent;
    expect(text).toContain(SENTENCES.noRuns);
    expect(text).toContain(SENTENCES.noPanel);
    expect(text).toContain(SENTENCES.noSpec);
    expect(text).not.toMatch(/null|undefined|NaN/);
    expect(byId(panel.el, "pl-ready")).toHaveLength(0);
  });

  it("D#598 P3b page: a stacked stop shows the sentence with the parent's number, and the page text holds no null or undefined", async () => {
    const stacked = { ...REVIEW_PASSED, steps: [{ kind: "continue_work_item", state: "done", code: null, result: "ready_human_merges", reasons: ["stacked_on_open_pr", "stacked_on_pr_40", "auto_merge_not_allowed"], at: "2026-10-16T10:00:00Z" }] };
    const { panel } = make(stacked);
    panel.start("item-stacked");
    await flush();
    const [step] = byId(panel.el, "pl-step");
    expect(step.textContent).toContain("Merge gate: not merged, a person merges");
    expect(step.textContent).toContain("This builds on #40, which hasn't merged yet.");
    expect(panel.el.textContent).not.toMatch(/null|undefined|NaN|stacked_on/);
  });

  it("D#598 P3b page: a stacked stop with no recorded number still reads as a sentence", async () => {
    const stacked = { ...REVIEW_PASSED, steps: [{ kind: "continue_work_item", state: "done", code: null, result: "ready_human_merges", reasons: ["stacked_on_open_pr"], at: "2026-10-16T10:00:00Z" }] };
    const { panel } = make(stacked);
    panel.start("item-stacked-2");
    await flush();
    expect(byId(panel.el, "pl-step")[0].textContent).toContain("This builds on a pull request that hasn't merged yet.");
    expect(panel.el.textContent).not.toMatch(/null|undefined|NaN|#undefined|stacked_on/);
  });

  it("shows the Ready to merge banner with the real auto-merge state and the PR link", async () => {
    const { panel } = make(REVIEW_PASSED);
    panel.start("item-3");
    await flush();
    const [banner] = byId(panel.el, "pl-ready");
    expect(banner.textContent).toContain("Ready to merge.");
    expect(byId(banner, "pl-ready-merge")[0].getAttribute("data-auto-merge")).toBe("on");
    expect(byId(banner, "pl-ready-link")[0].attrs.href).toBe("https://github.com/acme/docs/pull/57");
    expect(byId(banner, "pl-ready-link")[0].attrs.rel).toBe("noopener noreferrer");
  });

  it("renders the observed state (refused public change; draft, checks, no auto-merge, public pull request not open) without saying ready or offering the link", async () => {
    const refused = { state: "refused", code: "scan_refused", sentence: "Refused: the scan found something that must not be public", repo: "acme/docs-public", branch: "fx/issue-42", pr_number: null, pr_url: null, head_sha: null, actions: [] };
    const data = { ...REVIEW_PASSED, auto_merge: false, public_change: refused, steps: [{ kind: "continue_work_item", state: "done", code: null, result: "ready_human_merges", reasons: ["pr_draft", "ci_not_green", "auto_merge_not_allowed", "public_pr_not_open"], at: "2026-10-27T10:00:00Z" }] };
    const { panel } = make(data);
    panel.start("item-refused");
    await flush();
    expect(byId(panel.el, "pl-ready")).toHaveLength(0);
    expect(byId(panel.el, "pl-ready-link")).toHaveLength(0);
    expect(byId(panel.el, "pl-ready-merge")).toHaveLength(0);
    const [banner] = byId(panel.el, "pl-ready-blocked");
    expect(banner.textContent).toBe("Not ready to merge yet. " + PUBLIC_REFUSED_SENTENCE + ".");
    expect(panel.el.textContent).not.toMatch(/Ready to merge|a person merges the pull request|Open the pull request on GitHub/);
  });

  it("shows the not-feasible notice with the project manager's reason as TEXT, and the needs-human notice with the executor's account as TEXT", async () => {
    const nf = make(NOT_FEASIBLE);
    nf.panel.start("item-nf");
    await flush();
    const [banner] = byId(nf.panel.el, "pl-not-feasible");
    expect(banner.textContent).toContain("Stopped before building. ");
    expect(banner.textContent).toContain("The project manager says this can't be built as written: ");
    expect(banner.textContent).toContain(NOT_FEASIBLE.notice.reason);
    expect(banner.textContent).toContain("Edit the issue on GitHub and approve again, or close it.");
    expect(byId(nf.panel.el, "pl-needs-human")).toHaveLength(0);
    // model markup stays characters: no element was made from it
    expect(findAll(nf.panel.el, (e) => e.tag === "b" || e.tag === "img")).toHaveLength(0);

    const nh = make(NEEDS_HUMAN);
    nh.panel.start("item-nh");
    await flush();
    const [needs] = byId(nh.panel.el, "pl-needs-human");
    expect(needs.textContent).toContain("Needs a person. ");
    expect(needs.textContent).toContain("The build stopped without a pull request. The executor's own account: ");
    expect(needs.textContent).toContain(NEEDS_HUMAN.notice.reason);
    expect(findAll(nh.panel.el, (e) => e.tag === "img")).toHaveLength(0);
    expect(findAll(needs, (e) => e.tag === "pre")).toHaveLength(1);
    expect(byId(nh.panel.el, "pl-not-feasible")).toHaveLength(0);
  });

  it("shows the check-failed notice, so a Check the build that could not decide is visible on the card", async () => {
    const { panel } = make(CHECK_FAILED);
    panel.start("item-cf");
    await flush();
    const [banner] = byId(panel.el, "pl-check-failed");
    expect(banner.textContent).toBe("Couldn't check the build. " + CHECK_FAILED.notice.reason);
    expect(byId(panel.el, "pl-not-feasible")).toHaveLength(0);
    expect(byId(panel.el, "pl-needs-human")).toHaveLength(0);
  });

  it("no notice is drawn when the response has none", async () => {
    const { panel } = make(OK);
    panel.start("item-ok");
    await flush();
    expect(byId(panel.el, "pl-not-feasible")).toHaveLength(0);
    expect(byId(panel.el, "pl-needs-human")).toHaveLength(0);
  });

  describe("D#598 P8c-3: the pause line for an item a setup request holds", () => {
    const OPEN_UNCHECKED = fx("200-setup-pause-open-unchecked.json");
    const OPEN_CHECKED = fx("200-setup-pause-open-checked.json");
    const WITHDRAWN = fx("200-setup-pause-withdrawn.json");
    const lineOf = (panel) => byId(panel.el, "pl-setup-pause").map((e) => e.textContent);

    it("shows the request's own status sentence for an open request, from the activity read alone", async () => {
      for (const data of [OPEN_UNCHECKED, OPEN_CHECKED]) {
        const { panel, calls } = make(data);
        panel.start("item-sp");
        await flush();
        expect(lineOf(panel)).toEqual([data.setup_pause.sentence]);
        expect(byId(panel.el, "pl-setup-pause")[0].getAttribute("data-state")).toBe("open");
        expect(calls.map((c) => c.url)).toEqual(["/api/v1/work-items/item-sp/activity"]); // no extra request
      }
    });

    it("a request with no sentence shows the generic line, never blank or null", async () => {
      const { panel } = make(WITHDRAWN);
      panel.start("item-sp");
      await flush();
      expect(lineOf(panel)).toEqual([SETUP_PAUSE_WORDS.withdrawn]);
      const open = make({ ...OPEN_CHECKED, setup_pause: { state: "open", sentence: null } });
      open.panel.start("item-sp2");
      await flush();
      expect(lineOf(open.panel)).toEqual([SETUP_PAUSE_WORDS.open]);
      for (const sentence of [undefined, "", "   ", 5]) {
        const m = buildInsight({ ...OK, setup_pause: { state: "open", sentence } });
        expect(m.setupPause.text).toBe(SETUP_PAUSE_WORDS.open);
      }
      for (const text of Object.values(SETUP_PAUSE_WORDS)) expect(text).not.toMatch(/null|undefined|NaN/);
    });

    it("draws nothing without a pause, or with a malformed one", async () => {
      for (const sp of [undefined, null, {}, { state: "done", sentence: "x" }, "open", 3]) {
        const { panel } = make({ ...OK, setup_pause: sp });
        panel.start("item-none");
        await flush();
        expect(lineOf(panel)).toEqual([]);
      }
    });

    it("follows the request on the next refresh, with one activity read per refresh and no other request", async () => {
      const answers = [OPEN_UNCHECKED, OPEN_CHECKED, WITHDRAWN, OK];
      let n = 0;
      const { panel, calls } = make(() => answers[Math.min(n++, answers.length - 1)]);
      panel.start("item-follow");
      await flush();
      const seen = [lineOf(panel)];
      for (let i = 0; i < 3; i++) {
        timers[0].fn();
        await flush();
        seen.push(lineOf(panel));
      }
      expect(seen).toEqual([[OPEN_UNCHECKED.setup_pause.sentence], [OPEN_CHECKED.setup_pause.sentence], [SETUP_PAUSE_WORDS.withdrawn], []]);
      expect(calls).toHaveLength(4);
      expect(new Set(calls.map((c) => c.url))).toEqual(new Set(["/api/v1/work-items/item-follow/activity"]));
    });

    it("shows hostile sentence text as text only", async () => {
      const hostile = "<img src=x onerror=alert(1)>";
      const { panel } = make({ ...OPEN_CHECKED, setup_pause: { state: "open", sentence: hostile } });
      panel.start("item-xss");
      await flush();
      expect(lineOf(panel)).toEqual([hostile]);
      expect(findAll(panel.el, (e) => e.tag === "img")).toHaveLength(0);
    });
  });

  describe("D#7 start gate (c): how the item's start was decided", () => {
    const FX = Object.fromEntries(["asked", "started-person", "started-dial", "declined", "withdrawn", "unknown"].map((k) => [k, fx("200-start-decision-" + k + ".json")]));
    const lineOf = (panel) => byId(panel.el, "pl-start-decision").map((e) => e.textContent);

    it("shows the cloud's sentence for each outcome, with when it was decided, from the activity read alone", async () => {
      for (const [k, data] of Object.entries(FX)) {
        const { panel, calls } = make(data);
        panel.start("item-sd-" + k);
        await flush();
        const [line] = lineOf(panel);
        expect(line.startsWith(data.start_decision.sentence), k).toBe(true);
        if (data.start_decision.at !== null) expect(line.length, k).toBeGreaterThan(data.start_decision.sentence.length + 4); // the time follows
        else expect(line, k).toBe(data.start_decision.sentence);
        expect(byId(panel.el, "pl-start-decision")[0].getAttribute("data-state")).toBe(data.start_decision.state);
        expect(calls).toHaveLength(1);
        expect(line).not.toMatch(/start_work|start_parent|start_after|policy|null|undefined|NaN|[0-9a-f]{8}-[0-9a-f]{4}/);
      }
    });

    it("says who and which setting decided: a person by name, the dial by its preset", () => {
      expect(FX["started-person"].start_decision.sentence).toBe("Started by Ada Lovelace.");
      expect(FX["started-dial"].start_decision.sentence).toMatch(/^Started automatically under your Autonomous setting/);
      expect(FX.declined.start_decision.sentence).toMatch(/^Held by Ada Lovelace\./);
    });

    it("falls back to words for the state when the sentence is missing, and to a generic line for a state it does not know", () => {
      for (const sentence of [undefined, "", "   ", 5, null]) {
        for (const state of ["asked", "started", "declined", "withdrawn"]) expect(buildInsight({ ...OK, start_decision: { state, sentence } }).startDecision.text).toBe(START_DECISION_WORDS[state]);
      }
      for (const state of ["unknown", "brand_new_state", undefined, 7, null]) {
        const m = buildInsight({ ...OK, start_decision: { state, sentence: "" } });
        expect(m.startDecision).toEqual({ state: "unknown", text: START_DECISION_WORDS.unknown });
      }
      for (const text of Object.values(START_DECISION_WORDS)) expect(text).not.toMatch(/null|undefined|NaN|_/);
      expect(buildInsight({ ...OK, start_decision: { state: "started", sentence: "Started by a person.", at: "not a date" } }).startDecision.text).toBe("Started by a person.");
    });

    it("draws nothing without a start decision, or with a malformed one", async () => {
      for (const sd of [undefined, null, "started", 3, [], true]) {
        const { panel } = make({ ...OK, start_decision: sd });
        panel.start("item-sd-none");
        await flush();
        expect(lineOf(panel)).toEqual([]);
      }
    });

    it("shows hostile text as text only", async () => {
      const hostile = "<img src=x onerror=alert(1)>";
      const { panel } = make({ ...OK, start_decision: { state: "started", by: "person", name: hostile, at: null, sentence: "Started by " + hostile + "." } });
      panel.start("item-sd-xss");
      await flush();
      expect(lineOf(panel)).toEqual(["Started by " + hostile + "."]);
      expect(findAll(panel.el, (e) => e.tag === "img")).toHaveLength(0);
    });
  });

  describe("D#7 DW-R5: the decisions recorded for the item", () => {
    const R = fx("200-receipts.json");
    const one = (over) => ({ id: "r1", label: "Starting a small piece of work", class: 2, at: "2026-10-20T09:30:00.000Z", by: "policy", chosen: "start", rejected: "hold", ...over });
    const texts = (data) => (receiptsSection(data) ? receiptsSection(data).items.map((i) => i.text) : null);

    it("has the fixed heading and one line per receipt, newest first as sent, from the activity read alone", async () => {
      const m = buildInsight(R).receipts;
      expect(m.heading).toBe("Decisions recorded for this item");
      expect(RECEIPTS_HEADING).toBe(m.heading);
      expect(m.items).toHaveLength(3);
      expect(m.items[0].text).toMatch(/^Undoing an earlier decision\. Chosen: undo\. Not chosen: keep\. Decided by a person, /);
      expect(m.items[1].text).toMatch(/^Starting a small piece of work\. Chosen: start\. Not chosen: hold\. Decided by your setting, /);
      expect(m.more).toBe("Showing the newest 3 of 52.");
      const { panel } = make(R);
      panel.start("item-rc");
      await flush();
      expect(byId(panel.el, "pl-receipt")).toHaveLength(3);
      expect(byId(panel.el, "pl-receipts-heading").map((e) => e.textContent)).toEqual([RECEIPTS_HEADING]);
    });

    it("tells two receipts of the same type apart by their times", () => {
      const [a, b] = texts({ receipts: [one({ at: "2026-10-22T10:00:00.000Z" }), one({ at: "2026-10-20T09:30:00.000Z" })] });
      expect(a).not.toBe(b);
    });

    it("never makes an empty, null or undefined line, whatever it is given", () => {
      const cases = [
        [one({ label: undefined }), /^A decision\./],
        [one({ label: "  " }), /^A decision\./],
        [one({ at: undefined }), /^Starting a small piece of work\. Chosen: start\. Not chosen: hold\. Decided by your setting\.$/],
        [one({ at: "not a date" }), /Decided by your setting\.$/],
        [one({ by: "robot" }), /^Starting a small piece of work\. Chosen: start\. Not chosen: hold\. \S/],
        [one({ by: undefined, at: undefined }), /^Starting a small piece of work\. Chosen: start\. Not chosen: hold\.$/],
        [one({ chosen: "(not shown)", rejected: 7 }), /^Starting a small piece of work\. Decided by your setting, /],
        [one({ label: "Undoing a decision again after two undos", by: "person" }), /^Undoing a decision again after two undos\. /],
      ];
      for (const [r, re] of cases) {
        const [line] = texts({ receipts: [r] });
        expect(line).toMatch(re);
        expect(line).not.toMatch(/null|undefined|NaN|\[object|Invalid/);
      }
    });

    it("draws nothing for no receipts, a missing list, or entries that are not objects; one good entry among bad ones still shows", () => {
      for (const receipts of [undefined, null, [], "x", 3, {}, [null, 5, "s", []]]) expect(receiptsSection({ receipts })).toBeNull();
      expect(texts({ receipts: [null, one(), 7] })).toHaveLength(1);
      expect(receiptsSection({ receipts: [one()] }).more).toBeNull();
      expect(receiptsSection({ receipts: [one()], receipts_total: "9" }).more).toBeNull();
      expect(buildInsight({ ...OK }).receipts).toBeNull();
    });

    it("shows hostile text as text only", async () => {
      const hostile = "<img src=x onerror=alert(1)>";
      // The receipts read is a second request (D#7 DP7-2f); its failure leaves this plain list.
      const activity = { ...OK, receipts: [one({ label: hostile })] };
      const { panel } = make((url) => (url.endsWith("/receipts") ? new Error("down") : activity));
      panel.start("item-rc-xss");
      await flush();
      expect(byId(panel.el, "pl-receipt").map((e) => e.textContent)).toEqual([hostile + ". Chosen: start. Not chosen: hold. Decided by your setting, " + formatWhen("2026-10-20T09:30:00.000Z") + "."]);
      expect(findAll(panel.el, (e) => e.tag === "img")).toHaveLength(0);
    });
  });

  describe("D#7 DP8-f1: the state flags", () => {
    afterEach(() => vi.unstubAllGlobals());
    const drawn = async (over) => {
      const { panel } = make({ ...OK, ...over });
      panel.start("item-flags");
      await flush();
      return panel;
    };

    it("halted alone draws only the halted flag", async () => {
      const panel = await drawn({ halted: true, waiting_on_answer: false });
      expect(byId(panel.el, "pl-flag-halted")).toHaveLength(1);
      expect(byId(panel.el, "pl-flag-halted")[0].textContent).toBe(FLAG_WORDS.halted);
      expect(byId(panel.el, "pl-flag-waiting_on_answer")).toHaveLength(0);
    });

    it("waiting alone draws 'Waiting for your answer' and no halted flag", async () => {
      const panel = await drawn({ halted: false, waiting_on_answer: true });
      expect(byId(panel.el, "pl-flag-waiting_on_answer")[0].textContent).toBe("Waiting for your answer");
      expect(byId(panel.el, "pl-flag-halted")).toHaveLength(0);
    });

    it("both draw side by side, and neither leaves the live region empty", async () => {
      const both = await drawn({ halted: true, waiting_on_answer: true });
      expect(byId(both.el, "pl-flags")).toHaveLength(1);
      expect(byId(both.el, "pl-flag-halted")).toHaveLength(1);
      expect(byId(both.el, "pl-flag-waiting_on_answer")).toHaveLength(1);
      const none = await drawn({ halted: false, waiting_on_answer: false });
      expect(byId(none.el, "pl-flags")).toHaveLength(1);
      expect(byId(none.el, "pl-flags")[0].textContent).toBe("");
      expect(byId(none.el, "pl-flag-halted")).toHaveLength(0);
      expect(byId(none.el, "pl-flag-waiting_on_answer")).toHaveLength(0);
    });

    it("never draws a raw id, null or undefined, in any of the four states", async () => {
      for (const [halted, waiting_on_answer] of [[true, false], [false, true], [true, true], [false, false]]) {
        const panel = await drawn({ halted, waiting_on_answer });
        const flags = byId(panel.el, "pl-flags").map((f) => f.textContent).join("");
        expect(flags).not.toMatch(/null|undefined|NaN|waiting_on_answer|[0-9a-f]{8}-[0-9a-f]{4}/);
      }
    });

    it("keeps one polite live region across refreshes and writes the flag text into it", async () => {
      let n = 0;
      const answers = [{ ...OK, halted: false, waiting_on_answer: false }, { ...OK, halted: false, waiting_on_answer: true }, { ...OK, halted: true, waiting_on_answer: true }, { ...OK, halted: false, waiting_on_answer: false }];
      const { panel } = make(() => answers[Math.min(n++, answers.length - 1)]);
      panel.start("item-live");
      await flush();
      const [region] = byId(panel.el, "pl-flags");
      expect(region.getAttribute("role")).toBe("status");
      expect(region.getAttribute("aria-live")).toBe("polite");
      expect(region.textContent).toBe("");
      const texts = [];
      for (let i = 0; i < 3; i++) {
        timers[0].fn();
        await flush();
        expect(byId(panel.el, "pl-flags")).toHaveLength(1);
        expect(byId(panel.el, "pl-flags")[0]).toBe(region);
        texts.push(region.textContent);
      }
      expect(texts).toEqual([FLAG_WORDS.waiting_on_answer, FLAG_WORDS.halted + FLAG_WORDS.waiting_on_answer, ""]);
    });

    it("keeps focus on the Needs you button when the card redraws", async () => {
      vi.stubGlobal("window", { FULCWM: { open: vi.fn() }, FULCApps: { get: (id) => (id === NEEDS_YOU_APP ? {} : undefined) } });
      let n = 0;
      const { panel } = make(() => ({ ...OK, halted: false, waiting_on_answer: true, runs: n++ ? OK.runs.slice(0, 2) : OK.runs }));
      panel.start("item-focus");
      await flush();
      const [before] = byId(panel.el, "pl-flag-needs-you");
      before.focus();
      expect(document.activeElement).toBe(before);
      timers[0].fn();
      await flush();
      const [after] = byId(panel.el, "pl-flag-needs-you");
      expect(after).not.toBe(before);
      expect(document.activeElement).toBe(after);
    });

    it("links the waiting flag to Needs you only while that app is registered, and the link opens it", async () => {
      const open = vi.fn();
      vi.stubGlobal("window", { FULCWM: { open }, FULCApps: { get: (id) => (id === NEEDS_YOU_APP ? {} : undefined) } });
      const linked = await drawn({ halted: false, waiting_on_answer: true });
      const [btn] = byId(linked.el, "pl-flag-needs-you");
      expect(btn.textContent).toBe("Needs you");
      btn.on.click();
      expect(open).toHaveBeenCalledWith(NEEDS_YOU_APP);
      vi.stubGlobal("window", { FULCWM: { open }, FULCApps: { get: () => undefined } });
      const unlinked = await drawn({ halted: false, waiting_on_answer: true });
      expect(byId(unlinked.el, "pl-flag-needs-you")).toHaveLength(0);
      expect(byId(unlinked.el, "pl-flag-waiting_on_answer")).toHaveLength(1);
    });
  });

  it("an unchanged answer does not redraw at all, and opening the item again starts from the defaults", async () => {
    const { panel } = make(OK);
    panel.start("item-1");
    await flush();
    const before = byId(panel.el, "pl-ins-run")[0];
    timers[0].fn();
    await flush();
    expect(byId(panel.el, "pl-ins-run")[0]).toBe(before); // same answer: not redrawn
    // The person closes the running review (the click handler runs before the browser toggles).
    const runs = byId(panel.el, "pl-ins-run");
    runs[5].open = true;
    runs[5].kids[0].on.click();
    panel.start("item-1"); // opened again: back to the defaults, loading first
    expect(panel.el.textContent).toBe(SENTENCES.loading);
    await flush();
    expect(byId(panel.el, "pl-ins-run")[5].open).toBe(true);
  });

  it("choices survive a changed answer for the same open item", async () => {
    let n = 0;
    const { panel } = make(() => {
      n += 1;
      const d = structuredClone(OK);
      if (n > 1) d.runs[5].lines.push({ at: "2026-10-03T10:02:00.000Z", text: "Reading src/more.ts" });
      return d;
    });
    panel.start("item-1");
    await flush();
    const runs = byId(panel.el, "pl-ins-run");
    runs[4].open = false;
    runs[4].kids[0].on.click(); // the person opens the executor's run
    runs[5].open = true;
    runs[5].kids[0].on.click(); // and closes the running review
    byId(panel.el, "pl-spec")[0].open = false;
    byId(panel.el, "pl-spec")[0].kids[0].on.click();
    const before = byId(panel.el, "pl-ins-run")[0];
    timers[0].fn();
    await flush();
    expect(byId(panel.el, "pl-ins-run")[0]).not.toBe(before); // redrawn
    const after = byId(panel.el, "pl-ins-run");
    expect(after.map((e) => e.open)).toEqual([false, false, false, false, true, false]);
    expect(byId(panel.el, "pl-spec")[0].open).toBe(true);
    expect(byId(after[5], "pl-feed")[0].kids.length).toBe(OK.runs[5].lines.length + 1);
  });

  it("a failed refresh keeps the last answer and says so; a failed first load is one fixed sentence", async () => {
    const boom = Object.assign(new Error("server text that must never be shown"), { status: 500 });
    let fail = false;
    const { panel } = make(() => (fail ? boom : OK));
    panel.start("item-1");
    await flush();
    fail = true;
    timers[0].fn();
    await flush();
    expect(panel.el.textContent).toContain(SENTENCES.stale);
    expect(byId(panel.el, "pl-ins-run")).toHaveLength(6);
    expect(panel.el.textContent).not.toContain("server text");
    fail = false;
    timers[0].fn();
    await flush();
    expect(panel.el.textContent).not.toContain(SENTENCES.stale);

    const { panel: p2 } = make(boom);
    p2.start("item-9");
    await flush();
    expect(p2.el.textContent).toBe(SENTENCES.error);
  });

  it("a malformed answer is an error, not a half-drawn panel", async () => {
    const { panel } = make({ runs: "no" });
    panel.start("item-1");
    await flush();
    expect(panel.el.textContent).toBe(SENTENCES.error);
  });

  it("shows what the reviewers found, as text: a needs-fix, an unchecked mode on a pass, and a run that gave no verdict", async () => {
    const said = (role, verdict, over = {}) => ({ role, verdict, findings: [], findings_more: 0, findings_unshown: 0, summary: null, not_checked: null, unverified: [], earlier_asked_changes: false, earlier_findings: [], ...over });
    const data = {
      ...structuredClone(OK),
      reviews: [{ head: "a".repeat(40), at: "2026-12-23T10:00:00Z", reviewers: [
        said("code-reviewer", "needs-fix", { findings: ["a.ts:1 - <img src=x> - fix"], findings_more: 3 }),
        said("security-reviewer", "none"),
        said("acceptance-tester", "pass", { not_checked: "runner mode", earlier_asked_changes: true }),
      ] }],
    };
    const panel = createInsightPanel({ call: vi.fn(async () => structuredClone(data)), setInterval: () => 1, clearInterval: () => {} });
    panel.start("a");
    await flush();
    const [block] = byId(panel.el, "pl-reviews");
    expect(block.open).toBe(true);
    expect(findAll(block, (e) => e.tag === "img")).toEqual([]);
    const [asked, silent, passed] = byId(block, "pl-reviewer").map((el) => el.textContent);
    expect(asked).toContain("asked for changes");
    expect(asked).toContain("a.ts:1 - <img src=x> - fix");
    expect(asked).toContain("and 3 more");
    expect(silent).toContain("gave no verdict");
    expect(silent).not.toContain("No findings listed");
    expect(passed).toContain("passed");
    expect(passed).toContain("Did not check: runner mode");
    expect(passed).toContain("An earlier run on the same commit asked for changes.");
    expect(block.textContent).not.toMatch(/undefined|null/);
    panel.stop();
  });

  it("a pass that did not count says so; an earlier run's findings say how many more there are, and why none are listed", async () => {
    const said = (role, verdict, over = {}) => ({ role, verdict, findings: [], findings_more: 0, findings_unshown: 0, summary: null, not_checked: null, unverified: [], earlier_asked_changes: false, earlier_findings: [], earlier_findings_more: 0, earlier_findings_unshown: 0, ...over });
    const data = {
      ...structuredClone(OK),
      reviews: [{ head: "a".repeat(40), at: "2026-12-23T10:00:00Z", reviewers: [
        said("code-reviewer", "not-counted"),
        said("security-reviewer", "pass", { earlier_asked_changes: true, earlier_findings: ["b.ts:2 - old"], earlier_findings_more: 4 }),
        said("acceptance-tester", "pass", { earlier_asked_changes: true, earlier_findings_unshown: 1 }),
        said("debater", "pass", { earlier_asked_changes: true }),
      ] }],
    };
    const panel = createInsightPanel({ call: vi.fn(async () => structuredClone(data)), setInterval: () => 1, clearInterval: () => {} });
    panel.start("a");
    await flush();
    expect(byId(panel.el, "pl-reviews")[0].open).toBe(true);
    const [uncounted, more, unshown, none] = byId(panel.el, "pl-reviewer").map((el) => el.textContent);
    expect(uncounted).toContain("passed, but it did not count");
    expect(uncounted).toContain("dependencies did not install");
    expect(more).toContain("and 4 more");
    expect(more).not.toContain("listed no findings");
    expect(unshown).toContain("1 finding from that run cannot be shown here.");
    expect(none).toContain("That run listed no findings.");
    panel.stop();
  });

  it("shows findings that cannot be shown as such, what could not be checked, an earlier round's findings and a reviewer still at work", async () => {
    const said = (role, verdict, over = {}) => ({ role, verdict, findings: [], findings_more: 0, findings_unshown: 0, summary: null, not_checked: null, unverified: [], earlier_asked_changes: false, earlier_findings: [], ...over });
    const data = {
      ...structuredClone(OK),
      reviews: [{ head: "a".repeat(40), at: "2026-12-23T10:00:00Z", reviewers: [
        said("code-reviewer", "needs-fix", { findings_unshown: 2 }),
        said("security-reviewer", "running", { earlier_asked_changes: true, earlier_findings: ["b.ts:2 - old"] }),
        said("acceptance-tester", "unverifiable", { unverified: ["criterion - no database"] }),
      ] }],
    };
    const panel = createInsightPanel({ call: vi.fn(async () => structuredClone(data)), setInterval: () => 1, clearInterval: () => {} });
    panel.start("a");
    await flush();
    const [unshown, running, unverified] = byId(panel.el, "pl-reviewer").map((el) => el.textContent);
    expect(unshown).toContain("2 findings cannot be shown here.");
    expect(unshown).not.toContain("No findings listed");
    expect(running).toContain("is still reviewing");
    expect(running).toContain("b.ts:2 - old");
    expect(unverified).toContain("criterion - no database");
    expect(unverified).not.toContain("No findings listed");
    panel.stop();
  });

  it("when the module of those sections cannot be loaded, the card says so in their place, keeps the rest, and says to reload", async () => {
    let loads = 0;
    let broken = true;
    vi.resetModules();
    // As Chrome does: an import() that failed once fails from then on, without asking the server again.
    let remembered = null;
    vi.doMock("../apps/pipeline/pipeline-card.js", async (actual) => {
      loads++;
      if (broken) remembered = new Error("404");
      if (remembered) throw remembered;
      return actual();
    });
    try {
      const fresh = await import("../apps/pipeline/pipeline-insight.js");
      const data = { ...structuredClone(OK), reviews: [{ head: "a".repeat(40), at: "x", reviewers: [{ role: "code-reviewer", verdict: "needs-fix", findings: ["bug"] }] }] };
      let tick;
      const panel = fresh.createInsightPanel({ call: vi.fn(async () => structuredClone(data)), setInterval: (f) => ((tick = f), 1), clearInterval: () => {} });
      panel.start("a");
      await flush();
      await vi.waitFor(() => expect(panel.el.textContent).toContain("What the reviewers found: could not be loaded. Reload the page to see it."));
      expect(panel.el.textContent).toContain("Panel discussion: could not be loaded. Reload the page to see it.");
      expect(byId(panel.el, "pl-ins-run").length).toBe(data.runs.length);
      broken = false;
      tick();
      await flush();
      await flush();
      expect(loads).toBeGreaterThan(0);
      expect(byId(panel.el, "pl-finding")).toEqual([]);
      expect(panel.el.textContent).toContain("Reload the page to see it.");
      panel.stop();
    } finally {
      vi.doUnmock("../apps/pipeline/pipeline-card.js");
      vi.resetModules();
    }
  });

  it("a Priority panel import that keeps failing does not retry itself forever, and the next open tries again", async () => {
    let loads = 0;
    vi.resetModules();
    vi.doMock("../apps/pipeline/pipeline-priority.js", async () => {
      loads++;
      throw new Error("offline");
    });
    try {
      const fresh = await import("../apps/pipeline/pipeline-insight.js");
      const panel = fresh.createInsightPanel({ call: vi.fn(async () => structuredClone(OK)), setInterval: () => 1, clearInterval: () => {} });
      panel.start("item-1");
      await flush();
      panel.setItem({ id: "item-1", stage: "triaged", priority: "normal" });
      await vi.waitFor(() => expect(panel.el.textContent).toContain("Priority: could not be loaded. Reload the page to see it."));
      expect(loads).toBe(1);
      // The failure callback calls syncPriority() itself with no external trigger: if that re-entered the load, this
      // test would hang here instead of settling.
      await flush();
      await flush();
      expect(loads).toBe(1);
      // Reopening the item (even the same one) is "the next open": it tries the import again.
      panel.start("item-1");
      await flush();
      panel.setItem({ id: "item-1", stage: "triaged", priority: "normal" });
      await vi.waitFor(() => expect(loads).toBe(2));
      panel.stop();
    } finally {
      vi.doUnmock("../apps/pipeline/pipeline-priority.js");
      vi.resetModules();
    }
  });

  it("D#1028: setMoveNeighbors passes filtered through to the Priority panel's setMoveTargets", async () => {
    vi.resetModules();
    const setMoveTargets = vi.fn();
    vi.doMock("../apps/pipeline/pipeline-priority.js", async () => ({ mount: () => ({ show: () => {}, setMoveTargets, destroy: () => {} }) }));
    try {
      const fresh = await import("../apps/pipeline/pipeline-insight.js");
      const panel = fresh.createInsightPanel({ call: vi.fn(async () => structuredClone(OK)), setInterval: () => 1, clearInterval: () => {} });
      panel.start("item-1");
      await flush();
      panel.setItem({ id: "item-1", stage: "triaged", priority: "normal" });
      await flush();
      await flush();
      panel.setMoveNeighbors({ prevId: "p", nextId: "n", filtered: true });
      expect(setMoveTargets).toHaveBeenCalledWith("p", "n", false, true);
      setMoveTargets.mockClear();
      panel.setMoveNeighbors({ prevId: "p", nextId: "n" });
      expect(setMoveTargets).toHaveBeenCalledWith("p", "n", false, false);
      panel.stop();
    } finally {
      vi.doUnmock("../apps/pipeline/pipeline-priority.js");
      vi.resetModules();
    }
  });

  it("an answer for an item that is no longer open is dropped, and stop aborts the request", async () => {
    let resolveFirst;
    const calls = [];
    const panel = createInsightPanel({
      call: (m, url, b, signal) => {
        calls.push({ url, signal });
        return calls.length === 1 ? new Promise((r) => (resolveFirst = () => r(structuredClone(OK)))) : Promise.resolve(structuredClone(EMPTY));
      },
      setInterval: () => 1,
      clearInterval() {},
    });
    panel.start("a");
    panel.start("b");
    await flush();
    resolveFirst();
    await flush();
    expect(calls[0].signal.aborted).toBe(true);
    expect(panel.el.textContent).toContain(SENTENCES.noRuns); // item b's answer, not a's
    panel.stop();
    expect(calls[1].signal.aborted).toBe(true);
  });

  it("does not poll while the page is hidden", async () => {
    const { panel, call } = make(OK);
    panel.start("item-1");
    await flush();
    document.hidden = true;
    timers[0].fn();
    await flush();
    expect(call).toHaveBeenCalledTimes(1);
    document.hidden = false;
    timers[0].fn();
    await flush();
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("model text is only ever text: no element is built from it", async () => {
    const hostile = structuredClone(OK);
    const payload = '<img src=x onerror="window.__pwn=1"><script>window.__pwn=1</script>';
    hostile.comments[0].body = payload;
    hostile.spec.body = payload;
    hostile.runs[4].summary = payload;
    hostile.runs[5].lines[0].text = payload;
    const { panel } = make(hostile);
    panel.start("item-1");
    await flush();
    expect(findAll(panel.el, (e) => ["img", "script"].includes(e.tag))).toHaveLength(0);
    expect(panel.el.textContent).toContain(payload);
  });
});

describe("D#600 CX-8b: the context button's accessible name is unique per run", () => {
  it("runs of one role are told apart by their place among them; a lone role keeps the short name", () => {
    const mk = (id, role) => ({ id, role, status: "succeeded", runtime: "production", created_at: "2026-10-15T10:00:00Z", lines: [] });
    const m = buildInsight({ runs: [mk("1", "executor"), mk("2", "code-reviewer"), mk("3", "executor")] });
    const labels = m.runs.map((r) => r.contextLabel);
    expect(new Set(labels).size).toBe(labels.length);
    expect(labels[0]).toMatch(/, run 1 of 2$/);
    expect(labels[2]).toMatch(/, run 2 of 2$/);
    expect(labels[1]).toBe("What this run loaded: " + m.runs[1].role);
  });
});

describe("runs that wait for a runner are not read as running", () => {
  const mk = (id, role, status, extra = {}) => ({ id, role, status, runtime: "runner", created_at: "2026-10-24T18:28:00Z", lines: [], ...extra });
  const slot = (cause) => ({ reason: "waiting_for_runner_slot", limited_by: cause, text: "Waiting for a free slot on your runner" });

  it("unclaimed runner runs are not under Running now; the waiting line names them and the cause the runner gave", () => {
    const m = buildInsight({ runs: [mk("1", "code-reviewer", "pending", { wait: slot("memory") }), mk("2", "acceptance-tester", "pending", { wait: slot("memory") })] });
    expect(m.runningText).toBe("Nothing is running right now.");
    expect(m.waitingText).toBe("Waiting for your runner: Code reviewer, Acceptance tester (memory is short)");
  });

  it("a running run keeps Running now while its sibling waits", () => {
    const m = buildInsight({ runs: [mk("1", "executor", "running"), mk("2", "code-reviewer", "pending", { wait: slot("cpu") })] });
    expect(m.runningText).toBe("Running now: Executor");
    expect(m.waitingText).toBe("Waiting for your runner: Code reviewer (the CPU is busy)");
  });

  it("without a cause, the cloud's own sentence for the wait is shown; with none at all, only the names", () => {
    const offline = { reason: "waiting_for_runner", limited_by: null, text: "Waiting for your runner to come online" };
    expect(buildInsight({ runs: [mk("1", "code-reviewer", "pending", { wait: offline })] }).waitingText).toBe("Waiting for your runner: Code reviewer · Waiting for your runner to come online");
    expect(buildInsight({ runs: [mk("1", "code-reviewer", "pending")] }).waitingText).toBe("Waiting for your runner: Code reviewer");
  });

  it("a cause this build does not know falls back to the sentence, never to the code", () => {
    const m = buildInsight({ runs: [mk("1", "code-reviewer", "pending", { wait: { reason: "waiting_for_runner_slot", limited_by: "from_the_future", text: "Waiting for a free slot on your runner" } })] });
    expect(m.waitingText).toBe("Waiting for your runner: Code reviewer · Waiting for a free slot on your runner");
    expect(m.waitingText).not.toContain("from_the_future");
  });

  it("nothing waiting: no waiting line", () => {
    expect(buildInsight(OK).waitingText).toBeNull();
    expect(buildInsight(EMPTY).waitingText).toBeNull();
  });
});

// ── D#598 P1f-6a: the "Public change" block, one page test per state, over the fixtures the real route produced ──────────────────
describe("the Public change block", () => {
  const CASES = [
    ["building", "Building the public change"],
    ["scanning", "Scanning"],
    ["pushed", "Pushed"],
    ["pr_opened", "PR opened"],
    ["refused", "Refused: the scan found something that must not be public"],
    ["pushed_pr_not_opened", "Pushed, PR not opened"],
    ["no_public_change", "No public change"],
    ["refused-retry_limit", "Refused: the push has already been tried three times"],
    ["refused-pairing_off", "Refused: the pairing is off"],
    ["refused-unknown_code", "Refused: the change was not sent"],
    ["refused-runner", "Refused: the public repository could not be reached. Use Build again to try once more."],
  ];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("Node", FakeNode);
    vi.stubGlobal("document", { hidden: false, activeElement: null, createElement: (t) => new FakeEl(t), createTextNode: (text) => ({ text }) });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  async function show(data) {
    const panel = createInsightPanel({ call: vi.fn(async () => structuredClone(data)), setInterval: () => 1, clearInterval: () => {} });
    panel.start("item-1");
    await flush();
    return panel;
  }

  for (const [name, sentence] of CASES) {
    it(name + ": shows the sentence, the full repo name and the branch, with no null or undefined text", async () => {
      const data = fx("200-public-change-" + name + ".json");
      const panel = await show(data);
      const block = byId(panel.el, "pl-public-change");
      expect(block).toHaveLength(1);
      expect(byId(panel.el, "pl-public-change-sentence")[0].textContent).toBe(sentence);
      const where = byId(panel.el, "pl-public-change-where")[0].textContent;
      expect(where).toContain("acme/docs-public");
      expect(where).toContain(data.public_change.branch);
      expect(block[0].textContent).not.toMatch(/null|undefined/);
      // The raw code is never what the person reads for a refusal the copy does not know.
      expect(block[0].textContent).not.toContain("a_code_from_the_future");
    });
  }

  it("a pull request shows as text and one anchor to github.com; a state with none has no anchor", async () => {
    const withPr = await show(fx("200-public-change-pr_opened.json"));
    expect(byId(withPr.el, "pl-public-change-where")[0].textContent).toContain("Pull request #88");
    const links = byId(withPr.el, "pl-public-change-link");
    expect(links).toHaveLength(1);
    expect(links[0].getAttribute("href")).toBe("https://github.com/acme/docs-public/pull/88");
    const without = await show(fx("200-public-change-pushed.json"));
    expect(byId(without.el, "pl-public-change-link")).toHaveLength(0);
  });

  it("an address that is not a github.com pull request gets no anchor", () => {
    const data = fx("200-public-change-pr_opened.json");
    data.public_change.pr_url = "https://evil.example/acme/docs-public/pull/88";
    expect(buildInsight(data).publicChange.prUrl).toBeNull();
    data.public_change.pr_url = "javascript:alert(1)";
    expect(buildInsight(data).publicChange.prUrl).toBeNull();
  });

  it("the anchor leads to exactly this pull request of this repository: another pull request, another repository or another host gets none", () => {
    const data = fx("200-public-change-pr_opened.json");
    data.public_change.pr_url = "https://github.com/acme/docs-public/pull/89";
    expect(buildInsight(data).publicChange.prUrl).toBeNull();
    data.public_change.pr_url = "https://github.com/evil/other/pull/88";
    expect(buildInsight(data).publicChange.prUrl).toBeNull();
    data.public_change.pr_url = "https://github.com/acme/docs-public/pull/88/files";
    expect(buildInsight(data).publicChange.prUrl).toBeNull();
    data.public_change.pr_url = "https://github.com/Acme/Docs-Public/pull/88";
    expect(buildInsight(data).publicChange.prUrl).toBe("https://github.com/Acme/Docs-Public/pull/88");
  });

  it("an item with no public change draws no block", async () => {
    expect(buildInsight(OK).publicChange).toBeNull();
    const panel = await show(OK);
    expect(byId(panel.el, "pl-public-change")).toHaveLength(0);
  });

  it("shows the branch cleanup sentence when the server sends one, and no line when it sends none or an empty one", async () => {
    const sentence = "Branch cleanup left a branch in place because GitHub protects it.";
    expect(buildInsight({ ...OK, branch_cleanup: { sentence } }).branchCleanup).toBe(sentence);
    const panel = await show({ ...OK, branch_cleanup: { sentence } });
    expect(byId(panel.el, "pl-branch-cleanup")[0].textContent).toBe(sentence);
    for (const bad of [undefined, null, { sentence: "" }, { sentence: 3 }]) expect(buildInsight({ ...OK, branch_cleanup: bad }).branchCleanup).toBeNull();
    expect(byId((await show(OK)).el, "pl-branch-cleanup")).toHaveLength(0);
  });
});

describe("the short-Spec refusal notice (spec_refused)", () => {
  const TAIL = " Nothing was saved. Edit the issue on GitHub and approve again, or close it.";
  const banner = (reason) => noticeBanner({ notice: { kind: "spec_refused", reason } });
  const SENTENCES_BY_CODE = {
    invalid_spec_output: "The Spec writer's output was incomplete, so no Spec was published." + TAIL,
    light_answer_missing: "The Spec writer finished, but its answer had no readable final block, so no Spec was published." + TAIL,
    light_answer_too_large: "The Spec writer's answer was too large to keep, so no Spec was published." + TAIL,
    light_spec_empty: "The Spec writer's answer had an empty Spec, so no Spec was published." + TAIL,
    light_private_unclassified: "The Spec writer named a private-only path without saying whether it needs a change, so it was asked again." + TAIL,
    light_change_marks_missing: "The Spec writer didn't say for every point whether checking it needs a change, so it was asked again." + TAIL,
    light_no_browser_point: "The Spec writer left nothing for the browser check to look at, so it was asked again." + TAIL,
    light_split_flag_missing: "The Spec writer's answer didn't say whether the work should be split into several pull requests, so no Spec was published." + TAIL,
    invalid_file_scope: "The Spec writer didn't give a readable list of the files the change may touch, so no Spec was published." + TAIL,
    invalid_planned_prs: "The Spec writer's list of planned pull requests couldn't be read, so no Spec was published." + TAIL,
    planned_prs_too_large: "The Spec writer planned more pull requests than one Spec may hold, so no Spec was published." + TAIL,
    planned_split_missing: "The Spec writer said the work should be split into several pull requests but gave no list of them, so no Spec was published." + TAIL,
    planned_split_unflagged: "The Spec writer listed several pull requests without saying the work should be split, so no Spec was published." + TAIL,
    spec_too_large: "The Spec came out larger than a Spec may be, so it was not published." + TAIL,
    follow_up_not_feasible: "This follow-up isn't feasible as written, so it stopped. Close it if it's no longer needed.",
    follow_up_spec_failed: "The short Spec didn't finish. Approve again to retry.",
    follow_up_too_large: "This follow-up is too large for one pull request. Close it and raise it as its own item.",
    item_halted: "This item is halted, so no Spec was published. Approve it again when you want it to continue, or close it.",
    publish_failed: "The Spec couldn't be saved just now, so it was not published." + TAIL,
    spec_list_unreadable: "The Spec could not be published: it did not list the files it allows. Press Try the Spec again.",
    empty_agent_output: "The Spec writer finished without giving an answer, so no Spec was published. Approve again to try once more, or close it.",
    clone_failed: "The Spec writer couldn't get a copy of the repository, so no Spec was published. Approve again to try once more, or close it.",
  };
  for (const [code, sentence] of Object.entries(SENTENCES_BY_CODE)) {
    it(`${code} reads as its one fixed sentence`, () => {
      expect(banner(code)).toEqual({ kind: "spec_refused", title: "Stopped before building. ", lead: "", tail: "", reason: sentence });
    });
  }
  it("has exactly these sentences, and an unknown or hostile code reads as the generic one, never as the code's own text", () => {
    expect(Object.keys(SPEC_REFUSED_SENTENCES).sort()).toEqual(Object.keys(SENTENCES_BY_CODE).sort());
    for (const code of ["refused", "from_the_future", "constructor", "__proto__", "<b>x</b>"]) expect(banner(code).reason, code).toBe(SPEC_REFUSED_GENERIC);
    expect(SPEC_REFUSED_GENERIC).toBe("The Spec step stopped before publishing a Spec." + TAIL);
  });
});

describe("a request retired for its tracked item (superseded)", () => {
  const ROOT = "3a1f9a52-7a43-4c1e-9b0e-0c5d9a2b7e11";
  const banner = (reason) => noticeBanner({ notice: { kind: "superseded", reason } });
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("Node", FakeNode);
    vi.stubGlobal("document", { hidden: false, activeElement: null, createElement: (t) => new FakeEl(t), createTextNode: (text) => ({ text }) });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  async function show(reason, onOpenItem) {
    const data = { ...structuredClone(OK), stage: "closed", notice: { kind: "superseded", reason } };
    const panel = createInsightPanel({ call: vi.fn(async () => structuredClone(data)), setInterval: () => 1, clearInterval: () => {}, onOpenItem });
    panel.start("item-1");
    await flush();
    return panel;
  }

  it("reads as its one fixed sentence, never the id, and carries the root id only when it is well formed", () => {
    expect(banner(ROOT)).toEqual({ kind: "superseded", title: "", lead: "", tail: "", reason: SUPERSEDED_SENTENCE, rootId: ROOT });
    expect(SUPERSEDED_SENTENCE).toBe("This request moved to its tracked item, which carries the work from here.");
    for (const bad of ["", "not-an-id", "<b>x</b>", ROOT + "x", "__proto__"]) expect(banner(bad), bad).toMatchObject({ reason: SUPERSEDED_SENTENCE, rootId: null });
  });

  it("the card shows the sentence and a link that opens the root item", async () => {
    const open = vi.fn();
    const panel = await show(ROOT, open);
    expect(byId(panel.el, "pl-superseded")).toHaveLength(1);
    expect(byId(panel.el, "pl-notice-reason")[0].textContent).toBe(SUPERSEDED_SENTENCE);
    const link = byId(panel.el, "pl-superseded-link");
    expect(link).toHaveLength(1);
    expect(link[0].textContent).toBe(SUPERSEDED_LINK_LABEL);
    link[0].on.click();
    expect(open).toHaveBeenCalledWith(ROOT);
  });

  it("with no root the sentence shows and no link is drawn (an item of another account is never linked)", async () => {
    const panel = await show("", vi.fn());
    expect(byId(panel.el, "pl-notice-reason")[0].textContent).toBe(SUPERSEDED_SENTENCE);
    expect(byId(panel.el, "pl-superseded-link")).toHaveLength(0);
  });
});

describe("D#694 B6-5: the merge-queue line and the banner read the derived merge_queue, not the steps", () => {
  const AT = "2026-10-31T23:30:00.000Z";
  const queued = (q) => ({ ...REVIEW_PASSED, merge_queue: { at: AT, ...q } });

  it("the banner says Queued to merge only while merge_queue.state is queued; a removal ends it with no new step", () => {
    const steps = [{ kind: "merge_gate", state: "done", code: null, result: "merge_enqueued", reasons: [], at: AT, finished_at: AT }];
    expect(queuedToMerge({ ...queued({ state: "queued" }), steps })).toBe(true);
    expect(readyBanner({ ...queued({ state: "queued" }), steps })).toMatchObject({ queued: true, title: "Queued to merge" });
    // The same steps, the queue took it out: the newest step still says enqueued, but the banner no longer does.
    for (const q of [{ state: "removed", removed_by: "you" }, { state: "removed", removed_by: "github" }, { state: "not_in_queue" }]) {
      expect(queuedToMerge({ ...queued(q), steps }), q.state).toBe(false);
      expect(readyBanner({ ...queued(q), steps })).not.toMatchObject({ queued: true });
    }
    // A step alone, with no derived state, is not enough; and never without a pull request link.
    expect(queuedToMerge({ ...REVIEW_PASSED, steps })).toBe(false);
    expect(queuedToMerge({ ...queued({ state: "queued" }), pr_number: null, repo: null })).toBe(false);
  });

  it.each([
    [{ state: "queued" }, "queued", /^In GitHub's merge queue since Oct 31, 2026, 7:30 PM\.$/],
    [{ state: "queued", position: 3 }, "queued", /^In GitHub's merge queue, position 3 since /],
    [{ state: "removed", removed_by: "you" }, "removed_you", /^Removed from the merge queue by you at Oct 31, 2026, 7:30 PM\.$/],
    [{ state: "removed", removed_by: "person" }, "removed_person", /^Removed from the merge queue by a person on GitHub at /],
    [{ state: "removed", removed_by: "unknown" }, "removed_unknown", /^Removed from the merge queue; who removed it is not known at /],
    [{ state: "removed", removed_by: "github", reason: "merge_conflict" }, "removed_by_host", /^GitHub removed it from the merge queue at Oct 31, 2026, 7:30 PM: merge conflict\.$/],
    [{ state: "removed", removed_by: "github" }, "removed_by_host", /^GitHub removed it from the merge queue at Oct 31, 2026, 7:30 PM\.$/],
    [{ state: "removed", removed_by: "github", reason: "not_in_queue_reconciled" }, "reconciled", /^GitHub's merge queue no longer lists it \(found on a later check\) at /],
    [{ state: "no_answer" }, "no_answer", /^GitHub hasn't said where this pull request is in the merge queue for 6 hours, so a person needs to look at it\.$/],
    [{ state: "not_in_queue" }, "head_moved", /^Waiting for review of the new commit\.$/],
  ])("the line for %j", (q, kind, text) => {
    const line = queueLine(queued(q), "America/New_York");
    expect(line.kind).toBe(kind);
    expect(line.text).toMatch(text);
    expect(line.text).not.toMatch(/null|undefined|NaN|\[object|: \.|:\s*$/);
  });

  it("times are shown in the viewer's zone, never UTC: the same instant reads differently in two zones, and the zone is a parameter the browser fills", () => {
    expect(zoneTime(AT, "America/New_York")).toBe("Oct 31, 2026, 7:30 PM");
    expect(zoneTime(AT, "Asia/Tokyo")).toBe("Nov 1, 2026, 8:30 AM");
    expect(queueLine(queued({ state: "removed", removed_by: "you" }), "Asia/Tokyo").text).toContain("Nov 1, 2026, 8:30 AM");
    expect(queueLine(queued({ state: "removed", removed_by: "you" }), "America/New_York").text).not.toContain("23:30");
    expect(buildInsight(queued({ state: "removed", removed_by: "you" }), "Asia/Tokyo").queueLine.text).toContain("8:30 AM");
  });

  it("a missing or malformed instant drops the time instead of printing it; a reason that is not a plain code (markup, spaces, empty) is dropped, never drawn", () => {
    for (const at of [undefined, null, "", "not a date", 7]) {
      const line = queueLine({ ...REVIEW_PASSED, merge_queue: { state: "removed", removed_by: "you", at } });
      expect(line.text).toBe("Removed from the merge queue by you.");
    }
    for (const reason of ["<img src=x onerror=alert(1)>", "two words", "", "A_B", 5, null, "x".repeat(80)]) {
      const line = queueLine(queued({ state: "removed", removed_by: "github", reason }), "UTC");
      expect(line.text, String(reason)).toBe("GitHub removed it from the merge queue at Oct 31, 2026, 11:30 PM.");
    }
    expect(queueLine(queued({ state: "queued" }), "UTC").text).toMatch(/since Oct 31/);
    expect(queueLine({ ...REVIEW_PASSED, merge_queue: { state: "queued" } }).text).toBe("In GitHub's merge queue since a moment ago.");
  });

  it("D#694 B7-2: the merge_group hint shows only for a removal by the host whose reason code holds timeout or timed_out", async () => {
    expect(QUEUE_TIMEOUT_HINT).toBe("If this repeats, check that your CI runs on `merge_group`.");
    for (const reason of ["timeout", "queue_entry_timeout", "timed_out", "checks_timed_out"]) {
      expect(queueLine(queued({ state: "removed", removed_by: "github", reason }), "UTC").hint, reason).toBe(QUEUE_TIMEOUT_HINT);
    }
    for (const q of [{ removed_by: "github", reason: "merge_conflict" }, { removed_by: "github" }, { removed_by: "github", reason: "not_in_queue_reconciled" }, { removed_by: "you", reason: "timeout" }, { removed_by: "person", reason: "timed_out" }]) {
      expect(queueLine(queued({ state: "removed", ...q }), "UTC").hint, JSON.stringify(q)).toBeUndefined();
    }
    // Drawn as a second line of the card, as a text node, and absent for the other removals.
    vi.useFakeTimers();
    vi.stubGlobal("Node", FakeNode);
    vi.stubGlobal("document", { hidden: false, activeElement: null, createElement: (t) => new FakeEl(t), createTextNode: (text) => ({ text }) });
    try {
      const show = async (q) => {
        const panel = createInsightPanel({ call: vi.fn(async () => structuredClone(queued(q))), setInterval: () => 1, clearInterval: () => {} });
        panel.start("item-1");
        await flush();
        return panel;
      };
      const timedOut = await show({ state: "removed", removed_by: "github", reason: "timeout" });
      expect(byId(timedOut.el, "pl-queue-hint").map((e) => e.textContent)).toEqual([QUEUE_TIMEOUT_HINT]);
      expect(byId(timedOut.el, "pl-queue-line")[0].textContent).toContain("GitHub removed it from the merge queue");
      expect(byId((await show({ state: "removed", removed_by: "you", reason: "timeout" })).el, "pl-queue-hint")).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("nothing to say: no merge_queue, an unknown state, and a state the table does not know all draw no line", () => {
    for (const data of [REVIEW_PASSED, EMPTY, null, undefined, { merge_queue: null }, queued({ state: "sideways" }), { ...REVIEW_PASSED, merge_queue: "queued" }]) expect(queueLine(data), JSON.stringify(data)).toBeNull();
  });

  it("every sentence of the table is fixed text with no placeholder", () => {
    expect(Object.values(QUEUE_SENTENCES).every((v) => typeof v === "string" && v.length > 10 && !/undefined|null|\$\{/.test(v))).toBe(true);
  });
});

// D#598 P1d-1: both author stops have approved copy in both maps, rendered as plain text, and neither is a "person presses merge" stop.
describe("D#598 P1d-1: the author stops", () => {
  const COPY = {
    pr_author_untrusted: [
      "This pull request was opened by someone who isn't an admin or maintainer of the repository, or the platform's app. The platform won't merge it. A person can review it and merge it on GitHub.",
      "Opened by someone outside the repository's admins and maintainers",
    ],
    pr_author_unverified: ["We couldn't check who opened this pull request, so the platform didn't merge it. It is checked again when a check on the pull request next finishes green, or when the pull request is reopened or marked ready. You can press Check the merge to check now.", "Couldn't check who opened the pull request"],
  };

  it("pr_author_unverified names what really asks again (a check finishing green, a reopen or ready, the Check the merge press) and promises no next try", () => {
    const text = reasonWord("pr_author_unverified");
    expect(text).toMatch(/finishes green/);
    expect(text).toMatch(/reopened or marked ready/);
    expect(text).toMatch(/press Check the merge/);
    expect(text).not.toMatch(/next try|checks again/i);
  });

  for (const [code, [long, short]] of Object.entries(COPY)) {
    it(`${code}: the long sentence on the step row, the short line on the card, no null or undefined anywhere`, () => {
      expect(reasonWord(code)).toBe(long);
      expect(blockingSentence(code)).toBe(short);
      const row = stepView({ at: "2026-11-01T12:00:00Z", kind: "merge_gate", state: "done", result: "ready_human_merges", reasons: [code] });
      expect(row.reasons).toEqual([long]);
      expect(mergeBlockSentence({ steps: [{ result: "ready_human_merges", reasons: [code] }] })).toBe(short);
      for (const text of [long, short, row.text, ...row.reasons]) expect(text).not.toMatch(/null|undefined|_/);
      expect(PERSON_MERGES_REASONS).not.toContain(code);
    });
  }

});

describe("D#519 MQ4-d: the merge-conflict fix round lines", () => {
  const withConflict = (extra) => ({ ...REVIEW_PASSED, ...extra });
  const RUNNING = { conflict_round: { running: true, attempt: 1, of: 2, base_ref: "main" } };
  const SPENT = { conflict_stop: { kind: "attempts_spent", attempts: 2, files: ["src/a.ts", "src/b.ts"], base_ref: "main" } };
  const FOREIGN = { conflict_stop: { kind: "foreign_commits", attempts: 0, files: ["src/a.ts"], base_ref: "main" } };
  const DIRECT = { conflict_stop: { kind: "direct", attempts: 0, files: [], base_ref: "main" } };
  const BAD_WORDS = /null|undefined|NaN|\[object|\{|\}|\s\s|\s\.|:\s*$/;

  it("C6-d1: each of the five sentences, word for word, with the structured values", () => {
    expect(conflictLine(withConflict(RUNNING)).text).toBe("Resolving a conflict with main: fix attempt 1 of 2 is running.");
    expect(conflictLine(withConflict(SPENT)).text).toBe("It conflicts with main in src/a.ts, src/b.ts. We tried 2 times, so a person needs to resolve it.");
    // A renumber round is not a conflict fix: it has its own words, filled from the structured fields only (kind, branch, two counts).
    const renumber = conflictLine(withConflict({ conflict_round: { ...RUNNING.conflict_round, kind: "renumber" } }));
    expect(renumber).toEqual({ kind: "running", text: "Renumbering its new files to follow main: attempt 1 of 2 is running." });
    expect(renumber.text).not.toMatch(/conflict/i);
    expect(conflictLine(withConflict({ conflict_round: { ...RUNNING.conflict_round, kind: "conflict" } })).text).toBe("Resolving a conflict with main: fix attempt 1 of 2 is running.");
    // D#483 S5-j2e-RUNNER: a runner's merge held for an overlap is not a conflict: the two states say what is happening, and never use the conflict words.
    const updating = conflictLine(withConflict({ conflict_round: { ...RUNNING.conflict_round, kind: "overlap" } }));
    expect(updating).toEqual({ kind: "running", text: "Updating from main: round 1 of 2 is running. Files this change shares with it changed after the last review." });
    const reviewing = conflictLine(withConflict({ conflict_round: { ...RUNNING.conflict_round, kind: "overlap_review" } }));
    expect(reviewing).toEqual({ kind: "running", text: "Reviewing the merge of main: round 1 of 2." });
    for (const line of [updating, reviewing]) expect(line.text).not.toMatch(/conflict|[_<>]|undefined|null/i);
    expect(conflictLine(withConflict(FOREIGN)).text).toBe("It conflicts with main in src/a.ts, and these files have commits we didn't write, so a person needs to resolve it.");
    expect(conflictLine(withConflict(DIRECT)).text).toBe("It conflicts with main. Automatic conflict fixes don't run for this repository yet, so a person needs to resolve it.");
    // history_rewritten names nothing, so it is the section 5 sentence every time; the old sentence stays as the table's fallback.
    const rewritten = withConflict({ steps: [{ kind: "merge_gate", result: "ready_human_merges", reasons: ["history_rewritten"] }] });
    expect(mergeBlockSentence(rewritten)).toBe("This branch's history was rewritten, so its reviews no longer apply.");
    expect(BLOCKING_SENTENCES.history_rewritten).toBe("The branch history was rewritten after review");
  });

  it("a foreign_commits stop with no file list says 'some files', never an empty list", () => {
    const foreign = (files, base_ref = "main") => conflictLine(withConflict({ conflict_stop: { kind: "foreign_commits", attempts: 0, files, base_ref } })).text;
    expect(foreign([])).toBe("It conflicts with main, and some files have commits we didn't write, so a person needs to resolve it.");
    expect(foreign([null, "", " "], null)).toBe("It conflicts with its target branch, and some files have commits we didn't write, so a person needs to resolve it.");
    expect(foreign(["src/a.ts"])).toBe("It conflicts with main in src/a.ts, and these files have commits we didn't write, so a person needs to resolve it.");
  });

  it("a path or branch with a bidi override or a zero-width character is drawn as text, not as markup, and never changes the sentence's fixed words", async () => {
    const odd = "src/‮evil​.ts";
    const text = conflictLine(withConflict({ conflict_stop: { kind: "foreign_commits", attempts: 0, files: [odd, "<img src=x onerror=alert(1)>"], base_ref: "ma​in" } })).text;
    expect(text).toBe("It conflicts with ma​in in " + odd + ", <img src=x onerror=alert(1)>, and these files have commits we didn't write, so a person needs to resolve it.");
    vi.useFakeTimers();
    vi.stubGlobal("Node", FakeNode);
    vi.stubGlobal("document", { hidden: false, activeElement: null, createElement: (t) => new FakeEl(t), createTextNode: (text) => ({ text }) });
    try {
      const panel = createInsightPanel({ call: vi.fn(async () => structuredClone(withConflict({ conflict_stop: { kind: "foreign_commits", attempts: 0, files: [odd], base_ref: "main" } }))), setInterval: () => 1, clearInterval: () => {} });
      panel.start("item-1");
      await flush();
      const line = byId(panel.el, "pl-conflict-line")[0];
      expect(line.textContent).toContain(odd);
      // Only a text node child: no element was made out of the path.
      expect(line.kids.filter((c) => c instanceof FakeEl)).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("the attempts sentence says 'once' for one try and 'k times' from two", () => {
    const spent = (attempts) => conflictLine(withConflict({ conflict_stop: { kind: "attempts_spent", attempts, files: ["src/a.ts"], base_ref: "main" } })).text;
    expect(spent(1)).toBe("It conflicts with main in src/a.ts. We tried once, so a person needs to resolve it.");
    expect(spent(2)).toBe("It conflicts with main in src/a.ts. We tried 2 times, so a person needs to resolve it.");
    expect(spent(3)).toContain("We tried 3 times,");
  });

  it("C6-d1: the lines are drawn on the card as plain text with a status role, one per state", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("Node", FakeNode);
    vi.stubGlobal("document", { hidden: false, activeElement: null, createElement: (t) => new FakeEl(t), createTextNode: (text) => ({ text }) });
    try {
      for (const extra of [RUNNING, SPENT, FOREIGN, DIRECT]) {
        const panel = createInsightPanel({ call: vi.fn(async () => structuredClone(withConflict(extra))), setInterval: () => 1, clearInterval: () => {} });
        panel.start("item-1");
        await flush();
        const lines = byId(panel.el, "pl-conflict-line");
        expect(lines, JSON.stringify(extra)).toHaveLength(1);
        expect(lines[0].textContent).toBe(conflictLine(withConflict(extra)).text);
      }
      const none = createInsightPanel({ call: vi.fn(async () => structuredClone(REVIEW_PASSED)), setInterval: () => 1, clearInterval: () => {} });
      none.start("item-1");
      await flush();
      expect(byId(none.el, "pl-conflict-line")).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("C6-d2: an executor summary with a code-like and a file-like string never reaches the conflict line", () => {
    const run = { id: "r1", role: "executor", status: "succeeded", summary: "Resolved MERGE_CONFLICT_CODE_9 in secret/evil.ts", lines: [], actions: [] };
    for (const extra of [RUNNING, SPENT, FOREIGN, DIRECT]) {
      const data = { ...REVIEW_PASSED, runs: [run], ...extra };
      expect(conflictLine(data).text).not.toMatch(/MERGE_CONFLICT_CODE_9|secret\/evil\.ts|Resolved/);
      expect(JSON.stringify(buildInsight(data).conflictLine)).not.toMatch(/MERGE_CONFLICT_CODE_9|secret\/evil\.ts/);
    }
    // Summary-shaped fields on the conflict objects themselves are not read either.
    expect(conflictLine(withConflict({ conflict_round: { ...RUNNING.conflict_round, summary: "SUMMARY_TEXT", sentence: "SENTENCE_TEXT" } })).text).not.toMatch(/SUMMARY_TEXT|SENTENCE_TEXT/);
  });

  it("C6-d3: no null, undefined or empty value in any state, including missing branch, files and counts", () => {
    const states = [
      RUNNING, SPENT, FOREIGN, DIRECT,
      { conflict_round: { running: true, attempt: 2, of: 2, base_ref: null } },
      { conflict_stop: { kind: "attempts_spent", attempts: 1, files: [], base_ref: null } },
      { conflict_stop: { kind: "foreign_commits", attempts: 0, files: [null, "", "  ", "ok.ts"], base_ref: "" } },
      { conflict_stop: { kind: "foreign_commits", attempts: 0, files: [], base_ref: undefined } },
      { conflict_stop: { kind: "direct", attempts: 0, files: null, base_ref: null } },
    ];
    for (const extra of states) {
      const line = conflictLine(withConflict(extra));
      expect(line, JSON.stringify(extra)).not.toBeNull();
      expect(line.text.trim()).not.toBe("");
      expect(line.text).not.toMatch(BAD_WORDS);
    }
    expect(conflictLine(withConflict({ conflict_round: { running: true, attempt: 2, of: 2, base_ref: null } })).text).toBe(`Resolving a conflict with ${CONFLICT_NO_BRANCH}: fix attempt 2 of 2 is running.`);
    expect(conflictLine(withConflict({ conflict_stop: { kind: "direct", attempts: 0, files: [], base_ref: null } })).text).toBe("It conflicts with its target branch. Automatic conflict fixes don't run for this repository yet, so a person needs to resolve it.");
    // A shape the table does not know says nothing, never a half sentence.
    for (const bad of [{ conflict_round: { running: true, attempt: 0, of: 2 } }, { conflict_round: { running: false, attempt: 1, of: 2 } }, { conflict_stop: { kind: "attempts_spent", attempts: null } }, { conflict_stop: { kind: "sideways" } }, { conflict_stop: "x" }, {}]) {
      expect(conflictLine(withConflict(bad)), JSON.stringify(bad)).toBeNull();
    }
    expect(conflictLine(null)).toBeNull();
    expect(Object.values(CONFLICT_SENTENCES).every((f) => typeof f === "function")).toBe(true);
  });

  it("more than 10 files names ten and then 'and {k} more'; ten or fewer name them all", () => {
    const files = (n) => Array.from({ length: n }, (_, i) => `f${i + 1}.ts`);
    const text = (n) => conflictLine(withConflict({ conflict_stop: { kind: "foreign_commits", attempts: 0, files: files(n), base_ref: "main" } })).text;
    expect(text(10)).toContain("in f1.ts, f2.ts, f3.ts, f4.ts, f5.ts, f6.ts, f7.ts, f8.ts, f9.ts, f10.ts,");
    expect(text(10)).not.toContain("more");
    expect(text(11)).toContain("in f1.ts, f2.ts, f3.ts, f4.ts, f5.ts, f6.ts, f7.ts, f8.ts, f9.ts, f10.ts and 1 more,");
    expect(text(100)).toContain("f10.ts and 90 more,");
    expect(text(11)).not.toContain("f11.ts");
  });

  it("C6-d4: the running sentence is derived from the response alone: the next read without conflict_round has no line", () => {
    expect(buildInsight(withConflict(RUNNING)).conflictLine.kind).toBe("running");
    expect(buildInsight(REVIEW_PASSED).conflictLine).toBeNull();
  });
});

describe("D#598 P3c: a queued stacked child's line, from the derived stacked_wait", () => {
  const withWait = (state, parent_pr) => ({ ...REVIEW_PASSED, stacked_wait: { state, parent_pr } });
  const EXPECTED = {
    waiting: ["Waiting for #40 to merge.", "Waiting for its parent pull request to merge."],
    moving: ["#40 merged. This pull request now goes to the main branch.", "Its parent pull request merged. This pull request now goes to the main branch."],
    conflict: ["Conflict after #40 merged: a fix round is running.", "Conflict after its parent pull request merged: a fix round is running."],
    parent_closed: ["#40 was closed without merging, so this pull request can't merge as it is. A person needs to decide.", "Its parent pull request was closed without merging, so this pull request can't merge as it is. A person needs to decide."],
    retarget_failed: ["We couldn't move this pull request onto the main branch, so a person needs to do it.", "We couldn't move this pull request onto the main branch, so a person needs to do it."],
  };

  it.each(Object.entries(EXPECTED))("%s: the fixed sentence with the parent's number, and 'its parent pull request' when it is unknown", (state, [known, unknown]) => {
    expect(stackedLine(withWait(state, 40))).toEqual({ kind: state, text: known });
    expect(stackedLine(withWait(state, null))).toEqual({ kind: state, text: unknown });
    expect(buildInsight(withWait(state, 40), "UTC").stackedLine.text).toBe(known);
  });

  it("all five states, with a known, a missing and a malformed number, never print null, undefined or NaN", () => {
    expect(Object.keys(STACKED_SENTENCES).sort()).toEqual(Object.keys(EXPECTED).sort());
    for (const state of Object.keys(EXPECTED)) {
      for (const n of [40, null, undefined, "40", "not a number", NaN, 0, -3, 1.5, {}, []]) {
        const line = stackedLine(withWait(state, n));
        expect(line.text, `${state} ${String(n)}`).not.toMatch(/null|undefined|NaN|\[object/);
        if (typeof n !== "number" || !Number.isInteger(n) || n < 1) expect(line.text).not.toMatch(/#/);
      }
    }
  });

  it("a number-like string anywhere else in the answer (an executor's summary, a run's text) never fills a brace; only parent_pr does", () => {
    const hostile = { ...withWait("waiting", null), summary: "#999 merged", runs: [{ role: "executor", summary: "parent is #777" }], pr_number: 555 };
    expect(stackedLine(hostile).text).toBe("Waiting for its parent pull request to merge.");
    expect(stackedLine(withWait("waiting", "#999")).text).toBe("Waiting for its parent pull request to merge.");
  });

  it("an item with no stacked_wait, an unknown state, or no answer says nothing", () => {
    expect(stackedLine(REVIEW_PASSED)).toBeNull();
    expect(stackedLine(withWait("something_else", 40))).toBeNull();
    expect(stackedLine(withWait("constructor", 40))).toBeNull();
    expect(stackedLine(null)).toBeNull();
    expect(buildInsight(REVIEW_PASSED, "UTC").stackedLine).toBeNull();
  });

  it("the panel draws it as a text node line of its own, only when there is one", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("Node", FakeNode);
    vi.stubGlobal("document", { hidden: false, activeElement: null, createElement: (t) => new FakeEl(t), createTextNode: (text) => ({ text }) });
    try {
      const show = async (data) => {
        const panel = createInsightPanel({ call: vi.fn(async () => structuredClone(data)), setInterval: () => 1, clearInterval: () => {} });
        panel.start("item-1");
        await flush();
        return panel;
      };
      const line = byId((await show(withWait("moving", 40))).el, "pl-stacked-line");
      expect(line.map((e) => e.textContent)).toEqual(["#40 merged. This pull request now goes to the main branch."]);
      expect(byId((await show(REVIEW_PASSED)).el, "pl-stacked-line")).toHaveLength(0);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

describe("D#598 P3c (C25): one line, not two, for a stacked child in a conflict round", () => {
  const RUNNING = { conflict_round: { running: true, attempt: 1, of: 2, base_ref: "main" } };
  const SPENT = { conflict_stop: { kind: "attempts_spent", attempts: 2, files: ["src/a.ts"], base_ref: "main" } };
  it("a stacked child in a round shows only 'Conflict after #n merged'; an ordinary item keeps the running line; a stop line is never hidden", () => {
    const stacked = { ...REVIEW_PASSED, ...RUNNING, stacked_wait: { state: "conflict", parent_pr: 40 } };
    const m = buildInsight(stacked, "UTC");
    expect(m.stackedLine.text).toBe("Conflict after #40 merged: a fix round is running.");
    expect(m.conflictLine).toBeNull();
    expect(buildInsight({ ...REVIEW_PASSED, ...RUNNING }, "UTC").conflictLine.kind).toBe("running");
    expect(buildInsight({ ...REVIEW_PASSED, ...SPENT, stacked_wait: { state: "waiting", parent_pr: 40 } }, "UTC").conflictLine.kind).toBe("attempts_spent");
  });
});

describe("a merge in the repository may have left this pull request conflicting: the line from the derived sibling_conflict", () => {
  const SIBLING = fx("200-sibling-conflict.json");
  const withAfter = (after_pr) => ({ ...REVIEW_PASSED, sibling_conflict: { after_pr } });

  it("is one fixed sentence with the merged pull request's number", () => {
    expect(SIBLING_CONFLICT_SENTENCE(41)).toBe("Conflicts with main after #41 merged.");
    expect(siblingConflictLine(SIBLING)).toEqual({ text: "Conflicts with main after #41 merged." });
    expect(buildInsight(SIBLING, "UTC").siblingLine.text).toBe("Conflicts with main after #41 merged.");
  });

  it("says nothing without the field, and prints no null, undefined or NaN for a missing or malformed number", () => {
    expect(siblingConflictLine(REVIEW_PASSED)).toBeNull();
    expect(siblingConflictLine(null)).toBeNull();
    expect(buildInsight(REVIEW_PASSED, "UTC").siblingLine).toBeNull();
    for (const n of [null, undefined, "41", "not a number", NaN, 0, -3, 1.5, {}, []]) expect(siblingConflictLine(withAfter(n)), String(n)).toBeNull();
    for (const bad of [null, "41", 41, [], [41]]) expect(siblingConflictLine({ ...REVIEW_PASSED, sibling_conflict: bad }), JSON.stringify(bad)).toBeNull();
  });

  it("a number-like string anywhere else in the answer never fills it; only after_pr does", () => {
    const hostile = { ...REVIEW_PASSED, summary: "#999 merged", pr_number: 555, runs: [{ role: "executor", summary: "after #777" }] };
    expect(siblingConflictLine(hostile)).toBeNull();
    expect(siblingConflictLine({ ...hostile, sibling_conflict: { after_pr: 41, note: "#999" } }).text).toBe("Conflicts with main after #41 merged.");
  });

  it("a stacked child's own 'Conflict after #n merged' line is not drawn twice", () => {
    const stacked = { ...withAfter(41), stacked_wait: { state: "conflict", parent_pr: 40 } };
    expect(buildInsight(stacked, "UTC").siblingLine).toBeNull();
    expect(buildInsight({ ...withAfter(41), stacked_wait: { state: "waiting", parent_pr: 40 } }, "UTC").siblingLine.text).toBe("Conflicts with main after #41 merged.");
  });

  it("the panel draws it as a text node line of its own, only when there is one", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("Node", FakeNode);
    vi.stubGlobal("document", { hidden: false, activeElement: null, createElement: (t) => new FakeEl(t), createTextNode: (text) => ({ text }) });
    try {
      const show = async (data) => {
        const panel = createInsightPanel({ call: vi.fn(async () => structuredClone(data)), setInterval: () => 1, clearInterval: () => {} });
        panel.start("item-1");
        await flush();
        return panel;
      };
      expect((byId((await show(SIBLING)).el, "pl-sibling-conflict")).map((e) => e.textContent)).toEqual(["Conflicts with main after #41 merged."]);
      expect(byId((await show(REVIEW_PASSED)).el, "pl-sibling-conflict")).toHaveLength(0);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

describe("D#598 P1g-1: a public pull request update that stopped is drawn as what happened", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("Node", FakeNode);
    vi.stubGlobal("document", { hidden: false, activeElement: null, createElement: (t) => new FakeEl(t), createTextNode: (text) => ({ text }) });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  const SENTENCES_BY_STAGE = [
    ["merged", "Public PR already merged. The fix round finished, but the public pull request was already merged, so nothing was pushed. Follow-up work becomes a new item."],
    ["closed_unmerged", "Public PR closed. The fix round finished, but the public pull request was closed without merging, so it was not updated. To update it, reopen the pull request on GitHub first."],
    ["needs_human", "Public PR is open but the pairing is off. The fix round finished, but this repository is no longer paired with its public repository, so the open public pull request was not updated. Turn the pairing back on in the repository settings, or leave the pull request as it is."],
  ];
  it("the banner is the server's whole sentence, with none of the failed-build words", () => {
    for (const [, reason] of SENTENCES_BY_STAGE) {
      expect(noticeBanner({ notice: { kind: "public_update_stopped", reason } })).toEqual({ kind: "public_update_stopped", title: "", lead: "", tail: "", reason });
    }
  });
  it("a spending wait shows the server's sentence with its figure, and no words of the card's own", () => {
    const reason = "This item is waiting: its next step does not fit its spend limit. A limit of $0.80 is enough. Answer the question in Needs you.";
    expect(noticeBanner({ notice: { kind: "spend_wait", reason } })).toEqual({ kind: "spend_wait", title: "", lead: "", tail: "", reason });
  });
  it("a failed job of the app's shows the server's sentence alone", () => {
    const reason = "The app's job for this item failed, so nothing is running. Press Approve and start to try again.";
    expect(noticeBanner({ notice: { kind: "job_failed", reason } })).toEqual({ kind: "job_failed", title: "", lead: "", tail: "", reason });
  });
  it("a build that changed nothing shows the server's sentence under its own test id, without the failed-build words", async () => {
    for (const stage of ["closed", "needs_human"]) {
      const reason = "Nothing needed changing. No pull request was opened.";
      const panel = createInsightPanel({ call: vi.fn(async () => ({ ...structuredClone(OK), stage, notice: { kind: "no_change", reason } })), setInterval: () => 1, clearInterval: () => {} });
      panel.start("item-1");
      await flush();
      expect(byId(panel.el, "pl-no-change"), stage).toHaveLength(1);
      expect(byId(panel.el, "pl-needs-human"), stage).toHaveLength(0);
      expect(byId(panel.el, "pl-notice-reason")[0].textContent, stage).toBe(reason);
    }
  });
  it("the card for a merged item and for a closed-unmerged item shows the sentence under its own test id, not 'Needs a person'", async () => {
    for (const [stage, reason] of SENTENCES_BY_STAGE) {
      const data = { ...structuredClone(OK), stage, notice: { kind: "public_update_stopped", reason } };
      const panel = createInsightPanel({ call: vi.fn(async () => structuredClone(data)), setInterval: () => 1, clearInterval: () => {} });
      panel.start("item-1");
      await flush();
      expect(byId(panel.el, "pl-public-update-stopped"), stage).toHaveLength(1);
      expect(byId(panel.el, "pl-needs-human"), stage).toHaveLength(0);
      expect(byId(panel.el, "pl-notice-reason")[0].textContent, stage).toBe(reason);
    }
  });
});
