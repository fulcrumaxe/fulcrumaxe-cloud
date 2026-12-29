import { describe, expect, it } from "vitest";
import { buildExecutorPrompt } from "../src/advance/build.js";
import { buildLightSpecPrompt } from "../src/advance/lightSpec.js";
import { buildRespecPrompt } from "../src/advance/respec.js";
import { buildSpecPrompt, withAllowedFilesSection } from "../src/plan/spec.js";
import { buildFixPrompt, buildReviewPrompt, type FixPromptInput, type ReviewPromptInput } from "../src/review/reviewPrompts.js";

/** The built prompt text for the Spec's file list and for a failing existing test (item 64: the #743 and #777 shapes). Text only: what a model does with it is not tested here. */

// #743: a Spec that lists the feature's own files and whose new table, role and route also force inventories, restatement lists and a fixture.
const SPEC_743 = withAllowedFilesSection("1. A new table, role and route.\n", ["packages/db/migrations/2000_new.sql", "packages/api/src/routes/new.ts"]);
const NO_LIST = "1. The footer shows the year.\n";

const HEAD = "a".repeat(40);
const REVIEW: ReviewPromptInput = { role: "code-reviewer", owner: "acme", name: "widgets", issue: 7, branch: "fx/issue-7", pr: 41, headSha: HEAD, baseRef: "main", version: 3, spec: SPEC_743 };
const FIX: FixPromptInput = { owner: "acme", name: "widgets", issue: 7, branch: "fx/issue-7", pr: 41, headSha: HEAD, version: 3, spec: SPEC_743, findings: [{ role: "security-reviewer", verdict: "needs-fix", findings: ["test/copy.test.mjs fails"], summary: "" }] };
const BUILD = { owner: "acme", name: "widgets", number: 7, version: 3, spec: SPEC_743, branch: "fx/issue-7" };
const ROLES = ["code-reviewer", "acceptance-tester", "security-reviewer", "debater"] as const;

describe("#743: a file the Spec's own work forces", () => {
  it.each(ROLES)("%s on either runtime: not refused for the list alone; the builder's named reason is confirmed; everything else is still refused", (role) => {
    for (const runtime of [undefined, "runner"] as const) {
      const p = buildReviewPrompt({ ...REVIEW, role, ...(runtime ? { runtime } : {}) });
      expect(p).toContain("A file outside the list is not a finding by itself");
      expect(p).toContain("you confirm that reason yourself");
      expect(p).toContain("The builder's reason is a claim to check, not proof");
      expect(p).toContain(`git log --format=%B origin/main..${HEAD}`);
      expect(p).toContain("inventory, registry or list that a fail-closed test requires");
      expect(p).toContain("never remove or loosen an entry, or the guard itself");
      expect(p).toContain("This never covers a file under `.github/`, a private-only path");
      expect(p).toContain("Every other file outside the list is still refused.");
    }
  });

  it("a sandbox builder is told the reviewers hold it to the list, and to name each forced file with its reason", () => {
    const p = buildExecutorPrompt(BUILD);
    expect(p).toContain("The reviewers hold this run to that list and judge every file outside it.");
    expect(p).toContain("`Outside the Spec's list: <path>: <why>`");
    expect(p).not.toContain("The platform refuses a pull request that changes any other file");
  });

  it("a runner builder is told the truth for its side: the platform refuses the file, reason or not", () => {
    const p = buildExecutorPrompt({ ...BUILD, runtime: "runner" });
    expect(p).toContain("The platform refuses a pull request that changes any other file, and naming a reason does not change that.");
    expect(p).not.toContain("Outside the Spec's list:");
  });

  it("a sandbox fix round may answer 'not named' with a commit message, and never by reverting needed work", () => {
    expect(buildFixPrompt(FIX)).toContain("git commit --allow-empty");
    expect(buildFixPrompt({ ...FIX, runtime: "runner" })).not.toContain("--allow-empty");
  });

  it("a paired repository is not asked for an empty commit: it publishes nothing and stops the item", () => {
    const p = buildFixPrompt({ ...FIX, privatePaths: ["internal/**"] });
    expect(p).not.toContain("--allow-empty");
    expect(p).toContain("an empty commit publishes nothing and stops the item. Do not commit only to add the line");
    expect(p).not.toContain("not published");
  });

  it("a person's Request changes round is not told that an unlisted file is refused", () => {
    expect(buildFixPrompt(FIX)).toContain("Any other file outside the list is refused");
    const p = buildFixPrompt({ ...FIX, person: true });
    expect(p).not.toContain("is refused");
    expect(p).toContain("If what the person asked for needs another file, change it, and name it with the reason");
  });

  it.each([["with", FIX.spec], ["without", NO_LIST]])("a person's round counts their request like the Spec for an existing test, %s a file list", (_l, spec) => {
    const line = "A person's request for changes (their note) counts like the Spec here.";
    expect(buildFixPrompt({ ...FIX, spec, person: true })).toContain(line);
    expect(buildFixPrompt({ ...FIX, spec })).not.toContain(line);
  });

  it("a Spec with no file list gets none of this", () => {
    expect(buildReviewPrompt({ ...REVIEW, spec: NO_LIST })).not.toContain("outside the list");
    expect(buildExecutorPrompt({ ...BUILD, spec: NO_LIST })).not.toContain("list of files it allows");
  });
});

