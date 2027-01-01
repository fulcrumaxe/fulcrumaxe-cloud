import { openInstallationHttp } from "./installationHttp";

/**
 * Whether a commit already holds what each of some merged pull requests added: their own merge commits are its ancestors. It is what lets a held part of a
 * planned change be counted as looked at together with the parts it waited for, however far the base branch has moved since (packages/worker advance.ts
 * `advanceClosingCheck`).
 *
 * Two reads per pull request: the pull request, for the commit its merge made, and a comparison of that commit with the head, for their merge base. Nothing
 * else of either answer is used. `true` only when every merge commit is the merge base; `false` when one is not, or GitHub has no common history for it.
 * Anything that is not such an answer (a failed read, a pull request not shown as merged) throws: the caller asks again.
 */
const SHA = /^[0-9a-f]{40}$/;
type Json = Record<string, unknown>;

export function createHoldsPulls(open: typeof openInstallationHttp = openInstallationHttp): (input: { repo: { id: string; owner: string; name: string }; head: string; prNumbers: readonly number[] }) => Promise<boolean> {
  return async ({ repo, head, prNumbers }) => {
    if (!SHA.test(head) || prNumbers.length === 0) throw new Error("holds_pulls_bad_input");
    const target = { repoId: repo.id, owner: repo.owner, name: repo.name };
    const root = `/repos/${repo.owner}/${repo.name}`;
    const pulls = await open("read", target);
    try {
      const compares = await open("repo_map", target);
      try {
        for (const number of prNumbers) {
          const pull = await pulls.request({ method: "GET", path: `${root}/pulls/${number}` });
          const p = pull.status === 200 && typeof pull.body === "object" && pull.body !== null ? (pull.body as Json) : undefined;
          const merge = p?.merged === true ? p.merge_commit_sha : undefined;
          if (typeof merge !== "string" || !SHA.test(merge)) throw new Error("holds_pulls_unreadable");
          const compared = await compares.request({ method: "GET", path: `${root}/compare/${merge}...${head}` });
          if (compared.status === 404) return false;
          const base = compared.status === 200 && typeof compared.body === "object" && compared.body !== null ? ((compared.body as Json).merge_base_commit as Json | undefined)?.sha : undefined;
          if (typeof base !== "string" || !SHA.test(base)) throw new Error("holds_pulls_unreadable");
          if (base !== merge) return false;
        }
        return true;
      } finally {
        await compares.close?.();
      }
    } finally {
      await pulls.close?.();
    }
  };
}
