import type { GitHubHttp } from "./githubMergePort.js";

/**
 * Whether a private branch moved from `from` to `head` only by the platform's own merges of the default branch (`POST /merges`, branchSync.ts). The publish retry
 * uses it to go on after a crash between such a merge and the push it was made for. Every step along the first parents must be all of these, and anything
 * missing or unreadable refuses:
 *  - a merge the platform recorded from GitHub's answer to its own `POST /merges` (`made`). This is what proves the content: the id covers the whole tree and both
 *    parents, so a merge anyone else wrote has another id, whatever its message, author or signature say;
 *  - authored by our App's bot (`appLogin`, asked of GitHub for the configured App, never a fixed name), committed by GitHub and signed by it (`web-flow`,
 *    verified): GitHub signs what a person does on the web too, so the signature says who only together with the author, and an author only together with it;
 *  - two parents, the platform's fixed message, and a second parent already in the default branch's history.
 * A merge GitHub made whose answer was lost before it was recorded is therefore refused: nothing is sent unasked, and a person's "Try the push again" still works.
 * Reads only, over a `plane_parity` client: the repository, one branch ref and commit lists (never a diff).
 */
const SHA = /^[0-9a-f]{40}$/;
/** A login only an App's bot can have: no person's account name holds a bracket. */
const BOT_LOGIN = /^[A-Za-z0-9-]+\[bot\]$/;
/** GitHub's own committer for what it makes and signs itself. */
const GITHUB_COMMITTER = "web-flow";
const PER_PAGE = 100;
/** More merges than this between the refused head and the branch's head is not something the retry made. */
const MAX_MERGES = 3;

type Commit = { parents: string[]; subject: string; author: unknown; committer: unknown; verified: unknown };
type Listed = {
  sha?: unknown;
  parents?: Array<{ sha?: unknown }>;
  author?: { login?: unknown } | null;
  committer?: { login?: unknown } | null;
  commit?: { message?: unknown; verification?: { verified?: unknown } | null };
};

export async function onlyBaseMerges(input: {
  http: GitHubHttp;
  repo: { owner: string; name: string };
  branch: string;
  from: string;
  head: string;
  /** `<slug>[bot]` of the App this repository is installed under. */
  appLogin: string;
  /** The ids of the merges the platform's own base sync recorded for this work item. */
  made: readonly string[];
  /** A stacked item: the base sync also merges the parent's branch. Accepted only for exactly the parent head our push record says was published. */
  parent?: { branch: string; head: string };
}): Promise<boolean> {
  const { http, repo, branch, from, head, appLogin, made, parent } = input;
  if (head === from) return true;
  if (!SHA.test(head) || !SHA.test(from) || !BOT_LOGIN.test(appLogin)) return false;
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
      (body as Listed[]).map((c) => [
        String(c.sha),
        {
          parents: (c.parents ?? []).map((p) => String(p.sha)),
          subject: String(c.commit?.message ?? "").split("\n")[0]!,
          author: c.author?.login,
          committer: c.committer?.login,
          verified: c.commit?.verification?.verified,
        },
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
    if (merged.length >= MAX_MERGES || commit === undefined) return false;
    if (!made.includes(at) || commit.author !== appLogin || commit.committer !== GITHUB_COMMITTER || commit.verified !== true) return false;
    if (commit.parents.length !== 2) return false;
    const second = commit.parents[1]!;
    if (!(parent !== undefined && second === parent.head && commit.subject === `Bring ${branch} up to date with ${parent.branch}`)) {
      if (commit.subject !== `Bring ${branch} up to date with ${main}`) return false;
      merged.push(second);
    }
    at = commit.parents[0]!;
  }
  const history = await commits(tip, 1);
  if (merged.every((sha) => history.has(sha))) return true;
  if (history.size < PER_PAGE) return false;
  const older = await commits(tip, 2);
  return merged.every((sha) => history.has(sha) || older.has(sha));
}
