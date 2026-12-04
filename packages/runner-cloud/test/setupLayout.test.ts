import { describe, expect, it } from "vitest";
import { RunnerHttpError } from "../src/http.js";
import { SETUP_INSTALL_DOCUMENTS, localOnlyViolation } from "../src/localOnlyGithub.js";
import { RunPullRequestError, createRunPullRequestPort, type PullRequestRepo, type RepoLayout, type SetupInstallPort } from "../src/runPullRequest.js";
import { layoutClashes, prdBlobId, requireCleanLayout } from "../src/setupLayout.js";
import { FAKE_APP_LOGIN, FakeGithub, openInstallationKinds } from "./helpers/githubFake.js";

/**
 * D#845 C-A1: the layout check before a setup job is issued: which paths clash, the refusals (a clash, an unreadable repository), the port's read of the tree through the fence, and the fence's own entry (A36).
 */
const REPO: PullRequestRepo = { id: "11111111-1111-4111-8111-111111111111", owner: "acme", name: "widgets" };
const PRD = "# Plan\r\n\r\nThe plan.\r\n\r\n";
const PLAN = { roadmap: [{ row_key: "A1" }, { row_key: "B2" }], prd_md: PRD };
const dir = (...names: string[]) => names.map((name) => ({ name, type: "tree" }));
const file = (...names: string[]) => names.map((name) => ({ name, type: "blob" }));
const layout = (over: Partial<RepoLayout> = {}): RepoLayout => ({ empty: false, root: [...dir("src"), ...file("README.md", "package.json")], docs: null, epics: null, team: null, commands: null, ...over });
const port = (answer: () => Promise<RepoLayout>): SetupInstallPort => ({ repoLayout: answer }) as unknown as SetupInstallPort;
const refused = async (p: Promise<unknown>) => ((await p.then(() => null, (e: unknown) => e)) as RunnerHttpError | null);

