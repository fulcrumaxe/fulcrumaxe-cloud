import { afterEach, describe, expect, it, vi } from "vitest";
import { DISABLE_AUTO_MERGE_DOCUMENT, LEAK_DISMISS_MESSAGE, type InstallationHttp, type InstallationHttpRequest, type InstallationHttpTarget } from "@fx/github";
import { defaultGithubWebhookDeps } from "../../app/api/github/webhook/handler";
import { buildLeakDetectorDeps } from "./leakDetectorDeps";
import type { openInstallationHttp } from "./installationHttp";

/** D#845 TR-10: the production wiring of the leak detector, and what each host-side action sends. */
afterEach(() => vi.unstubAllEnvs());

function fakeOpen(reply: { status: number; body: unknown } | Error) {
  const opened: Array<{ kind: string; target: InstallationHttpTarget }> = [];
  const sent: InstallationHttpRequest[] = [];
  let closed = 0;
  const open = (async (kind: string, target: InstallationHttpTarget): Promise<InstallationHttp> => {
    opened.push({ kind, target });
    return {
      request: async (req: InstallationHttpRequest) => {
        sent.push(req);
        if (reply instanceof Error) throw reply;
        return reply;
      },
      close: async () => void closed++,
    };
  }) as unknown as typeof openInstallationHttp;
  return { open, opened, sent, closed: () => closed };
}
const input = { repoId: "11111111-1111-4111-8111-111111111111", owner: "acme", name: "site", prNumber: 7 };

describe("buildLeakDetectorDeps", () => {
  it("is part of the webhook's production deps (a missing wire would switch the detector off silently)", () => {
    vi.stubEnv("DATABASE_URL_APP_USER", "postgres://u:p@127.0.0.1:1/none");
    vi.stubEnv("DATABASE_URL_PLATFORM_OPS", "postgres://u:p@127.0.0.1:1/none");
    const d = defaultGithubWebhookDeps().leakDetector;
    expect(d).toBeDefined();
    expect(Object.keys(d!).sort()).toEqual(["botUserId", "disableAutoMerge", "dismissReview"]);
  });

  it("dismisses the one review through a leak_response client pinned to that review, and closes it", async () => {
    const f = fakeOpen({ status: 200, body: { id: 55 } });
    await buildLeakDetectorDeps({}, f.open).dismissReview({ ...input, reviewId: 55 });
    expect(f.opened).toEqual([{ kind: "leak_response", target: { repoId: input.repoId, owner: "acme", name: "site", prNumber: 7, leak: { kind: "dismiss_review", reviewId: 55 } } }]);
    expect(f.sent).toEqual([{ method: "PUT", path: "/repos/acme/site/pulls/7/reviews/55/dismissals", body: { message: LEAK_DISMISS_MESSAGE } }]);
    expect(f.closed()).toBe(1);
  });

  it("disables auto-merge with the pinned mutation and the node id, and closes the client", async () => {
    const f = fakeOpen({ status: 200, body: { data: { disablePullRequestAutoMerge: { clientMutationId: null } } } });
    await buildLeakDetectorDeps({}, f.open).disableAutoMerge({ ...input, nodeId: "PR_kwDOAbCdEf4" });
    expect(f.opened[0]).toMatchObject({ kind: "leak_response", target: { prNumber: 7, leak: { kind: "disable_auto_merge", nodeId: "PR_kwDOAbCdEf4" } } });
    expect(f.sent).toEqual([{ method: "POST", path: "/graphql", body: { query: DISABLE_AUTO_MERGE_DOCUMENT, variables: { id: "PR_kwDOAbCdEf4" } } }]);
    expect(f.closed()).toBe(1);
  });

  it("a non-200 answer, a GraphQL answer with errors and a transport failure are failures (so the finding says failed), and the client is still closed", async () => {
    for (const reply of [{ status: 422, body: { message: "no" } }, { status: 200, body: { errors: [{ message: "denied" }] } }, new Error("socket hang up")] as const) {
      const f = fakeOpen(reply);
      await expect(buildLeakDetectorDeps({}, f.open).dismissReview({ ...input, reviewId: 55 })).rejects.toThrow();
      await expect(buildLeakDetectorDeps({}, f.open).disableAutoMerge({ ...input, nodeId: "PR_kwDOAbCdEf4" })).rejects.toThrow();
      expect(f.closed()).toBe(2);
    }
  });
});