describe("#777: an existing test that fails because of the change", () => {
  it.each([
    ["sandbox build", buildExecutorPrompt(BUILD)],
    ["runner build", buildExecutorPrompt({ ...BUILD, runtime: "runner" })],
    ["sandbox fix round", buildFixPrompt(FIX)],
    ["runner fix round", buildFixPrompt({ ...FIX, runtime: "runner" })],
  ])("%s: decides whether the test or the change is wrong, and never weakens a right test", (_who, p) => {
    expect(p).toContain("first decide which is wrong, the test or your change, and say which and why");
    expect(p).toContain("If the test is right, fix your change and leave the test as it is.");
    expect(p).toContain("Change an existing test only where the Spec itself asks for the behaviour it no longer matches");
    expect(p).toContain("Never delete, skip or weaken a test to make it pass.");
  });

  it.each(ROLES)("%s checks that decision for itself", (role) => {
    const p = buildReviewPrompt({ ...REVIEW, role });
    expect(p).toContain("Decide yourself for each whether the test or the change is wrong");
    expect(p).toContain("the change is wrong: `needs-fix`, and say to fix the code and keep the test");
    expect(p).toContain("A test deleted, skipped or weakened to make the change pass is never in scope.");
  });
});

describe("an outdated test outside the list", () => {
  it("sandbox builder and reviewers: in scope only for behaviour the Spec asks for", () => {
    for (const p of [buildExecutorPrompt(BUILD), buildFixPrompt(FIX), buildReviewPrompt(REVIEW)]) {
      expect(p).toContain("An existing test outside the list is also in scope, only as far as the Spec itself asks for the behaviour the test no longer matches");
    }
    expect(buildExecutorPrompt({ ...BUILD, runtime: "runner" })).not.toContain("is also in scope");
  });
});

describe("a fix round that cannot fix the finding", () => {
  it("a reviewers' round may say so, on either runtime; a person's, a Replace and a refused-publish round are not offered it", () => {
    expect(buildFixPrompt(FIX)).toContain('add "cannot_fix"');
    expect(buildFixPrompt({ ...FIX, runtime: "runner" })).toContain('add "cannot_fix"');
    for (const other of [{ person: true }, { replace: true }, { publishRefused: true }]) expect(buildFixPrompt({ ...FIX, ...other })).not.toContain("cannot_fix");
  });
});

describe("the Spec writer and the Spec text", () => {
  it.each([
    ["panel", buildSpecPrompt({ title: "t", body: "b", comments: [], missingRoles: [] })],
    ["short", buildLightSpecPrompt({ category: "bug", title: "t", body: "b" })],
    ["re-spec", buildRespecPrompt({ version: 1, spec: "s" })],
  ])("%s writer is told to list forced files and tests that pin changed behaviour, and what each side enforces", (_who, p) => {
    expect(p).toContain("fixtures and test lists that must name a new thing, and generated files");
    expect(p).toContain("existing tests that pin behaviour or wording this Spec asks to change");
    expect(p).toContain("on a person's own runner the platform refuses");
    expect(p).toContain("in a cloud sandbox the reviewers refuse one unless the work itself forces the file");
  });

  it("the published Spec no longer says every pull request is checked mechanically", () => {
    expect(SPEC_743).toContain("in a cloud sandbox the reviewers do, unless the Spec's own work forces the file.");
    expect(SPEC_743).not.toContain("checks every pull request against this list");
  });
});