describe("layoutClashes", () => {
  it("names the engine's overwrite folders at the root, a docs/PRD.md that exists and the epics the plan would write, sorted, each once", () => {
    const got = layoutClashes(layout({ root: [...dir("scripts", "backend", "hooks", "src"), ...file("requirements.txt", "CLAUDE.md", ".mcp.json", ".gitignore")], docs: file("PRD.md", "guide.md"), epics: file("01-A1.md", "02-B2.md", "03-C3.md", "mine.md") }), ["docs/PRD.md", "epics/01-A1.md", "epics/02-B2.md"]);
    expect(got.paths).toEqual(["backend", "docs/PRD.md", "epics/01-A1.md", "epics/02-B2.md", "hooks", "scripts"]);
  });

  it("does not count the root files the installer merges or leaves alone, the folders it merges by marker, or unrelated files in docs and epics", () => {
    const got = layoutClashes(layout({ root: [...file("requirements.txt", "CLAUDE.md", ".mcp.json", ".gitignore", "templates"), ...dir(".claude", ".autonomous-team", "templates", "docs", "epics")], docs: file("guide.md"), epics: file("notes.md") }), ["docs/PRD.md", "epics/01-A1.md"]);
    expect(got).toEqual({ all: 0, paths: [] });
  });

  it("an engine install already there (engine-install.json is a file in .autonomous-team) is an update: the engine folders and the three commands are no clash, the plan's files still are", () => {
    const update = layout({ root: dir("scripts", "backend", "hooks", ".autonomous-team"), team: [{ name: "engine-install.json", type: "blob" }, { name: "project.json", type: "blob" }], commands: file("update.md", "coldstart.md"), docs: [{ name: "PRD.md", type: "blob", oid: "a".repeat(40) }] });
    expect(layoutClashes(update, ["docs/PRD.md"], "b".repeat(40)).paths).toEqual(["docs/PRD.md"]);
    // a folder or a file with another name, a team folder with no install file, or one that is not a file: not an update
    for (const team of [[{ name: "project.json", type: "blob" }], [{ name: "engine-install.json", type: "tree" }], "file" as const, null]) {
      expect(layoutClashes({ ...update, docs: null, team }, []).paths, JSON.stringify(team)).toEqual([".claude/commands/coldstart.md", ".claude/commands/update.md", "backend", "hooks", "scripts"]);
    }
  });

  it("the three commands the installer overwrites clash, by path; the user's own commands do not", () => {
    expect(layoutClashes(layout({ commands: file("update.md", "start-the-day.md", "coldstart.md", "deploy.md") }), []).paths).toEqual([".claude/commands/coldstart.md", ".claude/commands/start-the-day.md", ".claude/commands/update.md"]);
    expect(layoutClashes(layout({ commands: file("deploy.md", "review.md") }), []).all).toBe(0);
  });

  it("a docs/PRD.md that is byte for byte the PRD the install would write is no clash (the same install again); a different one, or a folder of that name, is", () => {
    const same = prdBlobId(PRD);
    const planned = ["docs/PRD.md", "epics/01-A1.md"];
    expect(layoutClashes(layout({ docs: [{ name: "PRD.md", type: "blob", oid: same }] }), planned, same)).toEqual({ all: 0, paths: [] });
    expect(layoutClashes(layout({ docs: [{ name: "PRD.md", type: "blob", oid: "c".repeat(40) }] }), planned, same).paths).toEqual(["docs/PRD.md"]);
    expect(layoutClashes(layout({ docs: [{ name: "PRD.md", type: "tree", oid: same }] }), planned, same).paths).toEqual(["docs/PRD.md"]);
    expect(layoutClashes(layout({ docs: [{ name: "PRD.md", type: "blob", oid: same }] }), planned, null).paths).toEqual(["docs/PRD.md"]);
    // epics keep the existence refusal, whatever they hold
    expect(layoutClashes(layout({ epics: [{ name: "01-A1.md", type: "blob", oid: same }] }), planned, same).paths).toEqual(["epics/01-A1.md"]);
  });

  it("prdBlobId is git's own blob id of the text the runner writes: LF line ends, no trailing blank lines, one final newline", () => {
    // `printf '# Plan\n\nThe plan.\n' | git hash-object --stdin`
    expect(prdBlobId(PRD)).toBe(prdBlobId("# Plan\n\nThe plan."));
    expect(prdBlobId("")).toBe("8b137891791fe96927ad78e64b0aad7bded08bdc");
  });

  it("a docs or epics that is a file (or a link) blocks the plan's files under it", () => {
    expect(layoutClashes(layout({ docs: "file", epics: "file" }), ["docs/PRD.md", "epics/01-A1.md"]).paths).toEqual(["docs", "epics"]);
  });

  it("keeps the refusal when a name is not a plain path, leaving only that name out of the list; caps the list at 50", () => {
    const odd = layoutClashes(layout({ epics: file("01-A1.md") }), ["epics/01-A1.md", "epics/\u0001.md"]);
    expect(odd.paths).toEqual(["epics/01-A1.md"]);
    const planned = Array.from({ length: 80 }, (_, i) => `epics/${String(i + 1).padStart(2, "0")}-K.md`);
    const many = layoutClashes(layout({ epics: file(...planned.map((p) => p.slice(6))) }), planned);
    expect(many.all).toBe(80);
    expect(many.paths).toHaveLength(50);
  });
});

