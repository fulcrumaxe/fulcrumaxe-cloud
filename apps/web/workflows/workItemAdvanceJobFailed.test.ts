import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdvanceItem, AdvanceStartArgs, Worker } from "@fx/worker";

/**
 * A step that still fails after its retries reaches the workflow as a throw. The workflow records one `stopped` fact with its own code on the item it was working
 * on, then throws on. Outside the Workflow builder the steps are ordinary async functions, so a worker method that throws stands for such a step.
 */
vi.mock("workflow", () => ({ sleep: vi.fn(async () => undefined) }));
vi.mock("workflow/api", () => ({ resumeHook: vi.fn(), start: vi.fn() }));

import { setWorkerWiringForTests } from "../lib/worker";
import { setIssueReaderForTests } from "../lib/github/issueRead";
import { workItemAdvanceWorkflow } from "./workItemAdvance";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const ITEM = "22222222-2222-4222-8222-222222222222";
const ROOT = "66666666-6666-4666-8666-666666666666";
const ARGS: AdvanceStartArgs = { accountId: ACCOUNT, userId: "55555555-5555-4555-8555-555555555555", workItemId: ITEM, actionId: "44444444-4444-4444-8444-444444444444", haltEpoch: 0 };
const AT_TRIAGED: AdvanceItem = { stage: "triaged", provenance: "internal", repoId: "33333333-3333-4333-8333-333333333333", ghNumber: 7, branch: "fx/issue-7", ghOwner: "acme", ghName: "widgets", hasDiscussion: false, kind: null, hasSpec: false, specVersion: null, executorRunId: null, executionMode: "sandbox", recordedPr: null };
const BOOM = "outside text: connect ECONNREFUSED";
const boom = async (): Promise<never> => {
  throw new Error(BOOM);
};

function setup(item: AdvanceItem, over: Record<string, unknown> = {}) {
  const events: Array<{ workItemId: string; kind: string; code?: string | null }> = [];
  const worker = {
    advanceLoadItem: vi.fn(async () => item),
    advanceStartRun: vi.fn(async () => ({ ok: true as const, runId: "run-1" })),
    advanceCancel: vi.fn(async () => undefined),
    advanceStartGate: vi.fn(async () => ({ proceed: true as const })),
    advanceRunOutcome: vi.fn(async () => ({ status: "succeeded", done: true, envelope: { category: "feature" } })),
    advanceTriage: vi.fn(async () => ({ status: "triaged", stage: "discussing", workItemId: ROOT, category: "feature" })),
    advancePanel: vi.fn(async () => ({ status: "completed", complete: true, missingRoles: [], round2Ran: false })),
    advanceSpec: vi.fn(async () => ({ status: "published", stage: "spec_ready", version: 1 })),
    advanceRecordEvent: vi.fn(async (who: { workItemId: string }, event: { kind: string; code?: string | null }) => {
      events.push({ workItemId: who.workItemId, kind: event.kind, code: event.code });
    }),
    ...over,
  };
  setWorkerWiringForTests({ provider: () => ({}) as never, createWorker: async () => worker as unknown as Worker });
  setIssueReaderForTests(async () => ({ status: "found", title: "T", body: "B", login: "owner-1", state: "open", labels: [] }));
  return { worker, events };
}

let logs: Array<Record<string, unknown>>;
beforeEach(() => {
  logs = [];
  vi.spyOn(console, "info").mockImplementation((line: unknown) => void logs.push(JSON.parse(String(line))));
});
afterEach(() => {
  vi.restoreAllMocks();
  setWorkerWiringForTests();
  setIssueReaderForTests();
});

const failedOn = (workItemId: string) => [{ workItemId, kind: "stopped", code: "job_failed" }];
const SPEC_READY: AdvanceItem = { ...AT_TRIAGED, stage: "spec_ready", hasDiscussion: true, kind: "feature", hasSpec: true, specVersion: 1 };

describe("workItemAdvanceWorkflow: a step that fails after its retries", () => {
  it.each([
    ["the load", AT_TRIAGED, { advanceLoadItem: boom }, ITEM, ARGS],
    ["the classify start", AT_TRIAGED, { advanceStartRun: boom }, ITEM, ARGS],
    ["the triage", AT_TRIAGED, { advanceTriage: boom }, ITEM, ARGS],
    ["the panel, on the item the triage made", AT_TRIAGED, { advancePanel: boom }, ROOT, ARGS],
    ["the Spec, on the item the triage made", AT_TRIAGED, { advanceSpec: boom }, ROOT, ARGS],
    ["the panel again at Discussing", { ...AT_TRIAGED, stage: "discussing", hasDiscussion: true, kind: "feature" }, { advancePanel: boom }, ITEM, ARGS],
    ["the build at Spec ready", SPEC_READY, { advanceBuild: boom }, ITEM, ARGS],
    ["the build of a split part", { ...SPEC_READY, stage: "triaged", child: true }, { advanceBuild: boom }, ITEM, ARGS],
    ["following a resumed build", SPEC_READY, { advanceRunOutcome: boom }, ITEM, { ...ARGS, resumeRunId: "run-r" }],
  ])("%s: one stopped fact with its own code, and the error goes on", async (_name, item, over, on, args) => {
    const w = setup(item as AdvanceItem, over);
    await expect(workItemAdvanceWorkflow(args)).rejects.toThrow(BOOM);
    expect(w.events.filter((e) => e.code === "job_failed")).toEqual(failedOn(on));
    expect(logs.at(-1)).toMatchObject({ event: "advance.job_failed", work_item_id: on, error: "Error", recorded: true });
    expect(JSON.stringify(logs)).not.toContain("ECONNREFUSED");
  });

  it("a failed re-spec is recorded under its own code, so that no build is offered for it", async () => {
    const w = setup(SPEC_READY, { advanceLoadSpecText: boom });
    await expect(workItemAdvanceWorkflow({ ...ARGS, respec: true, specVersion: 1 })).rejects.toThrow(BOOM);
    expect(w.events.map((e) => e.code)).toEqual(["job_failed_respec"]);
  });

  it("when the fact cannot be written either, the first error still goes on and both are logged", async () => {
    setup(SPEC_READY, {
      advanceBuild: boom,
      advanceRecordEvent: async () => {
        throw new TypeError("the database is away");
      },
    });
    await expect(workItemAdvanceWorkflow(ARGS)).rejects.toThrow(BOOM);
    expect(logs.at(-1)).toMatchObject({ event: "advance.job_failed", work_item_id: ITEM, error: "Error", recorded: false, record_error: "TypeError" });
  });

  it("an ordinary run records no such fact", async () => {
    const w = setup(AT_TRIAGED);
    await workItemAdvanceWorkflow(ARGS);
    expect(w.worker.advanceSpec).toHaveBeenCalledTimes(1);
    expect(w.events.filter((e) => e.code === "job_failed")).toEqual([]);
  });
});
