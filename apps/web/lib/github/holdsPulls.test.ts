import { describe, expect, it } from "vitest";
import { repoMapCompareAllowed } from "@fx/github";
import { createHoldsPulls } from "./holdsPulls";

/** The fake answers only the calls the real clients allow: the pull request over `read`, the comparison over `repo_map`. */
const repo = { id: "r1", owner: "acme", name: "widgets" };
const PREFIX = "/repos/acme/widgets/";
const [HEAD, A, B, OTHER] = ["a".repeat(40), "b".repeat(40), "c".repeat(40), "d".repeat(40)];

function github(merges: Record<number, string>, bases: Record<string, string | number>) {
  const asked: string[] = [];
  const open = (async (kind: string) => ({
    request: async (req: { method: "GET"; path: string; query?: Record<string, string> }) => {
      const rest = req.path.slice(PREFIX.length);
      asked.push(`${kind} ${rest}`);
      const pull = /^pulls\/(\d+)$/.exec(rest);
      if (kind === "read" && pull) {
        const sha = merges[Number(pull[1])];
        return { status: 200, body: sha === undefined ? { merged: false, merge_commit_sha: OTHER } : { merged: true, merge_commit_sha: sha } };
      }
      if (kind === "repo_map" && repoMapCompareAllowed(req.method, req.path, req.query, undefined, PREFIX)) {
        const answer = bases[rest.slice("compare/".length, "compare/".length + 40)]!;
        return typeof answer === "number" ? { status: answer, body: {} } : { status: 200, body: { merge_base_commit: { sha: answer } } };
      }
      throw new Error("path_refused");
    },
    close: async () => undefined,
  })) as never;
  return { open, asked };
}

describe("whether a head holds the merge commits of the other parts", () => {
  const ask = (g: ReturnType<typeof github>) => createHoldsPulls(g.open)({ repo, head: HEAD, prNumbers: [7, 8] });

  it("is yes only where every merge commit is an ancestor of the head", async () => {
    const all = github({ 7: A, 8: B }, { [A]: A, [B]: B });
    await expect(ask(all)).resolves.toBe(true);
    expect(all.asked).toEqual(["read pulls/7", `repo_map compare/${A}...${HEAD}`, "read pulls/8", `repo_map compare/${B}...${HEAD}`]);
    await expect(ask(github({ 7: A, 8: B }, { [A]: A, [B]: OTHER }))).resolves.toBe(false);
    await expect(ask(github({ 7: A, 8: B }, { [A]: 404 }))).resolves.toBe(false);
  });

  it("is no answer where GitHub fails or does not show the part merged", async () => {
    await expect(ask(github({ 7: A, 8: B }, { [A]: 502 }))).rejects.toThrow("holds_pulls_unreadable");
    await expect(ask(github({ 8: B }, { [B]: B }))).rejects.toThrow("holds_pulls_unreadable");
    await expect(createHoldsPulls(github({}, {}).open)({ repo, head: HEAD, prNumbers: [] })).rejects.toThrow("holds_pulls_bad_input");
  });
});