describe("requireCleanLayout", () => {
  it("a clash refuses with 409 layout_collision and the paths beside it", async () => {
    const err = await refused(requireCleanLayout(port(async () => layout({ root: dir("scripts") })), REPO, PLAN));
    expect([err?.status, err?.code, err?.extra]).toEqual([409, "layout_collision", { paths: ["scripts"] }]);
  });

  it("a clean repo, and one with no commit yet, pass", async () => {
    await expect(requireCleanLayout(port(async () => layout()), REPO, PLAN)).resolves.toBeUndefined();
    await expect(requireCleanLayout(port(async () => ({ empty: true, root: [], docs: null, epics: null, team: null, commands: null })), REPO, PLAN)).resolves.toBeUndefined();
  });

  it("every failure to read the repository is 503 repo_tree_unknown, never a pass, and nothing of the failure's text reaches the refusal", async () => {
    for (const fail of [new RunPullRequestError("unavailable", 502), new RunPullRequestError("rejected", 403), new RunPullRequestError("malformed"), new Error("boom: acme/widgets token ghs_secret")]) {
      const err = await refused(requireCleanLayout(port(async () => { throw fail; }), REPO, PLAN));
      expect([err?.status, err?.code, err?.extra]).toEqual([503, "repo_tree_unknown", {}]);
      expect(err?.message).not.toMatch(/acme|secret|boom/);
    }
    const none = await refused(requireCleanLayout(null, REPO, PLAN));
    expect([none?.status, none?.code]).toEqual([503, "repo_tree_unknown"]);
  });
});

describe("the port's repoLayout, through the fence", () => {
  const tree = (names: Array<[string, string]>) => ({ entries: names.map(([name, type]) => ({ name, type })) });
  const rigFor = (body: unknown, status = 200) => {
    const sent: Array<{ method: string; path: string; body: unknown }> = [];
    const p = createRunPullRequestPort({ open: async () => ({ request: async (req) => (sent.push({ method: req.method, path: req.path, body: req.body }), { status, body }) }), appLogin: async () => "fx-app", sleep: async () => undefined });
    return { p, sent };
  };
  const answer = (repository: unknown) => ({ data: { repository } });
  const reason = async (pr: Promise<unknown>) => ((await pr.then(() => null, (e: unknown) => e)) as RunPullRequestError | null)?.reason;

  const OID = "d".repeat(40);
  const docsTree = (names: string[]) => ({ entries: names.map((name) => ({ name, type: "blob", oid: OID })) });
  /** A full answer: every folder the document asks for, each a tree, null (not there) or `{}` (a file). */
  const full = (over: Record<string, unknown> = {}) => ({ defaultBranchRef: { name: "main" }, root: tree([["src", "tree"]]), docs: null, epics: null, team: null, commands: null, ...over });

  it("reads root, docs, epics, .autonomous-team and .claude/commands in one fixed document and returns names and kinds, with ids for docs", async () => {
    const { p, sent } = rigFor(answer(full({ root: tree([["src", "tree"], ["README.md", "blob"]]), docs: docsTree(["PRD.md"]), team: tree([["engine-install.json", "blob"]]), commands: tree([["update.md", "blob"]]) })));
    expect(await p.repoLayout({ repo: REPO })).toEqual({
      empty: false, root: [{ name: "src", type: "tree" }, { name: "README.md", type: "blob" }], docs: [{ name: "PRD.md", type: "blob", oid: OID }], epics: null,
      team: [{ name: "engine-install.json", type: "blob" }], commands: [{ name: "update.md", type: "blob" }],
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ method: "POST", path: "/graphql", body: { query: SETUP_INSTALL_DOCUMENTS.RepoLayout, variables: { owner: "acme", name: "widgets" } } });
  });

  it("a folder name held by a file reads as file; a repository with no default branch ref is empty", async () => {
    const file = await rigFor(answer(full({ docs: {}, epics: {}, team: {}, commands: {} }))).p.repoLayout({ repo: REPO });
    expect([file.docs, file.epics, file.team, file.commands]).toEqual(["file", "file", "file", "file"]);
    expect(await rigFor(answer({ defaultBranchRef: null, root: null, docs: null, epics: null, team: null, commands: null })).p.repoLayout({ repo: REPO })).toEqual({ empty: true, root: [], docs: null, epics: null, team: null, commands: null });
  });

  it("anything unreadable throws: an error in the answer, a status, a root that is not a tree, an entry without a name, a docs file with no id, a missing repository", async () => {
    expect(await reason(rigFor({ errors: [{ type: "FORBIDDEN" }], data: null }).p.repoLayout({ repo: REPO }))).toBe("rejected");
    expect(await reason(rigFor({ errors: [{ type: "RATE_LIMITED" }], data: null }).p.repoLayout({ repo: REPO }))).toBe("unavailable");
    expect(await reason(rigFor({}, 502).p.repoLayout({ repo: REPO }))).toBe("unavailable");
    expect(await reason(rigFor(answer(full({ root: null }))).p.repoLayout({ repo: REPO }))).toBe("malformed");
    expect(await reason(rigFor(answer(full({ root: { entries: [{ type: "blob" }] } }))).p.repoLayout({ repo: REPO }))).toBe("malformed");
    expect(await reason(rigFor(answer(full({ docs: tree([["PRD.md", "blob"]]) }))).p.repoLayout({ repo: REPO }))).toBe("malformed");
    expect(await reason(rigFor(answer(full({ docs: { entries: [{ name: "PRD.md", type: "blob", oid: "nothex" }] } }))).p.repoLayout({ repo: REPO }))).toBe("malformed");
    expect(await reason(rigFor({ data: { repository: null } }).p.repoLayout({ repo: REPO }))).toBe("malformed");
  });

  it("a folder value that is absent, or is not an object, is malformed and never read as 'not there'", async () => {
    for (const key of ["docs", "epics", "team", "commands"]) {
      const without = full();
      delete (without as Record<string, unknown>)[key];
      expect(await reason(rigFor(answer(without)).p.repoLayout({ repo: REPO })), `${key} absent`).toBe("malformed");
      for (const bad of ["x", 5, true, [], [{ name: "a" }]]) expect(await reason(rigFor(answer(full({ [key]: bad }))).p.repoLayout({ repo: REPO })), `${key} ${JSON.stringify(bad)}`).toBe("malformed");
      expect(await reason(rigFor(answer(full({ [key]: { entries: "nope" } }))).p.repoLayout({ repo: REPO })), `${key} entries`).toBe("malformed");
    }
  });

  it("through the check: a malformed folder value refuses as repo_tree_unknown", async () => {
    const live = rigFor(answer({ defaultBranchRef: { name: "main" }, root: tree([]), epics: null, team: null, commands: null })).p;
    const err = await refused(requireCleanLayout(live as unknown as SetupInstallPort, REPO, PLAN));
    expect([err?.status, err?.code]).toEqual([503, "repo_tree_unknown"]);
  });
});

