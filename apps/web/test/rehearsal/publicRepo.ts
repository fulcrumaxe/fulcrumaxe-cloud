/**
 * The hosted reads and writes of the PUBLIC repository. In the product these mint their own short-lived token and talk to GitHub over a pinned connection that
 * cannot be pointed elsewhere, so the rehearsal replaces this one port; it answers from the same fake repositories. That connection itself is not rehearsed.
 */
import type { FakeGithub } from "./github";

export function createFakeHostedPort(github: FakeGithub, codeRepo: string) {
  const repo = () => github.repos.get(codeRepo)!;
  const url = (n: number) => `https://github.com/${codeRepo}/pull/${n}`;
  const byBranch = (branch: string) => repo().pulls.find((p) => p.head === branch && p.state === "open");
  const byNumber = (n: number) => repo().pulls.find((p) => p.number === n);
  const token = async () => ({ token: "tok", expiresAt: new Date(Date.now() + 600_000) });
  return {
    mintToken: token,
    mintMergeToken: token,
    revokeToken: async () => true,
    verifyPushed: async (i: { branch: string; headSha: string }) => github.head(repo(), i.branch) === i.headSha,
    branchHead: async (i: { branch: string }) => github.head(repo(), i.branch),
    verifyPullRequest: async (i: { branch: string; number: number }) => (byNumber(i.number)?.head === i.branch ? { url: url(i.number) } : null),
    findOpenPullRequest: async (i: { branch: string; headSha: string }) => {
      const pull = byBranch(i.branch);
      return pull && pull.headSha === i.headSha ? { number: pull.number, url: url(pull.number) } : null;
    },
    pullRequestState: async (i: { number: number }) => (byNumber(i.number)?.merged ? ("merged" as const) : (byNumber(i.number)?.state ?? ("unknown" as const))),
    pullRequestBase: async (i: { number: number }) => {
      const p = byNumber(i.number);
      if (!p) return null;
      // As GitHub counts them: the branch's commits that the base did not have, also after the merge.
      const commits = Number(github.git(repo().dir, "rev-list", "--count", `${p.merged ? `${p.mergeSha}^1` : p.base}..${p.headSha}`));
      return { state: p.state, merged: p.merged, baseRef: p.base, defaultBranch: "main", mergeSha: p.mergeSha, commits };
    },
    openPullRequest: async (i: { branch: string; title: string; body: string }) => {
      const pull = byBranch(i.branch) ?? github.open(repo(), { title: i.title, body: i.body, head: i.branch, base: "main" });
      return { number: pull.number, url: url(pull.number) };
    },
    ensureFullCiLabel: async () => "off" as const,
    commitAuthors: async () => ["fulcrumaxe[bot]"],
    repoIdentity: async () => repo().id,
    changedPaths: async (i: { base: string; head: string }) => ({ paths: github.git(repo().dir, "diff", "--name-only", `${i.base}...${i.head}`).split("\n").filter(Boolean), truncated: false }),
  };
}
