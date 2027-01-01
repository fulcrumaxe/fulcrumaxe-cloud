import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { mainCarries, mainHoldsChange, MAX_PARITY_CALLS } from "../../src/build/planeParity.js";
import type { GitHubHttp } from "../../src/build/githubMergePort.js";

/** Whether both main branches agree on the files a change touches. The fake answers only the repository, `heads/main`, commit list and recursive tree reads of a `plane_parity` client. */
const id = (s: string) => createHash("sha1").update(s).digest("hex");
type Files = Record<string, string>;
/** `history` is main's commits, newest first, by name; `calls` collects what was asked. */
function repository(trees: Record<string, Files>, main: string, over: { truncated?: boolean; history?: string[]; calls?: string[] } = {}): GitHubHttp {
  return {
    request: async ({ method, path, query }: { method: string; path: string; query?: Record<string, string | number> }) => {
      expect(method).toBe("GET");
      const rest = path.replace(/^\/repos\/[^/]+\/[^/]+/, "");
      over.calls?.push(rest);
      if (rest === "/commits") {
        expect(query).toMatchObject({ sha: id(main), per_page: 100 });
        const from = (Number(query!.page) - 1) * 100;
        const all = over.history ?? [];
        // A straight history: each commit's one parent is the next one listed, as GitHub names them.
        return { status: 200, body: all.slice(from, from + 100).map((n, i) => ({ sha: id(n), parents: all[from + i + 1] === undefined ? [] : [{ sha: id(all[from + i + 1]!) }] })) };
      }
      if (rest === "") return { status: 200, body: { default_branch: "main" } };
      if (rest === "/git/ref/heads/main") return { status: 200, body: { object: { sha: id(main) } } };
      const name = Object.keys(trees).find((n) => rest === `/git/trees/${id(n)}`);
      if (name === undefined) return { status: 404, body: {} };
      return { status: 200, body: { truncated: over.truncated ?? false, tree: Object.entries(trees[name]!).map(([p, content]) => ({ path: p, mode: "100644", type: "blob", sha: id(content) })) } };
    },
  } as unknown as GitHubHttp;
}
const base: Files = { "a.ts": "1", "b.ts": "1", "docs/ops/n.md": "1" };
const head: Files = { "a.ts": "item", "b.ts": "1", "docs/ops/n.md": "item" };
const cured = (privateMain: Files, publicMain: Files, over: { truncated?: boolean; overlay?: string[] } = {}) =>
  mainHoldsChange({
    privateHttp: repository({ base, head, mine: privateMain }, "mine", over),
    publicHttp: repository({ theirs: publicMain }, "theirs"),
    pairing: { privateRepo: { owner: "acme", name: "widgets" }, publicRepo: { owner: "acme", name: "widgets-public" }, overlayGlobs: over.overlay ?? ["docs/ops/"] },
    base: id("base"),
    head: id("head"),
  });

describe("mainHoldsChange", () => {
  it("is false while public main has a change to a touched file that private main lacks", async () => {
    expect(await cured(base, { ...base, "a.ts": "public" })).toBe(false);
  });
  it("is true once private main has it, whatever other files still differ", async () => {
    expect(await cured({ ...base, "a.ts": "public", "b.ts": "behind" }, { ...base, "a.ts": "public" })).toBe(true);
  });
  it("is true when public main already has what the change wants", async () => {
    expect(await cured(base, { ...base, "a.ts": "item" })).toBe(true);
  });
  it("counts a file the public side deleted", async () => {
    const { "a.ts": _gone, ...without } = base;
    expect(await cured(base, without)).toBe(false);
    expect(await cured(without, without)).toBe(true);
  });
  it("is false for a tree cut short or an overlay that does not compile", async () => {
    expect(await cured(base, base, { truncated: true })).toBe(false);
    expect(await cured(base, base, { overlay: ["["] })).toBe(false);
  });
});

/** The public change that merged: `after` is the merge commit, `before` its parent and the public commit the change was built on. */
const before: Files = { "a.ts": "1", "b.ts": "1" };
const after: Files = { "a.ts": "item", "b.ts": "1" };
const merged = { state: "closed" as const, merged: true, baseRef: "main", defaultBranch: "main", mergeSha: id("after"), commits: 1 };
type Pull = Awaited<ReturnType<Parameters<typeof mainCarries>[0]["publicPull"]>>;
interface Over { truncated?: boolean; overlay?: string[]; merge?: Files; step?: Files; tip?: string; history?: string[]; calls?: string[] }
/** Public main answers `publicMain`; its history holds the merge commit unless `history` says otherwise. */
const carries = (privateMain: Files, publicMain: Files, over: Over = {}, pr: Pull = merged) =>
  mainCarries({
    publicPull: async () => pr,
    privateHttp: repository({ mine: privateMain }, "mine", over),
    publicHttp: repository({ before, step: over.step ?? before, after: over.merge ?? after, theirs: publicMain }, "theirs", { ...over, history: over.history ?? ["theirs", "after", "before"] }),
    pairing: { privateRepo: { owner: "acme", name: "widgets" }, publicRepo: { owner: "acme", name: "widgets-public" }, overlayGlobs: over.overlay ?? ["docs/ops/"] },
    tip: id(over.tip ?? "before"),
  });

