import { afterEach, beforeEach,describe, expect, it, vi } from "vitest";
import type { PublishResult } from "@fx/worker";

/** The durable loop over a repository's refused publishes, with the workflow's sleep recorded and the worker faked at its two calls. */
const sleeps: unknown[] = [];
vi.mock("workflow", () => ({ sleep: async (d: unknown) => { sleeps.push(d); } }));
let worker: { refusedPublishItems: ReturnType<typeof vi.fn>; autoRetryPublish: ReturnType<typeof vi.fn> } | null = null;
vi.mock("../lib/worker", () => ({ getWorker: async () => worker }));

import { MAX_ITEMS_PER_RUN,retryRefusedPublishesWorkflow } from "./retryRefusedPublishes";

const pushed: PublishResult = { kind: "published", state: "pr_opened", attemptNo: 2 };
const items = (n: number) => Array.from({ length: n }, (_, i) => `item-${i + 1}`);
function faked(ids: string[], answer: (id: string, call: number) => PublishResult) {
  const calls: string[] = [];
  let live = 0;
  let most = 0;
  worker = {
    refusedPublishItems: vi.fn(async () => ids),
    autoRetryPublish: vi.fn(async ({ workItemId }: { workItemId: string }) => {
      most = Math.max(most, ++live);
      calls.push(workItemId);
      await Promise.resolve();
      live--;
      return answer(workItemId, calls.filter((c) => c === workItemId).length);
    }),
  };
  return { calls, most: () => most };
}
const run = () => retryRefusedPublishesWorkflow({ accountId: "a", repoId: "r" });

describe("retryRefusedPublishesWorkflow", () => {
  beforeEach(() => {
    sleeps.length = 0;
    // The step takes a random few; here it keeps the worker's order unless a test says otherwise.
    vi.spyOn(Math, "random").mockReturnValue(0.999999);
  });
  afterEach(() => vi.restoreAllMocks());

  it("five items waiting on one advance are all pushed by one run, one at a time", async () => {
    const f = faked(items(5), () => pushed);
    expect(await run()).toEqual({ pushed: 5 });
    expect(f.calls).toEqual(items(5));
    expect(f.most()).toBe(1);
  });

  it("an item that is not cured does not count and does not stop the next", async () => {
    faked(items(3), (id) => (id === "item-1" ? { kind: "skipped", why: "not_retryable" } : { kind: "refused", code: "base_diverged", attemptNo: 2 }));
    expect(await run()).toEqual({ pushed: 2 });
  });

  it("a sent update of an open pull request counts as pushed", async () => {
    faked(items(2), () => ({ kind: "updated", attemptNo: 3 }));
    expect(await run()).toEqual({ pushed: 2 });
  });

  it("waits while another publish of the repository runs, then goes on with the same item", async () => {
    const f = faked(items(2), (id, call) => (id === "item-1" && call < 3 ? { kind: "skipped", why: "busy" } : pushed));
    expect(await run()).toEqual({ pushed: 2 });
    expect(f.calls).toEqual(["item-1", "item-1", "item-1", "item-2"]);
    expect(sleeps).toEqual(["2 minutes", "2 minutes"]);
  });

  it("asks only a few pieces of one run, cured or not, so its GitHub reads are bounded", async () => {
    const f = faked(items(MAX_ITEMS_PER_RUN + 30), () => ({ kind: "skipped", why: "not_retryable" }));
    expect(await run()).toEqual({ pushed: 0 });
    expect(f.calls).toHaveLength(MAX_ITEMS_PER_RUN);
    expect(MAX_ITEMS_PER_RUN).toBeLessThanOrEqual(10);
  });

  it("pieces that are never cured do not keep the rest from ever being asked", async () => {
    vi.restoreAllMocks();
    const asked = new Set<string>();
    for (let n = 0; n < 40; n++) {
      const f = faked(items(MAX_ITEMS_PER_RUN + 10), () => ({ kind: "skipped", why: "not_retryable" }));
      await run();
      f.calls.forEach((c) => asked.add(c));
    }
    expect(asked.size).toBe(MAX_ITEMS_PER_RUN + 10);
  });

  it("one item whose retry throws leaves the others tried, and no worker means nothing", async () => {
    faked(items(2), (id) => {
      if (id === "item-1") throw new Error("boom");
      return pushed;
    });
    expect(await run()).toEqual({ pushed: 1 });
    worker = null;
    expect(await run()).toEqual({ pushed: 0 });
  });
});
