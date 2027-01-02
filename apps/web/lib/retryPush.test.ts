import { describe, expect, it, vi } from "vitest";

vi.mock("workflow/api", () => ({ start: vi.fn() }));
const worker = { retryPublish: vi.fn(), openPublicPullRequest: vi.fn() };
vi.mock("./worker", () => ({ getWorker: vi.fn(async () => worker) }));

import { createStartRetryPush, openPublicPullRequestViaWorker } from "./retryPush";
import { retryPushStep, retryPushWorkflow } from "../workflows/retryPush";
import { getWorker } from "./worker";

const SHOWN = "a".repeat(40);

describe("createStartRetryPush (D#598 P1f-6b)", () => {
  it("starts the workflow with plain ids and the commit the card showed (the user id stays out of it) and resolves once the start is accepted", async () => {
    const start = vi.fn(async () => ({ runId: "wf-1" }));
    const pressedAt = "2027-01-01T10:00:00.000001+00:00";
    await expect(createStartRetryPush({ start })({ accountId: "a", userId: "u", workItemId: "w", commit: SHOWN, pressedAt })).resolves.toBeUndefined();
    expect(start).toHaveBeenCalledWith(retryPushWorkflow, [{ accountId: "a", workItemId: "w", commit: SHOWN, pressedAt }]);
  });

  it("a Workflow outage rejects, so the route answers 503 and no attempt was made", async () => {
    const start = vi.fn(async () => {
      throw new Error("workflow service down");
    });
    await expect(createStartRetryPush({ start })({ accountId: "a", userId: "u", workItemId: "w", commit: null, pressedAt: "2027-01-01T10:00:00.000001+00:00" })).rejects.toThrow("workflow service down");
  });
});

describe("the workflow's one step", () => {
  it("calls the worker's retryPublish once and returns only a fixed kind and code", async () => {
    worker.retryPublish.mockResolvedValueOnce({ kind: "refused", code: "pairing_off", attemptNo: null });
    expect(await retryPushStep("a", "w", SHOWN)).toEqual({ kind: "refused", code: "pairing_off" });
    expect(worker.retryPublish).toHaveBeenCalledWith({ accountId: "a", workItemId: "w", commit: SHOWN });
    worker.retryPublish.mockResolvedValueOnce({ kind: "published", state: "pr_opened", attemptNo: 2 });
    expect(await retryPushStep("a", "w", SHOWN)).toEqual({ kind: "published", code: null });
  });

  it("a run queued before the commit was carried passes none, which the worker sends nothing for", async () => {
    worker.retryPublish.mockClear();
    worker.retryPublish.mockResolvedValueOnce({ kind: "refused", code: "publish_no_record", attemptNo: null });
    await retryPushWorkflow({ accountId: "a", workItemId: "w" });
    expect(worker.retryPublish).toHaveBeenCalledWith({ accountId: "a", workItemId: "w", commit: null });
  });

  it("with no worker configured it does nothing", async () => {
    vi.mocked(getWorker).mockResolvedValueOnce(null);
    expect(await retryPushStep("a", "w", SHOWN)).toEqual({ kind: "not_configured", code: null });
  });
});

describe("openPublicPullRequestViaWorker", () => {
  it("passes the worker's answer through as the route's closed shapes", async () => {
    worker.openPublicPullRequest.mockResolvedValueOnce({ kind: "opened", prNumber: 9, attemptNo: 1 });
    expect(await openPublicPullRequestViaWorker({ accountId: "a", workItemId: "w" })).toEqual({ kind: "opened", prNumber: 9 });
    worker.openPublicPullRequest.mockResolvedValueOnce({ kind: "refused", code: "pr_failed", attemptNo: 1 });
    expect(await openPublicPullRequestViaWorker({ accountId: "a", workItemId: "w" })).toEqual({ kind: "refused", code: "pr_failed" });
    worker.openPublicPullRequest.mockResolvedValueOnce({ kind: "skipped", why: "not_retryable" });
    expect(await openPublicPullRequestViaWorker({ accountId: "a", workItemId: "w" })).toEqual({ kind: "skipped" });
    vi.mocked(getWorker).mockResolvedValueOnce(null);
    expect(await openPublicPullRequestViaWorker({ accountId: "a", workItemId: "w" })).toEqual({ kind: "not_configured" });
  });
});
