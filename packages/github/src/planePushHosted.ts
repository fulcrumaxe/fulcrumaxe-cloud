import { reportError } from "@fx/telemetry";
import { retryTransientRead } from "@fx/core/src/github/transientRead.js";
import { createPlanePushApi } from "./planePushApi.js";

/**
 * D#598 P1f-2: the hosted side's GitHub reads about a paired PUBLIC repo, for the runner routes.
 *
 * Every call here mints its own restricted `plane_push` token, uses it for that one operation and revokes it in a `finally` (the token
 * never leaves this module, is never cached and is never stored). The one exception is `mintToken`, whose whole job is to hand a fresh
 * token to a runner; the hosted side cannot revoke that one (it does not keep it), and it lapses at GitHub's own expiry.
 *
 * `branchHead` is the adapter the record module's `BranchHeadPort` asks for: `createPlanePushApi().branchHead` takes a token, this one
 * mints and revokes it around the read.
 */

export type PlanePushApi = ReturnType<typeof createPlanePushApi>;

/** GitHub's installation tokens last an hour; the runner is told 55 minutes at most, so it never plans on the last five. */
export const PLANE_PUSH_TOKEN_MAX_LIFETIME_MS = 55 * 60 * 1000;
const EXPIRY_MARGIN_MS = 5 * 60 * 1000;

export interface HostedPlanePush {
  /** A fresh token for one repo, and the time the runner may rely on it until: the smaller of GitHub's expiry minus 5 minutes and 55 minutes from now. */
  mintToken(codeRepo: string, accountId: string, ghRepoId?: number): Promise<{ token: string; expiresAt: Date }>;
  /**
   * D#6 PUBLIC-MERGE PR2b: a fresh credential for one merge order on the paired public repository, and the time the runner may rely on it until (as `mintToken`).
   * `read` holds `contents: read` only; `write` holds `contents: write` only (the `plane_merge` purpose) and is minted once per order. Neither is cached or stored.
   */
  mintMergeToken(codeRepo: string, accountId: string, kind: "read" | "write"): Promise<{ token: string; expiresAt: Date }>;
  /** The branch's head sha on the public repo, or null when there is no such branch. */
  branchHead(input: { accountId: string; codeRepo: string; branch: string; ghRepoId?: number }): Promise<string | null>;
  /**
   * True only when the branch's head is exactly `headSha`, that commit has exactly one parent, the parent is `tipSha`, and `tipSha` is in
   * public `main`'s history. Anything GitHub cannot answer is a throw (the caller treats it as "unavailable", never as "mismatch").
   */
  verifyPushed(input: { accountId: string; codeRepo: string; branch: string; headSha: string; tipSha: string; ghRepoId?: number }): Promise<boolean>;
  /**
   * The pull request's address when pull request `number` is OPEN, has head ref `branch` in the paired repo itself (not a fork) and base `main`, and its
   * address is `https://github.com/<code_repo>/pull/<number>`; null otherwise.
   */
  verifyPullRequest(input: { accountId: string; codeRepo: string; branch: string; number: number }): Promise<{ url: string } | null>;
  /**
   * D#6 PLANE-PUSH-REVERIFY-BOUND: the ONE open pull request of `branch`, when it is exactly the push that was recorded: the only open pull request with that head, in the paired repository itself (not a
   * fork), head ref `branch`, head sha `headSha`, base `main`, and an address in the paired repository. Anything else (none, two, a fork, another base or head) is null. One read of the list.
   */
  findOpenPullRequest(input: { accountId: string; codeRepo: string; branch: string; headSha: string; ghRepoId?: number }): Promise<{ number: number; url: string } | null>;
  /** Whether a closed pull request (merged or not) of this repository had `branch` as its head, at `headSha` when given. */
  hasClosedPullRequest(input: { accountId: string; codeRepo: string; branch: string; headSha?: string }): Promise<boolean>;
  /** D#6 REPUBLISH-CLOSED-PR: the pull request's live state (`unknown` for no such pull request); an unreadable answer throws. Sibling of `verifyPullRequest`, which keeps returning null for everything but an open match. */
  pullRequestState(input: { accountId: string; codeRepo: string; number: number }): Promise<"open" | "closed" | "merged" | "unknown">;
  /** D#6 STACK-THREE-DEEP: a public pull request's state, merge bit, base branch and the repository's default branch, and a merged one's merge commit and number of commits; null for no such pull request. An unreadable answer throws. */
  pullRequestBase(input: { accountId: string; codeRepo: string; number: number }): Promise<{ state: "open" | "closed"; merged: boolean; baseRef: string; defaultBranch: string; mergeSha?: string; commits?: number } | null>;
  /**
   * D#598 P1f-5c: opens the pull request on a branch the platform already pushed (base `main`), with a fresh token revoked before this returns. Nothing is pushed. A refusal throws a
   * `PlanePushApiError` (`pr_failed`, or `public_unavailable` when GitHub could not be reached).
   */
  openPullRequest(input: { accountId: string; codeRepo: string; branch: string; title: string; body: string }): Promise<{ number: number; url: string }>;
  /**
   * D#6 ONE-CI-PER-ITEM: puts `ci:full` on a public pull request of a repository in `fullCiRepos` (the Gate 1 attester's own list), once: a pull request that ever had the label's event (added or taken off) is left as it is.
   * Best-effort: it never throws (the attester adds the label itself later). Resolves `added`, `present` (nothing to do), `off` (repository not listed) or `failed`.
   */
  ensureFullCiLabel(input: { accountId: string; codeRepo: string; number: number }): Promise<"added" | "present" | "off" | "failed">;
  /**
   * Closes a public pull request the cloud refused after it was published, and leaves one plain comment (a fresh token revoked before this returns). A pull request that is not open is left as it is
   * (`not_open`), and so is one whose head is not the recorded branch of the paired repository (`not_ours`). The branch is not touched (see `deleteBranchAt`). An unreadable answer throws a `PlanePushApiError`.
   */
  closeRefusedPullRequest(input: { accountId: string; codeRepo: string; number: number; branch: string; comment: string; ghRepoId?: number }): Promise<{ result: "closed"; commented: boolean } | { result: "not_open" } | { result: "not_ours" }>;
  /** D#845 ON-27d3: the distinct logins of the authors of the public commits from `base` (exclusive) to `head`, or null when GitHub has no such comparison (a token minted and revoked around the read). */
  commitAuthors(input: { accountId: string; codeRepo: string; base: string; head: string }): Promise<string[] | null>;
  /** F6: the GitHub id the repository's name reaches now, or null when it reaches none (a token minted and revoked around the read). */
  repoIdentity(input: { accountId: string; codeRepo: string }): Promise<number | null>;
  /** F3: the names of the files the public commit `head` changes against `base`, a renamed file's old name too; `truncated` when GitHub's limit may have hidden some. Null when GitHub has no such comparison. */
  changedPaths(input: { accountId: string; codeRepo: string; base: string; head: string; ghRepoId?: number }): Promise<{ paths: string[]; truncated: boolean } | null>;
  /** F3: deletes a `fx/publish-` branch while its head is still `headSha` (`gone` when it is not there, `moved` when another commit is on it, which is left). */
  deleteBranchAt(input: { accountId: string; codeRepo: string; branch: string; headSha: string; ghRepoId?: number }): Promise<"deleted" | "gone" | "moved">;
  /** Revokes a token `mintToken` handed out and the caller could not use. True when it is gone; never throws. */
  revokeToken(token: string): Promise<boolean>;
}

