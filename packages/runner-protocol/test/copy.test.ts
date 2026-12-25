import { describe, expect, it } from "vitest";
import { COPY, memoryLimitText, resourceLimitText } from "../src/copy.js";

/**
 * The words the product shows. Each string is asserted here by its exact text, so editing one is a deliberate change to
 * this file too (the Spec's Copy section, with correction C12 section 5 applied).
 */
describe("the runner copy (D#6 R2b)", () => {
  it("has exactly the Spec's strings, each as written", () => {
    expect(COPY).toEqual({
      localOnly:
        "The agent runs on your machine, signed in with your own Claude login or API key, and pushes with your own git credentials. Our cloud never receives your source files, diffs or Claude credentials. It sees pull-request titles and descriptions, commit messages, the paths of changed files, and run status. You can check this: the runner's source is published for anyone to read, and every message it can send is defined in its protocol package. Reviews run on your machine. A person on your team merges every PR, unless a repo admin turns on auto-merge for this repo.",
      localAutoMerge:
        "Reviews for this repo run on your machine, through your runner and your own Claude plan. With auto-merge on, a pull request that passes those reviews, your CI and your branch protection merges without a person.",
      cloudVerified:
        "The agent runs on your machine. Its pushes pass through our GitHub proxy in transit and are not stored, and each pull request is reviewed in our sandbox on the API key you connect. Reviewed pull requests can merge automatically.",
      keyRequired: "Cloud-verified review runs on an API key you connect. With a Claude subscription alone, this repo stays local-only.",
      modeTitle: "Where this repo's work runs",
      modeSandbox: "Sandbox",
      modeSandboxHelp: "The agent runs in our cloud sandbox.",
      modeLocalOnly: "Local-only",
      modeCloudVerified: "Cloud-verified",
      modeKeyRequiredWhy: "Cloud-verified is off until a model API key is connected.",
      modeTypeName: "Type the repository's full name to confirm.",
      modeApply: "Change mode",
      modeCancel: "Cancel",
      modeSaving: "Saving...",
      modeSaved: "Saved. The mode changed.",
      modeLeaveCancels: "Moving this repo to the sandbox cancels its queued runner runs. A run that is already running is not stopped.",
      modeLeaveQueued: "Queued runner runs that this change cancels and that need starting again: {n}.",
      modeLeaveSetsAside: "The allowances and check command you approved for this repo are set aside when it leaves your runner, so approve them again before any job carries them.",
      modeLeaveAutoMergeOff: "This change turns off \"Merge after reviews on your machine\" for this repo.",
      modeMainAutoMergeStays: "This change does not turn off this repo's Auto-merge setting. It stays on, so a pull request that passes review can be merged automatically unless another rule holds it for a person. You can turn it off with the Auto-merge switch on this page.",
      modeNeedsReapproval: "This repo's approved allowances and check command are set aside. Approve them again in this repo's runner sandbox settings before any job carries them.",
      modeAdminOnly: "Only owners and admins can change this.",
      modeSaveFailed: "That change couldn't be saved. Try again.",
      modeNameMismatch: "That isn't the repository's name. Type it exactly, including capital letters.",
      modeCopyChanged: "The wording changed, so it was reloaded. Read it and confirm again.",
      modeKeyGone: "No usable model API key is connected any more, so cloud-verified stayed off.",
      modePublicRepo: "A public repository can't run on a runner.",
      modeVisibilityUnknown: "The repository's visibility couldn't be read. Try again in a moment.",
      autoMergeTitle: "Merge after reviews on your machine",
      autoMergeIsOn: "Auto-merge is on for this repo.",
      autoMergeIsOff: "Auto-merge is off. A person merges every pull request.",
      autoMergeTurnOn: "Turn on auto-merge",
      autoMergeTurnOff: "Turn off auto-merge",
      autoMergeSavedOn: "Saved. Auto-merge is on.",
      autoMergeSavedOff: "Saved. Auto-merge is off.",
      autoMergeHumanOnly: "A person merges every pull request in this repository, so auto-merge can't be turned on.",
      autoMergeNotLocal: "Auto-merge is only for repositories that run on your machine (local-only).",
      reviewKeyMissing: "A review is waiting for your model key to be connected.",
      reviewQuietUnsettled: "Reviews are waiting for pushes to settle.",
      reviewMergeOnlyRecheck: "Re-checked after a merge from main (no code changes)",
      reviewRoundCap: "This pull request has been reviewed on three versions, so no further automatic review will run. A person reviews and merges it.",
      reviewComputeCap: "This month's allowance for cloud review compute is used up, so this pull request is not reviewed automatically. A person reviews and merges it. The allowance resets on the 1st, UTC.",
      usageLimits: "Work runs within your own Claude plan's usage limits. When you reach them, work pauses until they reset. fulcrumaxe cannot raise them.",
      runner: "Runs the Claude Code you have already signed in to.",
      waiting: "Waiting for a runner: none has been online for {repo} since {time}. Start `fx-runner run` on {machine}.",
      approval: "Waiting for {person} to approve (it runs on their Claude plan).",
      approvalMine: "This run needs your approval. It runs on your Claude plan.",
      approvalButton: "Approve run",
      approvalDone: "Approved. Waiting for your runner.",
      approvalRefused: "This run can no longer be approved.",
      approvalAuto: "Approved automatically. It runs on {person}'s Claude plan.",
      planConsentText:
        "Let work on this runner's repos run on my Claude plan without asking each time. This includes work anyone in this account starts on those repos. You can turn this off at any time.",
      dialRunnerRuns: "Runner runs on a member's plan",
      dialRunnerRunsAsk: "Ask each run",
      dialRunnerRunsAnnounce: "Approve and tell me",
      dialRunnerRunsAct: "Approve without asking",
      lost: "Runner lost contact at {time}. Retrying from the last pushed commit (attempt {n} of 2).",
      timedOut: "Timed out waiting for a runner.",
      executionModeChanged: "Cancelled because this repository was moved off your runner. Retry to run it under the new setting.",
      paused: "Paused: Claude usage limit reached.",
      takenOver: "Taken over on the runner machine at {time}",
      jobRefused: "Your runner refused this job ({detail}). Update the runner, then retry.",
      sandboxUnavailable: "Sandbox not working on this machine ({reason}). Run `fx-runner doctor` there to see the fix.",
      agentFailed: "The agent stopped without finishing. Retry, or open the run for details.",
      turnLimit: "This job was stopped at the turn limit before it finished. It is not started again by itself. Retry, or split the work into smaller pieces.",
      resourceLimit: "This job hit its memory limit on your runner, so the agent was stopped before it finished. Retry, or give jobs more memory on that machine (`fx-runner config set budget.light.memory` or `budget.heavy.memory`).",
      resourceLimitNamed: "This job hit its {limit} memory limit on your runner, so the agent was stopped before it finished. Retry, or give jobs more memory on that machine (`fx-runner config set budget.light.memory` or `budget.heavy.memory`).",
      runnerSetupFailed: "Your runner could not start the agent ({detail}). Check the runner's setup, then retry.",
      pushRejected: "Your runner could not push to the pull request's branch, because the branch changed while the agent was working. Retry to run on the new head.",
      pushTooLarge:
        "This push is {size} MB; the limit through our proxy is 4 MB. A person can push this commit, or you can switch this repo to local-only (auto-merge turns off).",
      cloneLimited: "This repository has used today's download allowance through our proxy. The runner keeps a copy, so this is rare. It resets at 00:00 UTC.",
      headNotFromBase: "The agent's work did not start from this run's starting point, so the runner did not publish it. Build again.",
      sandboxStubCommitted: "The agent committed empty placeholder files the sandbox makes, so the runner did not publish it. Build again.",
      workspaceGitRefused: "The runner could not safely read the agent's git folder, so nothing was published. Update fx-runner, then Build again.",
      pullRequestBody:
        "Opened by fulcrumaxe for run {run} on work item {item}. The agent ran on your own machine; this description is fixed text and holds nothing the agent wrote.",
      pullRequestBodySandbox:
        "Opened by fulcrumaxe for run {run} on work item {item}. The agent ran in our cloud sandbox; this description is fixed text and holds nothing the agent wrote.",
      pullRequestBodyUnplaced: "Opened by fulcrumaxe for run {run} on work item {item}. This description is fixed text and holds nothing the agent wrote.",
      pullRequestTitleFallback: "Changes from your runner",
      scopeUnknown:
        "This work's file scope could not be read, so the changes were not checked and no pull request was opened. The branch is kept so you can open the PR yourself.",
      specHasNoFileList:
        "This Spec has no file list, so the platform cannot check the agent's changes and will not open a pull request. Re-spec to have the project manager add the list (the Spec's text stays the same), then Build again.",
      respecListUnreadable: "The project manager's file list for this Spec could not be read, so nothing was changed. Re-spec to try again.",
      noSpecVersion:
        "This work was built before the platform recorded which Spec it was built against, so it cannot be continued on your runner. Re-spec if the Spec needs a change, then Build again.",
      scopeUnknownRenamed:
        "GitHub reported a renamed file. A rename's old path can't be read without reading file contents, which this repository's runner setting forbids. The branch is kept so you can open the PR yourself.",
      prRejected: "GitHub refused to open the pull request (HTTP {status}). The branch is kept so you can open the PR yourself.",
      prRejectedForeign:
        "GitHub already has an open pull request for this branch that fulcrumaxe did not open, so it was left alone. The branch is kept so you can open the PR yourself.",
      pricingLine: "The runner is free to use. The $49 plan pays for the cloud side: dispatch, verification, the dashboard and review compute.",
    });
  });

  it("local-only no longer says reviews are advisory or that a person always merges", () => {
    expect(COPY.localOnly).not.toContain("advisory");
    expect(COPY.localOnly).toContain("Reviews run on your machine. A person on your team merges every PR, unless a repo admin turns on auto-merge for this repo.");
    // The old last sentence is gone, whole.
    expect(COPY.localOnly).not.toContain("Reviews run on your machine and are advisory; a person on your team merges every PR.");
  });

  it("the auto-merge string, shown where an admin turns it on, says where the reviews run and what merges without a person", () => {
    expect(COPY.localAutoMerge).toContain("run on your machine");
    expect(COPY.localAutoMerge).toContain("your own Claude plan");
    expect(COPY.localAutoMerge).toContain("your CI and your branch protection");
    expect(COPY.localAutoMerge).toContain("merges without a person");
  });

  it("no string claims the subscription is used with fulcrumaxe, and placeholders are only the known ones", () => {
    const placeholders = new Set<string>();
    for (const [key, text] of Object.entries(COPY)) {
      expect(text.toLowerCase(), key).not.toContain("use your claude subscription with fulcrumaxe");
      expect(text.trim(), key).toBe(text);
      expect(text.length, key).toBeGreaterThan(0);
      for (const match of text.matchAll(/\{([a-z]+)\}/g)) placeholders.add(match[1]!);
    }
    expect([...placeholders].sort()).toEqual(["detail", "item", "limit", "machine", "n", "person", "reason", "repo", "run", "size", "status", "time"]);
  });
});