describe("mainCarries", () => {
  it("is false while private main still has the file as it was before the merged change", async () => {
    // The case `mainHoldsChange` answers yes to: public already has what the change wants.
    expect(await carries(before, after)).toBe(false);
  });
  it("is false while the public main that is answered still lacks the merged change, although both sides agree", async () => {
    // GitHub can answer with the older tip for a moment after a merge. The arrival is recorded once and for good, so agreement alone is not enough.
    expect(await carries(before, before, { history: ["theirs", "before"] })).toBe(false);
    // Even where the two sides already agree on the new content: the merge commit is not yet in what was answered.
    expect(await carries(after, after, { history: ["theirs", "before"] })).toBe(false);
  });
  it.each([
    ["the merge commit itself", "after"],
    ["a later commit", "theirs"],
    ["a commit the history does not list", "elsewhere"],
  ])("is judged by the merge commit's parent where the recorded tip is %s", async (_l, tip) => {
    // A person merged while a publish round ran: that tip to the merge commit is no difference at all, or runs backwards.
    expect(await carries(before, after, { tip })).toBe(false);
    expect(await carries(after, after, { tip })).toBe(true);
  });
  it("judges a private commit instead of the default branch where one is given", async () => {
    const judge = (at: string | undefined) => mainCarries({
      publicPull: async () => merged,
      privateHttp: repository({ mine: before, branch: after }, "mine"),
      publicHttp: repository({ before, after, theirs: after }, "theirs", { history: ["theirs", "after", "before"] }),
      pairing: { privateRepo: { owner: "acme", name: "widgets" }, publicRepo: { owner: "acme", name: "widgets-public" }, overlayGlobs: ["docs/ops/"] },
      tip: id("before"),
      ...(at === undefined ? {} : { at }),
    });
    expect(await judge(undefined)).toBe(false);
    expect(await judge(id("branch"))).toBe(true);
    expect(await judge("main")).toBe(false);
  });
  it("asks for every commit of a rebase merge where the tip is behind them", async () => {
    // The merge commit's own change is b.ts alone; a.ts came with the commit before it.
    const step: Files = { ...before, "a.ts": "item" };
    const merge: Files = { ...step, "b.ts": "item" };
    const over = { step, merge, history: ["theirs", "after", "step", "before"] };
    expect(await carries({ ...before, "b.ts": "item" }, merge, over)).toBe(false);
    expect(await carries(merge, merge, over)).toBe(true);
  });
  it.each([["the merge commit itself", "after"], ["not listed", "elsewhere"]])("steps back one parent for each commit of the pull request where the tip is %s", async (_l, tip) => {
    // A rebase merge of two commits, and private main holds only the last one's change.
    const step: Files = { ...before, "a.ts": "item" };
    const merge: Files = { ...step, "b.ts": "item" };
    const over = { tip, step, merge, history: ["theirs", "after", "step", "before"] };
    const two = { ...merged, commits: 2 };
    expect(await carries({ ...before, "b.ts": "item" }, merge, over, two)).toBe(false);
    expect(await carries(merge, merge, over, two)).toBe(true);
  });
  it("reads on until it has found the tip, not only the merge commit", async () => {
    // The merge commit ends the first page and the tip opens the second. One step back would miss a.ts.
    const step: Files = { ...before, "a.ts": "item" };
    const merge: Files = { ...step, "b.ts": "item" };
    const calls: string[] = [];
    const history = [...Array.from({ length: 98 }, (_, i) => `newer-${i}`), "theirs", "after", "step", "before"];
    expect(await carries({ ...before, "b.ts": "item" }, merge, { step, merge, history, calls })).toBe(false);
    expect(calls.filter((c) => c === "/commits")).toHaveLength(2);
  });
  it("is not yet where the walk back runs past what can be read, or the number of commits is not told", async () => {
    const history = [...Array.from({ length: 199 }, (_, i) => `newer-${i}`), "after", "step", "before"];
    const over = { tip: "elsewhere", history };
    expect(await carries(after, after, over, { ...merged, commits: 2 })).toBe(false);
    const { commits: _none, ...untold } = merged;
    expect(await carries(after, after, { tip: "elsewhere" }, untold)).toBe(false);
  });
  it("does not ask for a file a person put back before the merge", async () => {
    // The change first pushed touched e2e.ts too; the merge does not, so private main equals what it was there for good.
    const was: Files = { ...before, "e2e.ts": "1" };
    const real: Files = { ...after, "e2e.ts": "1" };
    const at = (mine: Files) => mainCarries({
      publicPull: async () => merged,
      privateHttp: repository({ mine }, "mine"), publicHttp: repository({ before: was, after: real, theirs: real }, "theirs", { history: ["theirs", "after", "before"] }),
      pairing: { privateRepo: { owner: "acme", name: "widgets" }, publicRepo: { owner: "acme", name: "widgets-public" }, overlayGlobs: ["docs/ops/"] }, tip: id("before"),
    });
    expect(await at(real)).toBe(true);
    expect(await at(was)).toBe(false);
  });
  it("asks for a file a person added before the merge", async () => {
    const merge: Files = { ...after, "c.ts": "person" };
    expect(await carries(after, merge, { merge })).toBe(false);
    expect(await carries(merge, merge, { merge })).toBe(true);
  });
  it("counts the merged content as arrived when public main has changed the file again", async () => {
    const later: Files = { ...after, "a.ts": "later" };
    expect(await carries(after, later)).toBe(true);
    expect(await carries(later, later)).toBe(true);
    expect(await carries(before, later)).toBe(false);
    expect(await carries({ ...before, "a.ts": "something else" }, later)).toBe(false);
  });
  it("is not arrived for a change public main has since taken back, though the two sides agree", async () => {
    expect(await carries(before, before)).toBe(false);
  });
  it("is arrived when the merge changed nothing", async () => {
    expect(await carries(before, before, { merge: before })).toBe(true);
    expect(await carries(before, before, { merge: before, history: ["theirs", "before"] })).toBe(false);
  });
  it("is false for a merged pull request that names no merge commit", async () => {
    const { mergeSha: _none, ...unnamed } = merged;
    expect(await carries(after, after, {}, unnamed)).toBe(false);
  });
  it("finds a merge commit up to 200 commits back, in at most the allowed reads, and gives up beyond", async () => {
    const newer = (n: number) => Array.from({ length: n }, (_, i) => `newer-${i}`);
    const calls: string[] = [];
    expect(await carries(after, { ...after, "b.ts": "newer" }, { history: [...newer(150), "after", "before"], calls })).toBe(true);
    expect(calls.filter((c) => c === "/commits")).toHaveLength(2);
    expect(calls.length).toBeLessThanOrEqual(MAX_PARITY_CALLS);
    expect(await carries(after, after, { history: [...newer(200), "after"] })).toBe(false);
  });
  it("is false unless the public pull request merged into the default branch, however well the two sides agree", async () => {
    // Somebody retargeted it: the item is merged, the public default branch never got the change, and a later change to the same file reached both sides.
    const later: Files = { ...before, "a.ts": "other work" };
    expect(await carries(later, later, {}, { ...merged, baseRef: "another-branch" })).toBe(false);
    expect(await carries(after, after, {}, { ...merged, merged: false })).toBe(false);
    expect(await carries(after, after, {}, { ...merged, state: "open", merged: false })).toBe(false);
    expect(await carries(after, after, {}, null)).toBe(false);
    expect(await carries(after, after, {}, { ...merged, baseRef: "", defaultBranch: "" })).toBe(false);
  });
  it("is true once private main matches public on every touched file, whatever else differs", async () => {
    expect(await carries({ ...after, "b.ts": "behind", "docs/ops/n.md": "private" }, after)).toBe(true);
    // A later change on both sides is still in step.
    expect(await carries({ ...after, "a.ts": "later" }, { ...after, "a.ts": "later" })).toBe(true);
  });
  it("counts a file the merged change deleted", async () => {
    const without = { "b.ts": "1" };
    const gone = (mine: Files) => mainCarries({
      publicPull: async () => merged,
      privateHttp: repository({ mine }, "mine"), publicHttp: repository({ before, after: without, theirs: without }, "theirs", { history: ["theirs", "after", "before"] }),
      pairing: { privateRepo: { owner: "acme", name: "widgets" }, publicRepo: { owner: "acme", name: "widgets-public" }, overlayGlobs: ["docs/ops/"] }, tip: id("before"),
    });
    expect(await gone(before)).toBe(false);
    expect(await gone(without)).toBe(true);
  });
  it("is false for a tree cut short or an overlay that does not compile", async () => {
    expect(await carries(after, after, { truncated: true })).toBe(false);
    expect(await carries(after, after, { overlay: ["["] })).toBe(false);
  });
});
