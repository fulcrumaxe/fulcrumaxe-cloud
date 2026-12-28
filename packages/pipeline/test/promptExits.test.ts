// Every place that hands text to an agent or a model, and the fence each piece of outside text goes through. Read from the syntax tree (helpers/promptExitScan.ts),
// so a new file, one call more or one call less is red until someone writes down here what goes in.
//
// This list is only as true as what people write in it. If it ever turns out to be ignored, the next step is to make it a type: the exits above accept only a branded
// `AgentPrompt`, made by one function that takes each source of outside text and requires its fence.
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { factsOf, productSources, read, type FileFacts } from "./helpers/promptExitScan.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const FACTS = new Map<string, FileFacts>(productSources(ROOT).map((f) => [f, factsOf(f, read(ROOT, f))]));

/** Each fence, and the test that hands it text trying to close it. */
const FENCES = {
  sanitize: "packages/trust/test/sanitize.test.ts",
  sanitizeMemoryText: "packages/core/test/memory.pg.test.ts",
  escapeFenceLookalikes: "packages/pipeline/test/prompt/memoryRecall.pg.test.ts",
  escapeUntrustedClose: "packages/fx-runner/test/prompt.test.ts",
  sanitizePersonMemory: "packages/fx-runner/test/prompt.test.ts",
  cleanNote: "packages/fx-runner/test/engineHost/ticks.test.ts",
  fenced: "packages/visual-qa/test/tools.test.ts",
  wallpaperPromptUserMessage: "packages/api/test/wallpapers.pg.test.ts",
} as const;
type Fence = keyof typeof FENCES;

interface Exit {
  /** Calls that hand a prompt on, by name, exactly as many as the file has. */
  calls: Record<string, number>;
  /** Outside text that goes in here: what it is, its fence, and the file where that fence is called. */
  outside?: ReadonlyArray<readonly [string, Fence, string]>;
  /** Why no outside text goes in unfenced here, when `outside` does not say it all. */
  note?: string;
}

const P = "packages/pipeline/src";
const ASSEMBLE = `${P}/prompt/assemblePrompt.ts`;
const CONTINUATION = `${P}/build/continuation.ts`;
const RUNNER_PROMPT = "packages/fx-runner/src/job/prompt.ts";
const HANDS_ON = "Carries a prompt that was built by one of the builders in this list, or is stored with the run: nothing is added here.";
const FIXED = "Our own fixed words and checked identifiers only.";