export function createHostedPlanePush(api: PlanePushApi, deps: { now?: () => number; ownsInstallation: (accountId: string, ghInstallationId: number) => Promise<boolean>; fullCiRepos?: ReadonlySet<string> | (() => ReadonlySet<string>) }): HostedPlanePush {
  const now = deps.now ?? Date.now;
  // The list may be given as a function so a bad setting is read on the first label call, not while a route is being wired.
  const fullCiOn = (codeRepo: string): boolean => (typeof deps.fullCiRepos === "function" ? deps.fullCiRepos() : deps.fullCiRepos)?.has(codeRepo.toLowerCase()) === true;
  const labelFailed = (err: unknown): void => reportError(err, { stage: "plane_push.ci_full_label" });
  const ownedBy = (accountId: string) => (ghInstallationId: number) => deps.ownsInstallation(accountId, ghInstallationId);

  async function withFreshToken<T>(accountId: string, codeRepo: string, use: (token: string) => Promise<T>, ghRepoId?: number): Promise<T> {
    const token = await api.mintPushToken(codeRepo, { ownsInstallation: ownedBy(accountId), ...(ghRepoId === undefined ? {} : { ghRepoId }) });
    try {
      return await use(token);
    } finally {
      await api.revokeToken(token);
    }
  }

  return {
    async mintToken(codeRepo, accountId, ghRepoId) {
      let githubExpiry: number | undefined;
      const token = await api.mintPushToken(codeRepo, { ownsInstallation: ownedBy(accountId), onExpiry: (ms) => (githubExpiry = ms), ...(ghRepoId === undefined ? {} : { ghRepoId }) });
      const cap = now() + PLANE_PUSH_TOKEN_MAX_LIFETIME_MS;
      return { token, expiresAt: new Date(githubExpiry === undefined ? cap : Math.min(githubExpiry - EXPIRY_MARGIN_MS, cap)) };
    },

    async mintMergeToken(codeRepo, accountId, kind) {
      let githubExpiry: number | undefined;
      const token = await api.mintMergeToken(codeRepo, kind, { ownsInstallation: ownedBy(accountId), onExpiry: (ms) => (githubExpiry = ms) });
      const cap = now() + PLANE_PUSH_TOKEN_MAX_LIFETIME_MS;
      return { token, expiresAt: new Date(githubExpiry === undefined ? cap : Math.min(githubExpiry - EXPIRY_MARGIN_MS, cap)) };
    },

    revokeToken: (token) => api.revokeToken(token),

    branchHead: ({ accountId, codeRepo, branch, ghRepoId }) => withFreshToken(accountId, codeRepo, (token) => api.branchHead({ codeRepo, branch, token }), ghRepoId),

    // The label goes on right after the create call, with the same token, before anything else: the public CI's scope step reads it from the API when a run starts.
    openPullRequest: ({ accountId, codeRepo, branch, title, body }) =>
      withFreshToken(accountId, codeRepo, async (token) => {
        const opened = await api.openPullRequest({ codeRepo, branch, base: "main", title, body, token });
        if (fullCiOn(codeRepo)) {
          try {
            await api.ensureFullCiLabel({ codeRepo, number: opened.number, token });
          } catch (err) {
            // fx-swallow-ok: the label is an optimisation; Gate 1's attester adds it (and waits for a run after it) when this could not; the failure is reported
            labelFailed(err);
          }
        }
        return opened;
      }),

    async ensureFullCiLabel({ accountId, codeRepo, number }) {
      if (!fullCiOn(codeRepo)) return "off";
      try {
        return await withFreshToken(accountId, codeRepo, (token) => api.ensureFullCiLabel({ codeRepo, number, token }));
      } catch (err) {
        // fx-swallow-ok: best-effort, see above; the failure is reported
        labelFailed(err);
        return "failed";
      }
    },

    verifyPushed: ({ accountId, codeRepo, branch, headSha, tipSha, ghRepoId }) =>
      withFreshToken(
        accountId,
        codeRepo,
        async (token) => {
          if ((await api.branchHead({ codeRepo, branch, token })) !== headSha) return false;
          const parents = await api.commitParents({ codeRepo, sha: headSha, token });
          if (!parents || parents.length !== 1 || parents[0] !== tipSha) return false;
          return api.inMainHistory({ codeRepo, sha: tipSha, token });
        },
        ghRepoId,
      ),

    repoIdentity: ({ accountId, codeRepo }) => withFreshToken(accountId, codeRepo, (token) => api.repoId({ codeRepo, token })),

    changedPaths: ({ accountId, codeRepo, base, head, ghRepoId }) => withFreshToken(accountId, codeRepo, (token) => api.changedPaths({ codeRepo, base, head, token }), ghRepoId),

    deleteBranchAt: ({ accountId, codeRepo, branch, headSha, ghRepoId }) => withFreshToken(accountId, codeRepo, (token) => api.deleteBranchAt({ codeRepo, branch, headSha, token }), ghRepoId),

    commitAuthors: ({ accountId, codeRepo, base, head }) => withFreshToken(accountId, codeRepo, (token) => retryTransientRead(() => api.commitAuthors({ codeRepo, base, head, token }))),

    pullRequestState: ({ accountId, codeRepo, number }) => withFreshToken(accountId, codeRepo, (token) => retryTransientRead(() => api.pullRequestState({ codeRepo, number, token }))),

    pullRequestBase: ({ accountId, codeRepo, number }) => withFreshToken(accountId, codeRepo, (token) => api.pullRequestBase({ codeRepo, number, token })),

    closeRefusedPullRequest: ({ accountId, codeRepo, number, branch, comment, ghRepoId }) => withFreshToken(accountId, codeRepo, (token) => api.closeRefusedPullRequest({ codeRepo, number, branch, token, comment }), ghRepoId),

    findOpenPullRequest: ({ accountId, codeRepo, branch, headSha, ghRepoId }) =>
      withFreshToken(
        accountId,
        codeRepo,
        async (token) => {
          const found = await api.openPullRequestsForBranch({ codeRepo, branch, token });
          if (found.length !== 1) return null;
          const pr = found[0]!;
          if (pr.headRef !== branch || pr.headRepo.toLowerCase() !== codeRepo.toLowerCase() || pr.baseRef !== "main" || pr.headSha !== headSha) return null;
          return pr.url.toLowerCase() === `https://github.com/${codeRepo}/pull/${pr.number}`.toLowerCase() ? { number: pr.number, url: pr.url } : null;
        },
        ghRepoId,
      ),

    hasClosedPullRequest: ({ accountId, codeRepo, branch, headSha }) =>
      withFreshToken(accountId, codeRepo, async (token) => (await retryTransientRead(() => api.closedPullRequestHeads({ codeRepo, branch, token }))).some((sha) => headSha === undefined || sha === headSha)),

    verifyPullRequest: ({ accountId, codeRepo, branch, number }) =>
      withFreshToken(accountId, codeRepo, async (token) => {
        const pr = await api.pullRequest({ codeRepo, number, token });
        if (!pr || pr.state !== "open" || pr.headRef !== branch || pr.headRepo.toLowerCase() !== codeRepo.toLowerCase() || pr.baseRef !== "main") return null;
        const expected = `https://github.com/${codeRepo}/pull/${number}`;
        return pr.url.toLowerCase() === expected.toLowerCase() ? { url: pr.url } : null;
      }),
  };
}
