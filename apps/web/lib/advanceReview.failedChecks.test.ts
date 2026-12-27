import { beforeEach, describe, expect, it, vi } from "vitest";

/** Item 525: which repository the failed checks' messages are read from, and when none are. */
const h = vi.hoisted(() => ({ ctx: {} as Record<string, unknown>, paired: null as unknown, read: [] as unknown[] }));
vi.mock("@fx/pipeline", async (original) => ({
  ...(await original<typeof import("@fx/pipeline")>()),
  loadReviewContext: async () => ({ ok: true, ctx: h.ctx }),
  readPublicPullRequest: () => async () => h.paired,
  readFailedAnnotations: async (_http: unknown, at: unknown) => {
    h.read.push(at);
    return ["said"];
  },
}));

import { createReviewDeps } from "./advanceReview";

const HEAD = "a".repeat(40);
const PUBLIC = "b".repeat(40);
const opened: unknown[][] = [];
const deps = createReviewDeps((async (...args: unknown[]) => {
  opened.push(args);
  return { request: async () => ({ status: 200, body: null }), close: async () => undefined };
}) as never);
const ask = (prExecutionMode = "sandbox") => deps.failedChecks!({} as never, { accountId: "a", workItemId: "w", headSha: HEAD, prNumber: 7, prExecutionMode });

beforeEach(() => {
  h.ctx = { repoId: "r", owner: "acme", name: "private", executionMode: "sandbox" };
  h.paired = null;
  h.read.length = 0;
  opened.length = 0;
});

describe("the failed checks of a fix round", () => {
  it("reads the item's own repository at the exact head, with the check_annotations client", async () => {
    expect(await ask()).toEqual(["said"]);
    expect(opened).toEqual([["check_annotations", { repoId: "r", owner: "acme", name: "private" }]]);
    expect(h.read).toEqual([{ owner: "acme", name: "private", headSha: HEAD, prNumber: 7 }]);
  });

  it("asks nothing at all for a Local only repository, or a pull request a Local only run opened", async () => {
    h.ctx = { ...h.ctx, executionMode: "runner_local" };
    expect(await ask()).toEqual([]);
    h.ctx = { ...h.ctx, executionMode: "sandbox" };
    expect(await ask("runner_local")).toEqual([]);
    expect(opened).toEqual([]);
  });

  it("reads a paired item on its public pull request only, and nothing while there is none", async () => {
    h.paired = { paired: true, pr: { owner: "acme", name: "public", number: 9, stampedHead: PUBLIC } };
    await ask();
    expect(h.read).toEqual([{ owner: "acme", name: "public", headSha: PUBLIC, prNumber: 9 }]);
    for (const paired of [{ paired: true, pr: null }, { paired: true, pr: { owner: "acme", name: "public", number: 9, stampedHead: null } }]) {
      h.paired = paired;
      opened.length = 0;
      expect(await ask()).toEqual([]);
      expect(opened).toEqual([]);
    }
  });
});