describe("the whole check over the strict GitHub fake (the fence, the document, the answer's shape)", () => {
  function world(files: string[], links: string[] = []) {
    const fake = new FakeGithub();
    const repo = fake.addRepo("acme", "widgets");
    repo.files.push(...files);
    repo.links.push(...links);
    const open = openInstallationKinds(fake);
    const live = createRunPullRequestPort({ open: async (r, purpose) => open(r, purpose), appLogin: async () => FAKE_APP_LOGIN, sleep: async () => undefined });
    return { fake, repo, live };
  }
  it("a repo with its own scripts, a docs/PRD.md and a plan-named epic is refused with exactly those paths; the fake saw one read", async () => {
    const { live } = world(["README.md", "src/index.ts", "scripts/build.sh", "docs/PRD.md", "docs/guide.md", "epics/01-A1.md", "epics/mine.md", ".claude/commands/update.md", ".claude/commands/mine.md"]);
    const err = await refused(requireCleanLayout(live, REPO, PLAN));
    expect([err?.status, err?.code, err?.extra]).toEqual([409, "layout_collision", { paths: [".claude/commands/update.md", "docs/PRD.md", "epics/01-A1.md", "scripts"] }]);
  });
  it("a repo with an earlier engine install proceeds (an update); an identical docs/PRD.md passes and a different one refuses", async () => {
    const files = ["README.md", "scripts/build.sh", "backend/x.py", "hooks/h.py", ".claude/commands/update.md", ".autonomous-team/engine-install.json", "docs/PRD.md"];
    const same = world(files);
    same.repo.contents.set("docs/PRD.md", PLAN.prd_md.replace(/\r\n?/g, "\n").trimEnd() + "\n");
    await expect(requireCleanLayout(same.live, REPO, PLAN)).resolves.toBeUndefined();
    const different = world(files);
    different.repo.contents.set("docs/PRD.md", "# my own\n");
    const err = await refused(requireCleanLayout(different.live, REPO, PLAN));
    expect([err?.code, err?.extra]).toEqual(["layout_collision", { paths: ["docs/PRD.md"] }]);
    // without the install file the same repo is refused for its folders and the command too
    const fresh = world(files.filter((f) => !f.includes("engine-install")));
    fresh.repo.contents.set("docs/PRD.md", PLAN.prd_md.replace(/\r\n?/g, "\n").trimEnd() + "\n");
    expect((await refused(requireCleanLayout(fresh.live, REPO, PLAN)))?.extra).toEqual({ paths: [".claude/commands/update.md", "backend", "hooks", "scripts"] });
  });
  it("a repo of its own files only, passes; a link or file named docs or epics blocks", async () => {
    await expect(requireCleanLayout(world(["README.md", "src/a.ts", "docs/guide.md"]).live, REPO, PLAN)).resolves.toBeUndefined();
    const linked = await refused(requireCleanLayout(world(["README.md"], ["docs"]).live, REPO, PLAN));
    expect([linked?.code, linked?.extra]).toEqual(["layout_collision", { paths: ["docs"] }]);
  });
  it("a repository GitHub cannot find is a refusal, not a pass", async () => {
    const { live } = world(["README.md"]);
    const err = await refused(requireCleanLayout(live, { ...REPO, name: "gone" }, PLAN));
    expect(err?.code).toBe("repo_tree_unknown");
  });
});

