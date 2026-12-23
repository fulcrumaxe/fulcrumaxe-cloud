import { openInstallationHttp } from "./installationHttp";

/**
 * Restack (packages/worker restack.ts): whether a private repository's default branch holds a merged parent's work yet. A merged public change reaches the private default branch later, with a push of its own, and a piece
 * must not be moved onto it before. The answer is yes when every file the parent changed since it left the default branch has changed there since then too. That goes by names, so it can be wrong either way: it only decides when a round is
 * started. What a restack publishes is decided by the base (runner-protocol restackBase.ts), which never relies on this answer.
 *
 * Reads only, over the read-only `repo_map` client (metadata and contents read): the default branch's name, its tip, the merge base (its one commit-to-commit compare) and three trees.
 * Anything unreadable, or a tree GitHub cut short, throws: the caller waits.
 */
const SHA = /^[0-9a-f]{40}$/;
type Json = Record<string, unknown>;

export function createDefaultHoldsParent(open: typeof openInstallationHttp = openInstallationHttp): (input: { repo: { id: string; owner: string; name: string }; parentHead: string }) => Promise<boolean> {
  return async ({ repo, parentHead }) => {
    if (!SHA.test(parentHead)) throw new Error("holds_parent_bad_head");
    const target = { repoId: repo.id, owner: repo.owner, name: repo.name };
    const http = await open("repo_map", target);
    try {
      const root = `/repos/${repo.owner}/${repo.name}`;
      const read = async (path: string, query?: Record<string, string>): Promise<Json> => {
        const res = await http.request({ method: "GET", path, ...(query === undefined ? {} : { query }) });
        if (res.status !== 200 || typeof res.body !== "object" || res.body === null) throw new Error("holds_parent_unreadable");
        return res.body as Json;
      };
      const sha = (value: unknown): string => {
        if (typeof value !== "string" || !SHA.test(value)) throw new Error("holds_parent_unreadable");
        return value;
      };
      const main = (await read(root)).default_branch;
      if (typeof main !== "string" || !/^[A-Za-z0-9._/-]{1,200}$/.test(main)) throw new Error("holds_parent_unreadable");
      const tip = sha(((await read(`${root}/git/ref/heads/${main}`)).object as Json | undefined)?.sha);
      const fork = sha(((await read(`${root}/compare/${tip}...${parentHead}`)).merge_base_commit as Json | undefined)?.sha);
      const files = async (commit: string): Promise<Map<string, string>> => {
        const tree = await read(`${root}/git/trees/${commit}`, { recursive: "1" });
        if (tree.truncated === true || !Array.isArray(tree.tree)) throw new Error("holds_parent_unreadable");
        return new Map((tree.tree as Json[]).filter((e) => e.type !== "tree").map((e) => [String(e.path), `${String(e.mode)} ${sha(e.sha)}`]));
      };
      const [before, parent, now] = [await files(fork), await files(parentHead), await files(tip)];
      const changed = (after: Map<string, string>): string[] => [...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path) !== after.get(path));
      const onMain = new Set(changed(now));
      return changed(parent).every((path) => onMain.has(path));
    } finally {
      await http.close?.();
    }
  };
}
