import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { mainHoldsChange } from "../../src/build/planeParity.js";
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