describe("the memory-limit sentence names the cap (D#6 CARD-OOM-CAUSE-WORDS)", () => {
  const GIB = 1024 ** 3;
  it("renders the cap in the units the runner's settings use, with a fixed format", () => {
    expect(memoryLimitText(6 * GIB)).toBe("6 GB");
    expect(memoryLimitText(2 * GIB)).toBe("2 GB");
    expect(memoryLimitText(1.5 * GIB)).toBe("1.5 GB");
    expect(memoryLimitText(GIB)).toBe("1 GB");
    expect(memoryLimitText(1024 ** 4)).toBe("1024 GB");
    expect(memoryLimitText(512 * 1024 ** 2)).toBe("512 MB");
    expect(memoryLimitText(GIB - 1)).toBe("1024 MB");
    expect(memoryLimitText(1)).toBe("1 MB");
  });

  it("says nothing for a value that is not a positive whole number within the bound", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 40 + 1, 2 ** 53, "6442450944", null, undefined, {}]) expect(memoryLimitText(bad), String(bad)).toBeNull();
    expect(memoryLimitText(2 ** 40)).toBe("1024 GB");
  });

  it("is the pinned sentence with the cap, and today's sentence when the cap is missing or invalid", () => {
    expect(resourceLimitText(6 * GIB)).toBe(
      "This job hit its 6 GB memory limit on your runner, so the agent was stopped before it finished. Retry, or give jobs more memory on that machine (`fx-runner config set budget.light.memory` or `budget.heavy.memory`).",
    );
    for (const missing of [undefined, null, 0, -5, 3.2, "6", 2 ** 41]) expect(resourceLimitText(missing), String(missing)).toBe(COPY.resourceLimit);
    expect(resourceLimitText()).toBe(COPY.resourceLimit);
  });
});
