/** What the fake GitHub must answer the way the real one does. */
import { describe, expect, it } from "vitest";
import { APP_LOGIN, createFakeGithub } from "./github";
import { createFakeHostedPort } from "./publicRepo";

function world() {
  const github = createFakeGithub();
  const repo = github.addRepo("acme", "widgets", 1, true, { "a.txt": "a\n", "b.txt": "b\n" });
  github.commit(repo, "side", { "a.txt": "side\n" }, "on the side");
  github.commit(repo, "main", { "b.txt": "main\n" }, "on main");
  const merge = () => github.request({ method: "POST", path: "/repos/acme/widgets/merges", body: { base: "side", head: "main" } });
  return { github, repo, merge };
}

describe("the fake GitHub", () => {
  it("answers a merge with the merge commit and both its parents, as real GitHub does", async () => {
    const { github, repo, merge } = world();
    const parents = [github.head(repo, "side"), github.head(repo, "main")];
    const answer = await merge();
    expect(answer.status).toBe(201);
    expect((answer.body as { parents: Array<{ sha: string }> }).parents.map((p) => p.sha)).toEqual(parents);
    github.cleanup();
  });

  // A merge the app asks for through the API: real GitHub names the app's bot as author, web-flow as committer, and signs it.
  it("lists commits newest first, with the app's merges as GitHub writes them", async () => {
    const { github, merge } = world();
    await merge();
    const answer = await github.request({ method: "GET", path: "/repos/acme/widgets/commits", query: { sha: "side" } });
    const [newest, older] = answer.body as Array<{ author: { login: string }; committer: { login: string }; commit: { verification: { verified: boolean } } }>;
    // The login the app is told for itself: real GitHub answers "<the app's slug>[bot]".
    expect([newest!.author.login, newest!.committer.login, newest!.commit.verification.verified]).toEqual([APP_LOGIN, "web-flow", true]);
    expect([older!.author.login, older!.commit.verification.verified]).toEqual(["person", false]);
    github.cleanup();
  });

  // The product refuses a pull request's commit list whose entries lack either name, and the item's job fails.
  it("names an author and a committer on every commit of a pull request", async () => {
    const { github, repo } = world();
    const pull = github.open(repo, { title: "t", body: "", head: "side", base: "main" });
    const answer = await github.request({ method: "GET", path: `/repos/acme/widgets/pulls/${pull.number}/commits` });
    expect((answer.body as Array<{ author: unknown; committer: unknown }>).map((c) => [c.author, c.committer])).toEqual([[{ login: "person" }, { login: "person" }]]);
    github.cleanup();
  });

  it("counts a pull request's own commits, also after it was merged", async () => {
    const { github, repo } = world();
    github.commit(repo, "side", { "a.txt": "again\n" }, "a second commit");
    const pull = github.open(repo, { title: "t", body: "", head: "side", base: "main" });
    const port = createFakeHostedPort(github, "acme/widgets");
    expect((await port.pullRequestBase({ number: pull.number }))!.commits).toBe(2);
    expect((await github.request({ method: "PUT", path: `/repos/acme/widgets/pulls/${pull.number}/merge`, body: { merge_method: "squash" } })).status).toBe(200);
    expect((await port.pullRequestBase({ number: pull.number }))!.commits).toBe(2);
    github.cleanup();
  });

  it("says a person's permission as GitHub does, in its older word and the role's name", async () => {
    const { github, repo } = world();
    repo.collaborators = { keeper: "maintain" };
    const ask = async (login: string) => {
      const answer = await github.request({ method: "GET", path: `/repos/acme/widgets/collaborators/${login}/permission` });
      const body = answer.body as { permission: string; role_name: string };
      return [answer.status, body.permission, body.role_name];
    };
    expect([await ask("acme"), await ask("keeper"), await ask("stranger")]).toEqual([[200, "admin", "admin"], [200, "write", "maintain"], [200, "none", ""]]);
    github.cleanup();
  });

  it("dismisses only a review that can be dismissed, and only with a message", async () => {
    const { github, repo } = world();
    const pull = github.open(repo, { title: "t", body: "", head: "side", base: "main" });
    pull.reviews = [{ id: 1, state: "APPROVED" }, { id: 2, state: "COMMENTED" }];
    const dismiss = async (id: number, body: object) => (await github.request({ method: "PUT", path: `/repos/acme/widgets/pulls/${pull.number}/reviews/${id}/dismissals`, body })).status;
    expect([await dismiss(1, {}), await dismiss(2, { message: "m" }), await dismiss(3, { message: "m" }), await dismiss(1, { message: "m" }), await dismiss(1, { message: "m" })]).toEqual([422, 422, 404, 200, 422]);
    expect(pull.reviews[0]!.state).toBe("DISMISSED");
    github.cleanup();
  });

  it("reads a branch's protection: main's, none for another branch, and no such branch", async () => {
    const { github } = world();
    const read = async (branch: string) => {
      const answer = await github.request({ method: "GET", path: `/repos/acme/widgets/branches/${encodeURIComponent(branch)}/protection` });
      return [answer.status, (answer.body as { message?: string }).message];
    };
    expect([await read("main"), await read("side"), await read("fx/nowhere")]).toEqual([[200, undefined], [404, "Branch not protected"], [404, "Branch not found"]]);
    expect(github.unknown).toEqual([]);
    github.cleanup();
  });

  // Every case of the rehearsal fails on a route that lands here, so a gap in the fake is named instead of read as "GitHub is unavailable".
  it("keeps the name of a route it does not know", async () => {
    const { github } = world();
    const answer = await github.request({ method: "GET", path: "/repos/acme/widgets/releases/latest" });
    expect(answer.status).toBe(404);
    expect(github.unknown).toEqual([expect.stringContaining("GET /repos/acme/widgets/releases/latest")]);
    github.cleanup();
  });
});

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