const PROMPT_EXITS: Record<string, Exit> = {
  "apps/web/lib/advanceLightSteps.ts": { calls: { advanceStartRun: 1, buildLightSpecPrompt: 1 }, outside: [["issue title and body", "sanitize", `${P}/advance/lightSpec.ts`]] },
  "apps/web/lib/advanceRespecSteps.ts": { calls: { advanceStartRun: 1, buildRespecPrompt: 1 }, outside: [["the current Spec", "sanitize", `${P}/advance/respec.ts`]] },
  "apps/web/lib/advanceReviewSteps.ts": { calls: { assembleReviewPrompt: 1, advanceStartRun: 1, assembleFixPrompt: 1, advanceStartFix: 1 }, outside: [["Spec, findings, notes, memory, check output", "sanitize", ASSEMBLE]] },
  "apps/web/lib/advanceSteps.ts": { calls: { advanceStartRun: 1, buildClassifyRunPrompt: 1 }, outside: [["issue title and body", "sanitize", `${P}/plan/classifier.ts`]] },
  "apps/web/lib/mergeQueueConflict.ts": { calls: { assembleConflictPrompt: 1, advanceStartFix: 1 }, outside: [["Spec, notes, memory", "sanitize", ASSEMBLE]], note: "Branch names and file paths are checked against a fixed character set." },
  "apps/web/lib/mergeQueueRenumber.ts": { calls: { assembleRenumberPrompt: 1, advanceStartFix: 1 }, outside: [["Spec, notes, memory", "sanitize", ASSEMBLE]], note: "Branch names and file paths are checked against a fixed character set." },
  "apps/web/lib/worker.ts": {
    calls: { "wires:buildPreviewPrompt": 1, "wires:buildVerifierPrompt": 1, "wires:buildVerifyPrompt": 1, "wires:buildAnalystPrompt": 1 },
    outside: [["proposal title, summary and sources", "sanitize", `${P}/discovery/verifierPrompt.ts`], ["titles of open proposals", "sanitize", `${P}/discovery/analystPrompt.ts`], ["journeys to check", "sanitize", `${P}/verify/prompt.ts`]],
    note: "The preview prompt holds a checked repository name only.",
  },
  "packages/api/src/appBridge/model.ts": { calls: { artifactTurn: 1 }, note: "An installed app's own system text and prompt, sent as the app wrote them, on the account's own key: by design." },
  "packages/api/src/assistant/turn.ts": { calls: { streamTurn: 1 }, outside: [["what the tools read", "sanitize", "packages/core/src/assistant/tools.ts"]], note: "The rest is the person's own messages." },
  "packages/api/src/routes/labs-visual-qa.ts": { calls: { visionTurn: 1 }, note: FIXED },
  "packages/api/src/routes/wallpapers.ts": { calls: { normalizeWallpaperPrompt: 1, wallpaperPromptTurn: 1, wallpaperTurn: 1 }, outside: [["names of the account's wallpapers", "wallpaperPromptUserMessage", "packages/model-call/src/wallpaperPromptTurn.ts"]], note: "The rest is the person's own words." },
  // The saved page goes between <current_file> tags as it is. It is the account's own page, but text in it could close the tag.
  "packages/artifact-builder/src/edit.ts": { calls: { artifactTurn: 1, editPrompt: 1 }, note: "No fence: the account's own saved page and the person's request." },
  "packages/artifact-builder/src/generate.ts": { calls: { artifactTurn: 1 }, note: "The person's own request." },
  "packages/fx-runner/src/daemon/checkpointTurn.ts": { calls: { resume: 1 }, note: FIXED },
  "packages/fx-runner/src/daemon/jobHandler.ts": { calls: { startDetached: 6, resume: 6 }, note: HANDS_ON },
  "packages/fx-runner/src/engineHost/ticks.ts": { calls: { renderPrompt: 13, enqueue: 9, unshift: 1 }, outside: [["the owner's note from the cloud", "cleanNote", "packages/fx-runner/src/engineHost/prompts.ts"]] },
  "packages/fx-runner/src/engineSession/lifecycle.ts": { calls: { resume: 2 }, note: HANDS_ON },
  "packages/fx-runner/src/engines/claude/engine.ts": { calls: { run: 1 }, note: HANDS_ON },
  "packages/fx-runner/src/job/runJob.ts": {
    calls: { buildPrompt: 1, taskPrompt: 1, resume: 2, startDetached: 1, repairPromptFor: 1 },
    outside: [["the task", "escapeUntrustedClose", RUNNER_PROMPT], ["the person's memory", "sanitizePersonMemory", RUNNER_PROMPT]],
    note: "The repair turn's prompt is fixed words chosen by failure code.",
  },
  "packages/fx-runner/src/sandbox/hostSandbox.ts": { calls: { launch: 1 }, note: HANDS_ON },
  "packages/fx-runner/src/vm/sandboxd/guestRuntime.ts": { calls: { run: 1 }, note: HANDS_ON },
  "packages/fx-runner/src/vm/sandboxd/microvmSandbox.ts": { calls: { launch: 1 }, note: HANDS_ON },
  "packages/interview/src/gapCheck.ts": { calls: { buildGapPrompt: 1, complete: 1 }, outside: [["interview answers", "sanitize", "packages/interview/src/gapCheck.ts"]] },
  "packages/interview/src/turn.ts": { calls: { buildPrompt: 2, complete: 1 }, outside: [["interview answers", "sanitize", "packages/interview/src/followUp.ts"]] },
  [`${P}/advance/build.ts`]: { calls: { assembleExecutorPrompt: 2, buildRunnerExecutorPrompt: 1, assemblePrompt: 2, startRun: 1 }, outside: [["Spec, repository map, memory, notes", "sanitize", ASSEMBLE]] },
  [`${P}/advance/followedRunner.ts`]: { calls: { startRun: 2 }, note: HANDS_ON },
  [CONTINUATION]: { calls: { assembleSeatPrompt: 2, assembleNotedPrompt: 2, assemblePrompt: 1, startAgentRun: 1, seatPrompt: 1 }, outside: [["the earlier run's note", "sanitize", CONTINUATION]] },
  [`${P}/build/resumeAgentRun.ts`]: { calls: { resume: 1 }, note: HANDS_ON },
  [`${P}/build/stageMachine.ts`]: { calls: { startAgentRun: 2 }, note: HANDS_ON },
  [`${P}/mergeQueue/conflict.ts`]: { calls: { startRun: 1 }, note: HANDS_ON },
  [`${P}/plan/classifier.ts`]: { calls: { complete: 1, buildTriagePrompt: 1 }, outside: [["issue title and body", "sanitize", `${P}/plan/classifier.ts`]] },
  [`${P}/plan/panel.ts`]: { calls: { buildSeatPrompt: 1, runSeat: 1 }, outside: [["issue text and other seats' answers", "sanitize", `${P}/plan/panel.ts`]] },
  [`${P}/plan/runnerContract.ts`]: { calls: { runSeat: 1 }, note: HANDS_ON },
  [`${P}/plan/sandboxPanelRunner.ts`]: { calls: { startAgentRun: 1 }, note: HANDS_ON },
  [`${P}/plan/spec.ts`]: { calls: { writeSpec: 1, buildSpecPrompt: 1 }, outside: [["issue text and panel answers", "sanitize", `${P}/plan/spec.ts`]] },
  [ASSEMBLE]: { calls: { inPrompt: 2, assemblePrompt: 1 }, outside: [["every section a caller hands in", "sanitize", ASSEMBLE]] },
  [`${P}/review/reviewPrompts.ts`]: { calls: { assembleReviewPrompt: 1, assemblePrompt: 5, assembleFixPrompt: 1 }, outside: [["Spec, findings, file lists, notes", "sanitize", ASSEMBLE]] },
  "packages/runner/src/fakeSandbox.ts": { calls: { start: 1, resume: 1 }, note: "A fake for tests; no model." },
  "packages/runner/src/targets/sandboxTarget.ts": { calls: { startDetached: 1, resume: 1 }, note: HANDS_ON },
  "packages/runner/src/workflows/agentRun.ts": { calls: { startAgentRun: 1 }, note: HANDS_ON },
  "packages/runtime/src/fake/index.ts": { calls: { replay: 1 }, note: "A fake for tests; no model." },
  "packages/runtime/src/local/index.ts": { calls: { query: 1, runQuery: 1 }, note: HANDS_ON },
  "packages/runtime/src/local/smoke.ts": { calls: { start: 1 }, note: FIXED },
  "packages/sitekit-pipeline/src/extract/pass.ts": { calls: { startAgent: 1 }, note: HANDS_ON },
  "packages/sitekit-pipeline/src/extract/workflow.ts": { calls: { buildExtractPrompt: 1, runSandboxedPass: 1 }, outside: [["site kit sources", "sanitize", "packages/sitekit-pipeline/src/extract/prompt.ts"]] },
  "packages/sitekit-pipeline/src/verify/run.ts": { calls: { buildVerifyPrompt: 1, runSandboxedPass: 1 }, outside: [["extracted claims", "sanitize", "packages/sitekit-pipeline/src/verify/prompt.ts"]] },
  "packages/visual-qa/src/loop.ts": { calls: { vision: 1 }, outside: [["the page's title", "fenced", "packages/visual-qa/src/loop.ts"]], note: "A screenshot cannot be fenced." },
  "packages/worker/src/advance.ts": { calls: { "starter.start": 3, startRun: 1, startFix: 1, advanceStartRun: 1, assembleFixNotePrompt: 1, prompt: 1 }, outside: [["the earlier run's note", "sanitize", CONTINUATION]], note: HANDS_ON },
  "packages/worker/src/advanceContinue.ts": { calls: { prompt: 1 }, note: HANDS_ON },
  "packages/worker/src/checkFix.ts": { calls: { prompt: 1, checkFixPrompt: 1, basePrompt: 1, "starter.start": 1, resume: 1 }, outside: [["check command and its output", "escapeFenceLookalikes", "packages/worker/src/checkFix.ts"]], note: "Failed file paths are checked against a fixed character set." },
  "packages/worker/src/checkOnly.ts": { calls: { "starter.start": 1 }, outside: [["check command and earlier summary", "escapeFenceLookalikes", "packages/worker/src/checkOnly.ts"]] },
  "packages/worker/src/compositionRoot.ts": { calls: { resume: 1, createProposalVerifySweep: 1, createDocsCodeAnalysisSweep: 1 }, note: HANDS_ON },
  "packages/worker/src/continuation.ts": { calls: { intactPrompt: 2, basePrompt: 1, assembleSeatPrompt: 1, assembleReviewNotePrompt: 1, notedSeatPrompt: 1 }, outside: [["the earlier run's note", "sanitize", CONTINUATION]], note: HANDS_ON },
  "packages/worker/src/docsCodeAnalysis.ts": { calls: { prompt: 1, "starter.start": 1 }, outside: [["titles of open proposals", "sanitize", `${P}/discovery/analystPrompt.ts`]] },
  "packages/worker/src/preview.ts": { calls: { promptFor: 1, "starter.start": 1 }, note: FIXED },
  "packages/worker/src/proposalVerify.ts": { calls: { prompt: 1, "starter.start": 1 }, outside: [["proposal title, summary and sources", "sanitize", `${P}/discovery/verifierPrompt.ts`]] },
  "packages/worker/src/resumeDecision.ts": { calls: { fixPromptFor: 1, startFix: 1, prompt: 1, startRun: 1 }, outside: [["the Spec, put back into a stored prompt", "sanitize", "packages/worker/src/resumeDecision.ts"]], note: HANDS_ON },
  "packages/worker/src/retry.ts": { calls: { startRun: 2, prompt: 1, advanceRunInput: 1, basePrompt: 1, notedSeatPrompt: 1 }, note: HANDS_ON },
  "packages/worker/src/runnerFollowUp.ts": { calls: { resume: 1 }, note: HANDS_ON },
  "packages/worker/src/starter.ts": { calls: { startAgentRun: 2 }, note: HANDS_ON },
  "packages/worker/src/surveyStart.ts": { calls: { buildSurveyPrompt: 1, startAgentRun: 1 }, note: FIXED },
  "packages/worker/src/verifyRun.ts": { calls: { prompt: 1, "starter.start": 1 }, outside: [["journeys to check", "sanitize", `${P}/verify/prompt.ts`]] },
};

