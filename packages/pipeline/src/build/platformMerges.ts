import type { GitHubHttp } from "./githubMergePort.js";

/**
 * Whether a private branch moved from `from` to `head` only by the platform's own merges of the default branch (`POST /merges`, branchSync.ts): each step along
 * the first parents is a merge with the platform's fixed message whose second parent is already in the default branch's history. The publish retry uses it to
 * go on after a crash between such a merge and the push it was made for. Reads only, over a `plane_parity` client: the repository, one branch ref and commit
 * lists (ids, parents and messages, never a diff). Anything unreadable throws.
 */
const SHA = /^[0-9a-f]{40}$/;
const PER_PAGE = 100;
/** More merges than this between the refused head and the branch's head is not something the retry made. */
const MAX_MERGES = 3;

type Commit = { parents: string[]; subject: string };

export async function onlyBaseMerges(input: { http: GitHubHttp; repo: { owner: string; name: string }; branch: string; from: string; head: string }): Promise<boolean> {
  const { http, repo, branch, from, head } = input;
  if (head === from) return true;
  if (!SHA.test(head) || !SHA.test(from)) return false;
  const root = `/repos/${repo.owner}/${repo.name}`;
  const read = async (path: string, query?: Record<string, string | number>): Promise<unknown> => {
    const res = await http.request({ method: "GET", path: `${root}${path}`, ...(query === undefined ? {} : { query }) });
    if (res.status !== 200 || typeof res.body !== "object" || res.body === null) throw new Error("platform_merges_unreadable");
    return res.body;
  };
  const commits = async (sha: string, page: number): Promise<Map<string, Commit>> => {
    const body = await read("/commits", { sha, per_page: PER_PAGE, page });
    if (!Array.isArray(body)) throw new Error("platform_merges_unreadable");
    return new Map(
      (body as Array<{ sha?: unknown; parents?: Array<{ sha?: unknown }>; commit?: { message?: unknown } }>).map((c) => [
        String(c.sha),
        { parents: (c.parents ?? []).map((p) => String(p.sha)), subject: String(c.commit?.message ?? "").split("\n")[0]! },
      ]),
    );
  };

  const main = ((await read("")) as { default_branch?: unknown }).default_branch;
  if (typeof main !== "string" || !/^[A-Za-z0-9._/-]{1,200}$/.test(main)) throw new Error("platform_merges_unreadable");
  const tip = ((await read(`/git/ref/heads/${main}`)) as { object?: { sha?: unknown } }).object?.sha;
  if (typeof tip !== "string" || !SHA.test(tip)) throw new Error("platform_merges_unreadable");

  const own = await commits(head, 1);
  const merged: string[] = [];
  let at = head;
  while (at !== from) {
    const commit = own.get(at);
    if (merged.length >= MAX_MERGES || commit === undefined || commit.parents.length !== 2 || commit.subject !== `Bring ${branch} up to date with ${main}`) return false;
    merged.push(commit.parents[1]!);
    at = commit.parents[0]!;
  }
  const history = await commits(tip, 1);
  if (merged.every((sha) => history.has(sha))) return true;
  if (history.size < PER_PAGE) return false;
  const older = await commits(tip, 2);
  return merged.every((sha) => history.has(sha) || older.has(sha));
}
