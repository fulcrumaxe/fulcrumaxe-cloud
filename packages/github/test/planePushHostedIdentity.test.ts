import { describe, expect, it, vi } from "vitest";
import { createHostedPlanePush, type PlanePushApi } from "../src/planePushHosted.js";

/**
 * The hosted layer hands the repository's GitHub id to every mint it makes for a read or a write, revokes each token, and exposes the three twin-publish calls (identity, changed paths, branch delete). The api below is
 * a stub: what GitHub answers is the api's own test (planePushApi.test.ts, over real TLS).
 */
const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const HEAD = "c".repeat(40);
const TIP = "b".repeat(40);

function stubApi(over: Partial<Record<string, unknown>> = {}) {
  const mints: Array<{ codeRepo: string; ghRepoId: number | undefined }> = [];
  const revoked: string[] = [];
  const api = {
    mintPushToken: vi.fn(async (codeRepo: string, opts: { ghRepoId?: number }) => (mints.push({ codeRepo, ghRepoId: opts.ghRepoId }), `ghs_${mints.length}`)),
    revokeToken: vi.fn(async (t: string) => (revoked.push(t), true)),
    repoId: vi.fn(async () => 7),
    changedPaths: vi.fn(async () => ({ paths: ["src/a.ts"], truncated: false })),
    deleteBranchAt: vi.fn(async () => "deleted" as const),
    branchHead: vi.fn(async () => HEAD),
    commitParents: vi.fn(async () => [TIP]),
    inMainHistory: vi.fn(async () => true),
    closeRefusedPullRequest: vi.fn(async () => ({ result: "closed" as const, commented: true })),
    openPullRequestsForBranch: vi.fn(async () => []),
    ...over,
  };
  const hosted = createHostedPlanePush(api as unknown as PlanePushApi, { ownsInstallation: async () => true });
  return { hosted, api, mints, revoked };
}

describe("the hosted plane push carries the repository's GitHub id", () => {
  it("passes the id to the token it mints for the runner and to every read and write of the publish", async () => {
    const { hosted, mints, revoked } = stubApi();
    await hosted.mintToken("acme/widgets", ACCOUNT, 7);
    await hosted.verifyPushed({ accountId: ACCOUNT, codeRepo: "acme/widgets", branch: "fx/publish-cccccccccccc", headSha: HEAD, tipSha: TIP, ghRepoId: 7 });
    await hosted.findOpenPullRequest({ accountId: ACCOUNT, codeRepo: "acme/widgets", branch: "fx/publish-cccccccccccc", headSha: HEAD, ghRepoId: 7 });
    await hosted.closeRefusedPullRequest({ accountId: ACCOUNT, codeRepo: "acme/widgets", number: 5, branch: "fx/publish-cccccccccccc", comment: "c", ghRepoId: 7 });
    await hosted.changedPaths({ accountId: ACCOUNT, codeRepo: "acme/widgets", base: TIP, head: HEAD, ghRepoId: 7 });
    await hosted.deleteBranchAt({ accountId: ACCOUNT, codeRepo: "acme/widgets", branch: "fx/publish-cccccccccccc", headSha: HEAD, ghRepoId: 7 });
    expect(mints).toHaveLength(6);
    expect(mints.every((m) => m.ghRepoId === 7)).toBe(true);
    // every token minted for a read or a write is revoked; the runner's own is not (it lapses at its expiry)
    expect(revoked).toEqual(["ghs_2", "ghs_3", "ghs_4", "ghs_5", "ghs_6"]);
  });

  it("names no id when the caller names none (a read of a repository the id is not known for)", async () => {
    const { hosted, mints } = stubApi();
    await hosted.branchHead({ accountId: ACCOUNT, codeRepo: "acme/widgets", branch: "main" });
    expect(mints).toEqual([{ codeRepo: "acme/widgets", ghRepoId: undefined }]);
  });

  it("answers what the name reaches now, and a refused mint is the caller's to see with no call made", async () => {
    const { hosted, api } = stubApi();
    await expect(hosted.repoIdentity({ accountId: ACCOUNT, codeRepo: "acme/widgets" })).resolves.toBe(7);
    const refused = stubApi({ mintPushToken: vi.fn(async () => { throw Object.assign(new Error("x"), { code: "repo_identity_changed" }); }) });
    await expect(refused.hosted.deleteBranchAt({ accountId: ACCOUNT, codeRepo: "acme/widgets", branch: "fx/publish-cccccccccccc", headSha: HEAD, ghRepoId: 7 })).rejects.toMatchObject({ code: "repo_identity_changed" });
    expect(refused.api.deleteBranchAt).not.toHaveBeenCalled();
    expect(api.repoId).toHaveBeenCalledTimes(1);
  });
});
