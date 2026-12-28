import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { mainCarries, mainHoldsChange } from "../../src/build/planeParity.js";
import type { GitHubHttp } from "../../src/build/githubMergePort.js";

/** Whether both main branches agree on the files a change touches. The fake answers only the repository, `heads/main` and recursive tree reads of a `plane_parity` client. */
const id = (s: string) => createHash("sha1").update(s).digest("hex");
type Files = Record<string, string>;
function repository(trees: Record<string, Files>, main: string, over: { truncated?: boolean } = {}): GitHubHttp {
  return {
    request: async ({ method, path }: { method: string; path: string }) => {
      expect(method).toBe("GET");
      const rest = path.replace(/^\/repos\/[^/]+\/[^/]+/, "");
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

/** The public change that merged: `before` to `after`, both public commits. */
const before: Files = { "a.ts": "1", "b.ts": "1" };
const after: Files = { "a.ts": "item", "b.ts": "1" };
const merged = { state: "closed" as const, merged: true, baseRef: "main", defaultBranch: "main" };
const carries = (privateMain: Files, publicMain: Files, over: { truncated?: boolean; overlay?: string[] } = {}, pr: Awaited<ReturnType<Parameters<typeof mainCarries>[0]["publicPull"]>> = merged) =>
  mainCarries({
    publicPull: async () => pr,
    privateHttp: repository({ mine: privateMain }, "mine", over),
    publicHttp: repository({ before, after, theirs: publicMain }, "theirs"),
    pairing: { privateRepo: { owner: "acme", name: "widgets" }, publicRepo: { owner: "acme", name: "widgets-public" }, overlayGlobs: over.overlay ?? ["docs/ops/"] },
    tip: id("before"),
    head: id("after"),
  });

describe("mainCarries", () => {
  it("is false while private main still has the file as it was before the merged change", async () => {
    // The case `mainHoldsChange` answers yes to: public already has what the change wants.
    expect(await carries(before, after)).toBe(false);
  });
  it("is false while the public main that is answered still lacks the merged change, although both sides agree", async () => {
    // GitHub can answer with the older tip for a moment after a merge. The arrival is recorded once and for good, so agreement alone is not enough.
    expect(await carries(before, before)).toBe(false);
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
      privateHttp: repository({ mine }, "mine"), publicHttp: repository({ before, after: without, theirs: without }, "theirs"),
      pairing: { privateRepo: { owner: "acme", name: "widgets" }, publicRepo: { owner: "acme", name: "widgets-public" }, overlayGlobs: ["docs/ops/"] }, tip: id("before"), head: id("after"),
    });
    expect(await gone(before)).toBe(false);
    expect(await gone(without)).toBe(true);
  });
  it("is false for a tree cut short or an overlay that does not compile", async () => {
    expect(await carries(after, after, { truncated: true })).toBe(false);
    expect(await carries(after, after, { overlay: ["["] })).toBe(false);
  });
});
