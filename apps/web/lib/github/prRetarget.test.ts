import { describe, expect, it, vi } from "vitest";
import { createAppPrRetarget } from "./runnerPullRequest";

/** Restack: the one write the retarget makes is a base change, and only when the pull request is not already on the default branch. */
const repo = { id: "r1", owner: "acme", name: "widgets" };
function github(base: string, over: { status?: number; patch?: number } = {}) {
  const sent: Array<{ method: string; path: string; body?: unknown; query?: unknown }> = [];
  const open = vi.fn(async () => ({
    request: async (req: { method: string; path: string; body?: unknown; query?: unknown }) => {
      sent.push(req);
      if (req.method === "PATCH") return { status: over.patch ?? 200, body: {} };
      return { status: over.status ?? 200, body: [{ number: 7, base: { ref: base, repo: { default_branch: "main" } } }] };
    },
  }));
  return { sent, open: open as never, opened: open };
}

describe("createAppPrRetarget", () => {
  it("points a pull request that is on the parent's branch at the default branch, over the pull request client", async () => {
    const g = github("fx/parent");
    await createAppPrRetarget(g.open, 0)({ repo, prNumber: 7, branch: "fx/issue-42" });
    expect(g.opened).toHaveBeenCalledWith("runner_pr", { repoId: "r1", owner: "acme", name: "widgets" });
    expect(g.sent).toEqual([
      expect.objectContaining({ method: "GET", path: "/repos/acme/widgets/pulls", query: { state: "open", head: "acme:fx/issue-42", per_page: 30 } }),
      expect.objectContaining({ method: "PATCH", path: "/repos/acme/widgets/pulls/7", body: { base: "main" } }),
    ]);
  });
  it("writes nothing for a pull request already on the default branch", async () => {
    const g = github("main");
    await createAppPrRetarget(g.open, 0)({ repo, prNumber: 7, branch: "fx/issue-42" });
    expect(g.sent.map((r) => r.method)).toEqual(["GET"]);
  });
  it.each([["an unreadable list", { status: 500 }], ["a refused change", { patch: 422 }]])("throws on %s, so no round starts on a half-made state", async (_l, over) => {
    const g = github("fx/parent", over);
    await expect(createAppPrRetarget(g.open, 0)({ repo, prNumber: 7, branch: "fx/issue-42" })).rejects.toThrow(/^retarget_/);
  });
  it("throws for a pull request the list does not hold", async () => {
    await expect(createAppPrRetarget(github("fx/parent").open, 0)({ repo, prNumber: 8, branch: "fx/issue-42" })).rejects.toThrow("retarget_unreadable");
  });
  it("tries a passing fault again, and names one that stays apart from a refusal", async () => {
    let left = 2;
    const flaky = github("fx/parent");
    const open = (async (...args: unknown[]) => {
      const http = await (flaky.open as unknown as (...a: unknown[]) => Promise<{ request: (r: unknown) => Promise<unknown> }>)(...args);
      return { request: async (r: unknown) => (left-- > 0 ? { status: 502, body: {} } : http.request(r)) };
    }) as never;
    await createAppPrRetarget(open, 0)({ repo, prNumber: 7, branch: "fx/issue-42" });
    expect(flaky.sent.map((r) => r.method)).toEqual(["GET", "PATCH"]);
    await expect(createAppPrRetarget(github("fx/parent", { patch: 503 }).open, 0)({ repo, prNumber: 7, branch: "fx/issue-42" })).rejects.toThrow("retarget_unavailable");
    await expect(createAppPrRetarget(github("fx/parent", { patch: 422 }).open, 0)({ repo, prNumber: 7, branch: "fx/issue-42" })).rejects.toThrow("retarget_refused");
  });
});