describe("A36 RepoLayout on the fence", () => {
  const call = (variables: Record<string, unknown>, query: string = SETUP_INSTALL_DOCUMENTS.RepoLayout) => ({ method: "POST", path: "/graphql", body: { query, variables } });
  it("is allowed on a setupInstall client with exactly owner and name, and on no other", () => {
    expect(localOnlyViolation(call({ owner: "acme", name: "widgets" }), [], { setupInstall: true })).toBeNull();
    for (const bad of [{ owner: "acme" }, { owner: "acme", name: "widgets", extra: 1 }, { owner: "..", name: "widgets" }]) expect(localOnlyViolation(call(bad), [], { setupInstall: true }), JSON.stringify(bad)).toBe("not_allowlisted");
    for (const options of [{}, { setupFinish: true }, { gate1Attest: true }, { engineRemove: true }]) expect(localOnlyViolation(call({ owner: "acme", name: "widgets" }), [], options), JSON.stringify(options)).toBe("not_allowlisted");
  });
  it("takes only the fixed text, and selects names and kinds and nothing of a file", () => {
    expect(localOnlyViolation(call({ owner: "acme", name: "widgets" }, `${SETUP_INSTALL_DOCUMENTS.RepoLayout} `), [], { setupInstall: true })).toBe("not_allowlisted");
    expect(localOnlyViolation(call({ owner: "acme", name: "widgets" }, SETUP_INSTALL_DOCUMENTS.RepoLayout.replace("name type", "name type object { ... on Blob { text } }")), [], { setupInstall: true })).toBe("not_allowlisted");
    for (const word of ["text", "message", "author", "blob {", "history", "patch", "byteSize"]) expect(SETUP_INSTALL_DOCUMENTS.RepoLayout, word).not.toContain(word);
    // the object id is selected for the files of docs and nowhere else
    expect(SETUP_INSTALL_DOCUMENTS.RepoLayout.match(/oid/g)).toHaveLength(1);
    expect(SETUP_INSTALL_DOCUMENTS.RepoLayout).toMatch(/docs: object\(expression: "HEAD:docs"\) \{[^\n]*name type oid/);
  });
});
