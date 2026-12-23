import { repoMapCompareAllowed } from "@fx/github";
import { describe, expect, it } from "vitest";
import { createDefaultHoldsParent } from "./defaultHoldsParent";

/** Whether the private default branch holds a merged parent yet. The fake answers only the calls the real `repo_map` client allows. */
const repo = { id: "r1", owner: "acme", name: "widgets" };
const PREFIX = "/repos/acme/widgets/";
const [TIP, PARENT, FORK] = ["a".repeat(40), "b".repeat(40), "c".repeat(40)];
const blob = (path: string, n: number) => ({ path, mode: "100644", type: "blob", sha: String(n).repeat(40) });

function github(trees: Record<string, unknown[]>, over: { truncated?: boolean } = {}) {
  return (async (kind: string) => ({
    request: async (req: { method: "GET"; path: string; query?: Record<string, string> }) => {
      const rest = req.path.slice(PREFIX.length);
      if (kind !== "repo_map") throw new Error("kind_refused");
      if (repoMapCompareAllowed(req.method, req.path, req.query, undefined, PREFIX)) return { status: 200, body: { merge_base_commit: { sha: FORK } } };
      if (req.method !== "GET" || !(req.path === PREFIX.slice(0, -1) || /^git\/(trees|blobs)\/[0-9a-f]{40}$/.test(rest) || /^git\/ref\/heads\/[A-Za-z0-9._/-]{1,200}$/.test(rest))) throw new Error("path_refused");
      if (req.path === PREFIX.slice(0, -1)) return { status: 200, body: { default_branch: "main" } };
      if (rest === "git/ref/heads/main") return { status: 200, body: { object: { sha: TIP } } };
      return { status: 200, body: { truncated: over.truncated ?? false, tree: trees[rest.slice("git/trees/".length)] } };
    },
  })) as never;
}
const before = [blob("a.ts", 1), blob("b.ts", 1)];
const parent = [blob("a.ts", 2), blob("b.ts", 1), blob("new.ts", 3)];
const held = (now: unknown[], over = {}) => createDefaultHoldsParent(github({ [FORK]: before, [PARENT]: parent, [TIP]: now }, over))({ repo, parentHead: PARENT });

describe("createDefaultHoldsParent", () => {
  it("is false while the default branch has not taken the parent in", async () => {
    expect(await held(before)).toBe(false);
  });
  it("is false while it has changed only some of the parent's files", async () => {
    expect(await held([blob("a.ts", 4), blob("b.ts", 1)])).toBe(false);
  });
  it("is true once every file the parent changed is changed there, corrected content included", async () => {
    expect(await held([blob("a.ts", 5), blob("b.ts", 9), blob("new.ts", 6)])).toBe(true);
  });
  it("throws for a tree GitHub cut short, so the caller waits", async () => {
    await expect(held(parent, { truncated: true })).rejects.toThrow("holds_parent_unreadable");
  });
});
