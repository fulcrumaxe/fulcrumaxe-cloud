import { describe, expect, it } from "vitest";
import { planeParityAllowed } from "../../../github/src/installationHttp.js";
import { onlyBaseMerges } from "../../src/build/platformMerges.js";
import type { GitHubHttp } from "../../src/build/githubMergePort.js";

const sha = (n: number): string => n.toString(16).padStart(40, "0");
const REFUSED = sha(1);
const BRANCH = "fx/issue-7";
const PLATFORM = `Bring ${BRANCH} up to date with main`;
const APP = "example-app[bot]";

/** A merge in the shape GitHub lists one made by an App through `POST /merges` (read from real ones; names replaced). */
const commit = (id: number, parents: number[], message = PLATFORM) => ({
  sha: sha(id),
  parents: parents.map((p) => ({ sha: sha(p) })),
  author: { login: APP, id: 1001, type: "Bot" } as { login: string; id: number; type: string } | null,
  committer: { login: "web-flow", id: 19864447, type: "User" } as { login: string; id: number; type: string } | null,
  commit: {
    message,
    author: { name: APP, email: `1001+${APP}@users.noreply.github.com` },
    committer: { name: "GitHub", email: "noreply@github.com" },
    verification: { verified: true, reason: "valid", signature: "-----BEGIN PGP SIGNATURE-----", payload: "tree" } as { verified?: unknown; reason: string } | undefined,
  },
});
type Commit = ReturnType<typeof commit>;
const person = { login: "a-person", id: 2002, type: "User" };
const unsigned = { verified: false, reason: "unsigned" };

/** The reads, answered from two commit lists; every request is held to what a `plane_parity` client may make. */
function github(branch: Commit[], main: number[], older: number[] = []): GitHubHttp {
  return {
    request: async ({ method, path, query }: { method: string; path: string; query?: Record<string, string | number> }) => {
      const flat = query === undefined ? undefined : Object.fromEntries(Object.entries(query).map(([k, v]) => [k, String(v)]));
      expect(planeParityAllowed(method, path, flat, "/repos/acme/widgets/")).toBe(true);
      if (path === "/repos/acme/widgets") return { status: 200, body: { default_branch: "main" } };
      if (path.endsWith("/git/ref/heads/main")) return { status: 200, body: { object: { sha: sha(900) } } };
      if (query!.sha !== sha(900)) return { status: 200, body: branch };
      const full = main.map((id) => commit(id, []));
      // A full first page is what says there may be a second.
      return { status: 200, body: query!.page === 1 ? (older.length === 0 ? full : [...full, ...Array.from({ length: 100 - full.length }, (_, i) => commit(1000 + i, []))]) : older.map((id) => commit(id, [])) };
    },
  } as unknown as GitHubHttp;
}
/** `made` defaults to every commit on the branch, so a refusal below is the check's own and not the missing record. */
const ask = (branch: Commit[], main: number[], o: { older?: number[]; made?: string[]; appLogin?: string; parent?: { branch: string; head: string } } = {}) =>
  onlyBaseMerges({ http: github(branch, main, o.older), repo: { owner: "acme", name: "widgets" }, branch: BRANCH, from: REFUSED, head: branch[0]!.sha, appLogin: o.appLogin ?? APP, made: o.made ?? branch.map((c) => c.sha), ...(o.parent ? { parent: o.parent } : {}) });
const with_ = (over: (c: Commit) => void): Commit => {
  const c = commit(2, [1, 10]);
  over(c);
  return c;
};

describe("onlyBaseMerges", () => {
  it("is true for the platform's merges of the default branch on top of the refused head", async () => {
    expect(await ask([commit(3, [2, 11]), commit(2, [1, 10])], [11, 10])).toBe(true);
  });

  it("finds a merged commit on the second page of the default branch's history", async () => {
    expect(await ask([commit(2, [1, 10])], [11], { older: [10] })).toBe(true);
  });

  it.each([
    ["another message", [commit(2, [1, 10], "Merge branch 'main'")]],
    ["a commit of its own", [commit(2, [1], PLATFORM)]],
    ["a third parent beside the default branch's commit", [commit(2, [1, 10, 55])]],
    ["a second parent that is not on the default branch", [commit(2, [1, 55])]],
    ["a first parent that is not the refused head", [commit(2, [7, 10])]],
    ["more merges than the retry makes", [commit(5, [4, 10]), commit(4, [3, 10]), commit(3, [2, 10]), commit(2, [1, 10])]],
    ["a merge a person made in the web editor, signed by GitHub", [with_((c) => void (c.author = person))]],
    ["an unsigned merge with the App written in as its author", [with_((c) => void ((c.committer = c.author), (c.commit.verification = unsigned)))]],
    ["a merge with the App as author, signed with a person's own key", [with_((c) => void (c.committer = person))]],
    ["GitHub as committer but no valid signature", [with_((c) => void (c.commit.verification = unsigned))]],
    ["no verification field", [with_((c) => void (c.commit.verification = undefined))]],
    ["a verification without its verdict", [with_((c) => void (c.commit.verification = { reason: "valid" }))]],
    ["a verdict that is text, not true", [with_((c) => void (c.commit.verification = { verified: "true", reason: "valid" }))]],
    ["no author", [with_((c) => void (c.author = null))]],
    ["no committer", [with_((c) => void (c.committer = null))]],
    ["another App's merge", [with_((c) => void (c.author = { login: "other-app[bot]", id: 3003, type: "Bot" }))]],
  ])("is false for %s", async (_l, branch) => {
    expect(await ask(branch, [10])).toBe(false);
  });

  it("is false for a merge the platform did not record, however it is signed: one carrying extra edits has another id", async () => {
    const edited = commit(3, [1, 10]);
    expect(await ask([edited], [10], { made: [sha(2)] })).toBe(false);
    expect(await ask([edited], [10], { made: [] })).toBe(false);
  });

  it("takes a merge of a stacked item's parent only for exactly the head that was published", async () => {
    const parent = { branch: "fx/issue-6", head: sha(55) };
    const taken = commit(2, [1, 55], `Bring ${BRANCH} up to date with ${parent.branch}`);
    expect(await ask([taken], [10], { parent })).toBe(true);
    expect(await ask([taken], [10])).toBe(false);
    expect(await ask([taken], [10], { parent: { ...parent, head: sha(56) } })).toBe(false);
    expect(await ask([commit(2, [1, 55])], [10], { parent })).toBe(false);
  });

  it("is false when any one step was not recorded", async () => {
    expect(await ask([commit(3, [2, 11]), commit(2, [1, 10])], [11, 10], { made: [sha(3)] })).toBe(false);
  });

  it("is false when the App's login is not a bot's, even if the author is exactly that", async () => {
    expect(await ask([with_((c) => void (c.author = person))], [10], { appLogin: person.login })).toBe(false);
  });

  it("throws when GitHub cannot be read, so the caller spends nothing", async () => {
    const down = { request: async () => ({ status: 502, body: {} }) } as unknown as GitHubHttp;
    await expect(onlyBaseMerges({ http: down, repo: { owner: "acme", name: "widgets" }, branch: BRANCH, from: REFUSED, head: sha(2), appLogin: APP, made: [sha(2)] })).rejects.toThrow("platform_merges_unreadable");
  });
});
