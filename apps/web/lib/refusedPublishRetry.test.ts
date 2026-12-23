import { describe, expect, it, vi } from "vitest";

vi.mock("./worker", () => ({ getWorker: async () => null }));

import { createStartRefusedPublishRetry, startBackstopRefusedPublishRetries } from "./refusedPublishRetry";
import { wakeSiblingConflicts } from "./siblingConflictWake";
import { retryRefusedPublishesWorkflow } from "../workflows/retryRefusedPublishes";

const target = { accountId: "a", repoId: "r" };
const push = (ref: string) => ({ ...target, eventName: "push" as const, payload: { ref, repository: { default_branch: "main" } } }) as unknown as Parameters<typeof wakeSiblingConflicts>[1];
const worker = (items: string[]) => ({ wakeConflictingSiblings: vi.fn(async () => 0), wakeRestacks: vi.fn(async () => 1), refusedPublishItems: vi.fn(async () => items) });

describe("what starts the retry of refused publishes", () => {
  it("a push of the default branch starts one workflow for a repository that holds a refused publish", async () => {
    const start = vi.fn(async () => undefined);
    expect(await wakeSiblingConflicts({} as never, push("refs/heads/main"), { worker: worker(["i1", "i2"]), startRefusedPublishRetry: start })).toBe(1);
    expect(start.mock.calls).toEqual([[target]]);
  });
  it("starts nothing for a repository with none, or for a push of another branch", async () => {
    const start = vi.fn(async () => undefined);
    await wakeSiblingConflicts({} as never, push("refs/heads/main"), { worker: worker([]), startRefusedPublishRetry: start });
    await wakeSiblingConflicts({} as never, push("refs/heads/fx/issue-1"), { worker: worker(["i1"]), startRefusedPublishRetry: start });
    expect(start).not.toHaveBeenCalled();
  });
  it("the workflow is started with plain ids", async () => {
    const start = vi.fn(async () => ({}));
    await createStartRefusedPublishRetry({ start })(target);
    expect(start).toHaveBeenCalledWith(retryRefusedPublishesWorkflow, [target]);
  });
  it("the sweep's backstop starts one for each repository found, and nothing without a worker", async () => {
    const startRetry = vi.fn(async () => undefined);
    const found = [target, { accountId: "b", repoId: "s" }];
    const order: string[] = [];
    const sweepHeldArms = async () => {
      order.push("disarmed");
      throw new Error("ops pool down");
    };
    const worker = { sweepHeldArms, settleStalePublishes: async () => void order.push("settled"), refusedPublishRepos: async () => (order.push("listed"), found) };
    expect(await startBackstopRefusedPublishRetries({ worker, startRetry })).toBe(2);
    // Held arms are looked at in the same slot, and their failure stops nothing. A run that never started is settled before the retries, which it would otherwise hold up.
    expect(order).toEqual(["settled", "listed", "disarmed"]);
    expect(startRetry.mock.calls).toEqual(found.map((t) => [t]));
    expect(await startBackstopRefusedPublishRetries({ worker: null, startRetry })).toBe(0);
  });
});
