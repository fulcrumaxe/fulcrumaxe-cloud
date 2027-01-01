import { describe, expect, it } from "vitest";
import { createFakeGithub } from "./github";

/** Checks of the fake GitHub itself, where it once differed from the real one in something the product reads. */
describe("rehearsal: the fake GitHub", () => {
  // The proof of who wrote a file reads each commit's list. A merge of main that also listed the branch's own file made the platform's merge look like somebody's work.
  it("lists a merge commit against its first parent only", async () => {
    const github = createFakeGithub();
    try {
      const repo = github.addRepo("acme", "widgets", 1, true, { "README.md": "widgets\n" });
      github.commit(repo, "work", { "src/mine.ts": "mine\n" }, "mine");
      github.commit(repo, "main", { "src/theirs.ts": "theirs\n" }, "theirs");
      const merged = await github.request({ method: "POST", path: "/repos/acme/widgets/merges", body: { base: "work", head: "main", commit_message: "Bring work up to date" } });
      const { sha } = merged.body as { sha: string };
      const read = await github.request({ method: "GET", path: `/repos/acme/widgets/commits/${sha}` });
      expect((read.body as { files: Array<{ filename: string }> }).files.map((f) => f.filename)).toEqual(["src/theirs.ts"]);
    } finally {
      github.cleanup();
    }
  });
});