/** Files that name the stored prompt's event. A stored prompt is sent again as it was, so only these read it back. */
const STORED_PROMPT: Record<string, string> = {
  "packages/core/src/events/read.ts": "keeps it out of what is read back",
  "packages/runner/src/runStatusWriter.ts": "writes it",
  "packages/runner/src/targets/jobIssuer.ts": "reads the run's meta only",
  "packages/worker/src/runnerClaims.ts": "reads the run's meta only",
  "packages/worker/src/advance.ts": "reads the run's meta only",
  "packages/worker/src/continuation.ts": "continue",
  "packages/worker/src/retry.ts": "retry",
  "packages/worker/src/resumeDecision.ts": "resume",
};

/** Outside packages/model-call: who else may name a model address or import a model SDK. */
const MODEL_REACHERS: Record<string, string> = {
  "packages/fx-runner/src/engineSession/modelRelay.ts": "the engine session's relay, which passes on an allowed request unchanged",
  "packages/runtime/src/local/index.ts": "the local agent runtime",
};

const WHAT_TO_WRITE = "Write it in PROMPT_EXITS (packages/pipeline/test/promptExits.test.ts): the calls by name and count, each piece of outside text (issue, comment, check output, file content, memory) with its fence and the file that calls the fence, or a note saying why none goes in.";

