import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";

vi.mock("./worker", () => ({ getWorker: async () => null }));

import { dequeueQueuedItem } from "./mergeQueue";

/** "Remove from queue" for a paired item: the queued pull request is the public one, so the call must go there. The rows are answered as the tables hold them. */
function pool(publicPr: number | null): Pool {
  const answer = (sql: string) => {
    if (/FROM work_items/.test(sql)) return [{ repo_id: "r1" }];
    if (/FROM repos/.test(sql)) return [{ gh_owner: "acme", gh_name: "widgets", execution_mode: "sandbox" }];
    if (/FROM plane_pushes/.test(sql)) return publicPr === null ? [] : [{ code_repo: "acme/widgets-public", pr_number: publicPr, state: "pr_opened", refusals: [] }];
    return [];
  };
  return { connect: async () => ({ query: async (sql: string) => ({ rows: answer(sql), rowCount: answer(sql).length }), release: () => undefined }) } as unknown as Pool;
}

function github() {
  const asked: string[] = [];
  const open = vi.fn(async (_kind: string, target: { owner: string; name: string }) => ({
    request: async (req: { method: string; path: string; body?: { query: string } }) => {
      asked.push(`${req.method} ${req.path}`);
      if (req.path === "/graphql") return { status: 200, body: { data: { dequeuePullRequest: { mergeQueueEntry: { id: "MQE_1" } } } } };
      return { status: 200, body: { node_id: "PR_1", number: 1, state: "open", merged: false, draft: false, labels: [], head: { sha: "a".repeat(40) }, base: { ref: "main", repo: { default_branch: "main", private: false } }, user: { login: "bot" }, auto_merge: null } };
    },
    target,
  }));
  return { open: open as never, asked, targets: () => open.mock.calls.map((c) => `${c[1].owner}/${c[1].name}`) };
}

describe("dequeueQueuedItem", () => {
  it("a paired item: the public pull request is taken out, not the private repository's", async () => {
    const gh = github();
    // The route passes the number on the item's enqueue fact, which the merge gate records as the private pull request's.
    expect(await dequeueQueuedItem(pool(826), { accountId: "00000000-0000-0000-0000-000000000001", workItemId: "00000000-0000-0000-0000-000000000002", prNumber: 41 }, gh.open)).toBe("dequeued");
    expect(gh.targets()).toEqual(["acme/widgets-public"]);
    expect(gh.asked).toContain("GET /repos/acme/widgets-public/pulls/826");
    expect(gh.asked.join(" ")).not.toContain("/acme/widgets/");
  });
  it("an unpaired item: its own repository and the number given", async () => {
    const gh = github();
    expect(await dequeueQueuedItem(pool(null), { accountId: "00000000-0000-0000-0000-000000000001", workItemId: "00000000-0000-0000-0000-000000000002", prNumber: 41 }, gh.open)).toBe("dequeued");
    expect(gh.asked).toContain("GET /repos/acme/widgets/pulls/41");
  });
});