describe("prompt exits", () => {
  it("are exactly the files on the list, with exactly the calls it gives", () => {
    const found = new Map([...FACTS].filter(([, f]) => Object.keys(f.calls).length > 0));
    for (const [file, facts] of found) {
      expect(PROMPT_EXITS[file], `${file} hands a prompt on (${JSON.stringify(facts.calls)}) and is not on the list. ${WHAT_TO_WRITE}`).toBeDefined();
      expect(facts.calls, `${file}: the calls that hand a prompt on have changed. Check what the new or removed call puts in, then update its entry. ${WHAT_TO_WRITE}`).toEqual(PROMPT_EXITS[file]!.calls);
    }
    for (const file of Object.keys(PROMPT_EXITS)) expect(found.has(file), `${file} is on the list but hands no prompt on: remove its entry.`).toBe(true);
  });

  it("say for every file which fence each outside text goes through, or why none does", () => {
    for (const [file, exit] of Object.entries(PROMPT_EXITS)) {
      expect(exit.outside !== undefined || exit.note !== undefined, `${file}: give outside text with its fence, or a note`).toBe(true);
      for (const [what, fence, where] of exit.outside ?? []) {
        const facts = FACTS.get(where);
        expect(facts?.known.has(fence) && facts.called.has(fence), `${file}: ${what} is listed as fenced by ${fence} in ${where}, which does not import or declare it and call it`).toBe(true);
      }
    }
  });

  it("use only fences that have a test with text trying to close them", () => {
    for (const [fence, test] of Object.entries(FENCES)) expect(read(ROOT, test), `${test} no longer names ${fence}`).toContain(fence === "wallpaperPromptUserMessage" ? "</existing_wallpapers>" : fence);
  });

  it("read a stored prompt again only in the known files", () => {
    const found = [...FACTS].filter(([, f]) => f.readsStoredPrompt).map(([file]) => file);
    expect(found, "A file reads or names the stored prompt (run.input). Sending it again skips today's fences: say in STORED_PROMPT why this one does.").toEqual(Object.keys(STORED_PROMPT).sort());
  });

  it("reach a model host only through packages/model-call and the known files", () => {
    const found = [...FACTS].filter(([file, f]) => f.reachesModel && !file.startsWith("packages/model-call/")).map(([file]) => file);
    expect(found, "A model address or a model SDK outside packages/model-call: send the call through model-call, or say in MODEL_REACHERS why not.").toEqual(Object.keys(MODEL_REACHERS).sort());
  });

  it("the scan sees each shape of call it is meant to see", () => {
    const seen = factsOf(
      "x.ts",
      `import { sanitize } from "@fx/trust";
       startRun({}); (deps.starter ?? starter).start(a); port.resume(h); stream.resume(); buildXPrompt(a); deps.prompt({}); send({ prompt: p }); z.object({ prompt: s });
       const w = { verifier: buildVerifierPrompt }; sql("kind = 'run.input'"); fetch(\`\${host}/v1/messages\`); sanitize(t);`,
    );
    expect(seen.calls).toEqual({ startRun: 1, "starter.start": 1, resume: 1, buildXPrompt: 1, prompt: 1, send: 1, "wires:buildVerifierPrompt": 1 });
    expect([seen.readsStoredPrompt, seen.reachesModel, seen.known.has("sanitize") && seen.called.has("sanitize")]).toEqual([true, true, true]);
  });
});
