import { PLAN_CASE_NEW_PRD, PLAN_PATH_CASES, gitBlobId } from "@fulcrumaxe/runner-protocol";
import { describe, expect, it } from "vitest";
import { RunnerHttpError } from "../src/http.js";
import { SETUP_INSTALL_DOCUMENTS, localOnlyViolation } from "../src/localOnlyGithub.js";
import { RunPullRequestError, createRunPullRequestPort, type PullRequestRepo, type RepoLayout, type SetupInstallPort } from "../src/runPullRequest.js";
import { isEngineUpdate, layoutClashes, prdBlobId, requireCleanLayout } from "../src/setupLayout.js";
import { FAKE_APP_LOGIN, FakeGithub, openInstallationKinds } from "./helpers/githubFake.js";

/**
 * D#845 C-A1: the layout check before a setup job is issued: which paths clash, the refusals (a clash, an unreadable repository), the port's read of the tree through the fence, and the fence's own entry (A36).
 */
const REPO: PullRequestRepo = { id: "11111111-1111-4111-8111-111111111111", owner: "acme", name: "widgets" };
const PRD = "# Plan\r\n\r\nThe plan.\r\n\r\n";
const PLAN = { roadmap: [{ row_key: "A1" }, { row_key: "B2" }], prd_md: PRD };
const dir = (...names: string[]) => names.map((name) => ({ name, type: "tree", mode: 0o040000 }));
const file = (...names: string[]) => names.map((name) => ({ name, type: "blob", mode: 0o100644 }));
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
    expect(got).toMatchObject({ all: 0, paths: [] });
  });

  it("an engine install already there (engine-install.json is a file in .autonomous-team) is an update: the engine folders and the three commands are no clash, the plan's files still are", () => {
    const update = layout({ root: dir("scripts", "backend", "hooks", ".autonomous-team"), team: [{ name: "engine-install.json", type: "blob", mode: 33188 }, { name: "project.json", type: "blob", mode: 33188 }], commands: file("update.md", "coldstart.md"), docs: [{ name: "PRD.md", type: "blob", mode: 33188, oid: "a".repeat(40) }] });
    expect(layoutClashes(update, ["docs/PRD.md"], "b".repeat(40)).paths).toEqual(["docs/PRD.md"]);
    // a folder or a file with another name, a team folder with no install file, or one that is not a file: not an update
    for (const team of [[{ name: "project.json", type: "blob", mode: 33188 }], [{ name: "engine-install.json", type: "tree", mode: 16384 }], "file" as const, null]) {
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
    expect(layoutClashes(layout({ docs: [{ name: "PRD.md", type: "blob", mode: 33188, oid: same }] }), planned, same)).toMatchObject({ all: 0, paths: [] });
    expect(layoutClashes(layout({ docs: [{ name: "PRD.md", type: "blob", mode: 33188, oid: "c".repeat(40) }] }), planned, same).paths).toEqual(["docs/PRD.md"]);
    expect(layoutClashes(layout({ docs: [{ name: "PRD.md", type: "tree", mode: 16384, oid: same }] }), planned, same).paths).toEqual(["docs/PRD.md"]);
    expect(layoutClashes(layout({ docs: [{ name: "PRD.md", type: "blob", mode: 33188, oid: same }] }), planned, null).paths).toEqual(["docs/PRD.md"]);
    // epics keep the existence refusal, whatever they hold
    expect(layoutClashes(layout({ epics: [{ name: "01-A1.md", type: "blob", mode: 33188, oid: same }] }), planned, same).paths).toEqual(["epics/01-A1.md"]);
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
    expect([err?.status, err?.code, err?.extra?.["paths"]]).toEqual([409, "layout_collision", ["scripts"]]);
  });

  it("a clean repo, and one with no commit yet, pass", async () => {
    await expect(requireCleanLayout(port(async () => layout()), REPO, PLAN)).resolves.toMatchObject({ all: 0 });
    await expect(requireCleanLayout(port(async () => ({ empty: true, root: [], docs: null, epics: null, team: null, commands: null })), REPO, PLAN)).resolves.toMatchObject({ all: 0 });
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
  const tree = (names: Array<[string, string]>) => ({ entries: names.map(([name, type]) => ({ name, type, mode: type === "tree" ? 16384 : 33188 })) });
  const rigFor = (body: unknown, status = 200) => {
    const sent: Array<{ method: string; path: string; body: unknown }> = [];
    const p = createRunPullRequestPort({ open: async () => ({ request: async (req) => (sent.push({ method: req.method, path: req.path, body: req.body }), { status, body }) }), appLogin: async () => "fx-app", sleep: async () => undefined });
    return { p, sent };
  };
  const answer = (repository: unknown) => ({ data: { repository } });
  const reason = async (pr: Promise<unknown>) => ((await pr.then(() => null, (e: unknown) => e)) as RunPullRequestError | null)?.reason;

  const OID = "d".repeat(40);
  const docsTree = (names: string[]) => ({ entries: names.map((name) => ({ name, type: "blob", mode: 33188, oid: OID })) });
  /** A full answer: every folder the document asks for, each a tree, null (not there) or `{}` (a file). */
  const full = (over: Record<string, unknown> = {}) => ({ defaultBranchRef: { name: "main" }, root: tree([["src", "tree"]]), docs: null, epics: null, team: null, commands: null, ...over });

  it("reads root, docs, epics, .autonomous-team and .claude/commands in one fixed document and returns names and kinds, with ids for docs", async () => {
    const { p, sent } = rigFor(answer(full({ root: tree([["src", "tree"], ["README.md", "blob"]]), docs: docsTree(["PRD.md"]), team: tree([["engine-install.json", "blob"]]), commands: tree([["update.md", "blob"]]) })));
    expect(await p.repoLayout({ repo: REPO })).toEqual({
      empty: false, root: [{ name: "src", type: "tree", mode: 16384 }, { name: "README.md", type: "blob", mode: 33188 }], docs: [{ name: "PRD.md", type: "blob", mode: 33188, oid: OID }], epics: null,
      team: [{ name: "engine-install.json", type: "blob", mode: 33188 }], commands: [{ name: "update.md", type: "blob", mode: 33188 }],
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
    expect(await reason(rigFor(answer(full({ root: { entries: [{ type: "blob", mode: 33188 }] } }))).p.repoLayout({ repo: REPO }))).toBe("malformed");
    expect(await reason(rigFor(answer(full({ docs: tree([["PRD.md", "blob"]]) }))).p.repoLayout({ repo: REPO }))).toBe("malformed");
    expect(await reason(rigFor(answer(full({ docs: { entries: [{ name: "PRD.md", type: "blob", mode: 33188, oid: "nothex" }] } }))).p.repoLayout({ repo: REPO }))).toBe("malformed");
    expect(await reason(rigFor({ data: { repository: null } }).p.repoLayout({ repo: REPO }))).toBe("malformed");
    // the file mode is part of the answer: without it (or not an integer) a link could pass for a file
    expect(await reason(rigFor(answer(full({ root: { entries: [{ name: "a", type: "blob" }] } }))).p.repoLayout({ repo: REPO }))).toBe("malformed");
    expect(await reason(rigFor(answer(full({ team: { entries: [{ name: "engine-install.json", type: "blob", mode: "100644" }] } }))).p.repoLayout({ repo: REPO }))).toBe("malformed");
    expect(await reason(rigFor(answer(full({ docs: { entries: [{ name: "PRD.md", type: "blob", oid: OID }] } }))).p.repoLayout({ repo: REPO }))).toBe("malformed");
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
    expect([err?.status, err?.code, err?.extra?.["paths"]]).toEqual([409, "layout_collision", [".claude/commands/update.md", "docs/PRD.md", "epics/01-A1.md", "scripts"]]);
  });
  it("a repo with an earlier engine install proceeds (an update); an identical docs/PRD.md passes and a different one refuses", async () => {
    const files = ["README.md", "scripts/build.sh", "backend/x.py", "hooks/h.py", ".claude/commands/update.md", ".autonomous-team/engine-install.json", "docs/PRD.md"];
    const same = world(files);
    same.repo.contents.set("docs/PRD.md", PLAN.prd_md.replace(/\r\n?/g, "\n").trimEnd() + "\n");
    await expect(requireCleanLayout(same.live, REPO, PLAN)).resolves.toMatchObject({ all: 0 });
    const different = world(files);
    different.repo.contents.set("docs/PRD.md", "# my own\n");
    const err = await refused(requireCleanLayout(different.live, REPO, PLAN));
    expect([err?.code, err?.extra?.["paths"]]).toEqual(["layout_collision", ["docs/PRD.md"]]);
    // without the install file the same repo is refused for its folders and the command too
    const fresh = world(files.filter((f) => !f.includes("engine-install")));
    fresh.repo.contents.set("docs/PRD.md", PLAN.prd_md.replace(/\r\n?/g, "\n").trimEnd() + "\n");
    expect((await refused(requireCleanLayout(fresh.live, REPO, PLAN)))?.extra?.["paths"]).toEqual([".claude/commands/update.md", "backend", "hooks", "scripts"]);
  });
  it("a repo of its own files only, passes; a link or file named docs or epics blocks", async () => {
    await expect(requireCleanLayout(world(["README.md", "src/a.ts", "docs/guide.md"]).live, REPO, PLAN)).resolves.toMatchObject({ all: 0 });
    const linked = await refused(requireCleanLayout(world(["README.md"], ["docs"]).live, REPO, PLAN));
    expect([linked?.code, linked?.extra?.["paths"]]).toEqual(["layout_collision", ["docs"]]);
  });
  it("a symlink is a blob to GraphQL: a link at a plan path is a clash, and a link named like the marker is no marker (as in finalize)", async () => {
    const link = world(["README.md", "src/a.ts"], ["docs/PRD.md"]);
    const err = await refused(requireCleanLayout(link.live, REPO, PLAN));
    expect([err?.code, err?.extra?.["paths"]]).toEqual(["layout_collision", ["docs/PRD.md"]]);
    // a linked marker: the engine's folders and commands count as clashes again, and the PRD is not "ours"
    const files = ["README.md", "scripts/build.sh", "docs/PRD.md"];
    const noMarker = world(files, [".autonomous-team/engine-install.json"]);
    noMarker.repo.contents.set("docs/PRD.md", "# old\n");
    const refusal = await refused(requireCleanLayout(noMarker.live, REPO, PLAN));
    expect(refusal?.extra?.["paths"]).toEqual(["docs/PRD.md", "scripts"]);
    expect(await noMarker.live.repoLayout({ repo: REPO })).toMatchObject({ team: [{ name: "engine-install.json", type: "blob", mode: 0o120000 }] });
  });
  it("an executable regular file (100755) is a file, and a link or a submodule entry is not, in isEngineUpdate and in the plan paths", () => {
    const entry = (mode: number, type = "blob") => [{ name: "engine-install.json", type, mode }];
    expect([0o100644, 0o100755, 0o120000, 0o160000].map((m) => isEngineUpdate({ team: entry(m, m === 0o160000 ? "commit" : "blob") }))).toEqual([true, true, false, false]);
    expect(isEngineUpdate({ team: [{ name: "engine-install.json", type: "blob" }] })).toBe(false);
    const docs = (mode: number) => layout({ docs: [{ name: "PRD.md", type: "blob", mode, oid: "c".repeat(40) }] });
    expect(layoutClashes(docs(0o100755), ["docs/PRD.md"], "c".repeat(40)).all).toBe(0);
    expect(layoutClashes(docs(0o120000), ["docs/PRD.md"], "c".repeat(40)).groups.foreign).toEqual(["docs/PRD.md"]);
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
    expect(SETUP_INSTALL_DOCUMENTS.RepoLayout.match(/oid/g)).toHaveLength(2);
    expect(SETUP_INSTALL_DOCUMENTS.RepoLayout).toMatch(/docs: object\(expression: "HEAD:docs"\) \{[^\n]*name type mode oid/);
  });
});

describe("the shared plan path table (bug 7): the cloud's check answers the class the table says", () => {
  const folderOf = (path: string): "docs" | "epics" => (path.startsWith("docs/") ? "docs" : "epics");
  for (const c of PLAN_PATH_CASES) {
    it(c.name, () => {
      const folder = folderOf(c.path);
      const entry = c.existing.kind === "none" ? [] : c.existing.kind === "folder" ? [{ name: c.path.slice(folder.length + 1), type: "tree", mode: 0o040000 }] : c.existing.kind === "symlink" ? [{ name: c.path.slice(folder.length + 1), type: "blob", mode: 0o120000, oid: gitBlobId("link") }] : [{ name: c.path.slice(folder.length + 1), type: "blob", mode: 0o100644, oid: gitBlobId(c.existing.content) }];
      const recorded = c.marker.kind === "ids" ? { [c.marker.at ?? c.path]: `git:${gitBlobId(c.marker.content)}` } : {};
      const held = { docs: null as RepoLayout["docs"], epics: null as RepoLayout["epics"], [folder]: entry.length === 0 ? null : entry };
      const got = layoutClashes(layout({ ...held, ...(c.marker.kind === "none" ? {} : { team: [{ name: "engine-install.json", type: "blob", mode: c.marker.kind === "symlink" ? 0o120000 : 0o100644 }] }) }), [c.path], gitBlobId(PLAN_CASE_NEW_PRD), recorded);
      const cls = got.groups.ours_edited.includes(c.path) ? "ours_edited" : got.groups.no_hash.includes(c.path) ? "no_hash" : got.groups.foreign.includes(c.path) ? "foreign" : got.replaced.includes(c.path) ? "ours_unchanged" : null;
      // no clash and nothing replaced is `absent` or `same` (the check does not tell the two apart: neither writes anything the person must move)
      expect(cls ?? (c.expected === "absent" || c.expected === "same" ? c.expected : "clean")).toBe(c.expected);
      expect(got.all > 0).toBe(c.expected === "ours_edited" || c.expected === "no_hash" || c.expected === "foreign");
    });
  }

  it("groups, replaced and the marker: each clashing path is in one group, the list is cut with the count kept, and S2 reports the files it replaces", () => {
    const update = { team: [{ name: "engine-install.json", type: "blob", mode: 33188 }] };
    const planned = ["docs/PRD.md", "epics/01-A1.md", "epics/02-B2.md", "epics/03-C3.md"];
    const got = layoutClashes(layout({ ...update, docs: [{ name: "PRD.md", type: "blob", mode: 33188, oid: gitBlobId("a") }], epics: [{ name: "01-A1.md", type: "blob", mode: 33188, oid: gitBlobId("b") }, { name: "02-B2.md", type: "blob", mode: 33188, oid: gitBlobId("c") }, { name: "03-C3.md", type: "blob", mode: 33188, oid: gitBlobId("d") }] }), planned, null, { "epics/01-A1.md": `git:${gitBlobId("b")}`, "epics/02-B2.md": `git:${gitBlobId("changed")}` });
    expect(got.marker).toBe(true);
    expect(got.replaced).toEqual(["epics/01-A1.md"]);
    expect(got.groups).toEqual({ ours_edited: ["epics/02-B2.md"], no_hash: ["docs/PRD.md", "epics/03-C3.md"], foreign: [] });
    expect(got.paths).toEqual(["docs/PRD.md", "epics/02-B2.md", "epics/03-C3.md"]);
    expect(got.all).toBe(3);
    const planned2 = Array.from({ length: 60 }, (_, i) => `epics/${String(i + 1).padStart(2, "0")}-K.md`);
    const cut = layoutClashes(layout({ ...update, epics: file(...planned2.map((p) => p.slice(6))) }), planned2);
    expect(cut.all).toBe(60);
    expect(cut.paths).toHaveLength(50);
    expect(cut.groups.no_hash).toHaveLength(50);
  });
});

describe("requireCleanLayout and the manifest's plan_files over the strict GitHub fake (bug 7)", () => {
  const PRD_NEW = PLAN.prd_md.replace(/\r\n?/g, "\n").trimEnd() + "\n";
  const files = ["README.md", ".autonomous-team/engine-install.json", "docs/PRD.md", "epics/01-A1.md"];
  function placed(manifest: string | null, contents: Record<string, string>) {
    const fake = new FakeGithub();
    const repo = fake.addRepo("acme", "widgets");
    repo.files.push(...files.filter((f) => manifest !== null || !f.includes("engine-install")));
    if (manifest !== null) repo.contents.set(".autonomous-team/engine-install.json", manifest);
    for (const [p, c] of Object.entries(contents)) repo.contents.set(p, c);
    const open = openInstallationKinds(fake);
    return createRunPullRequestPort({ open: async (r, purpose) => open(r, purpose), appLogin: async () => FAKE_APP_LOGIN, sleep: async () => undefined });
  }
  const ids = (m: Record<string, string>) => JSON.stringify({ engine_commit: "a".repeat(40), plan_files: Object.fromEntries(Object.entries(m).map(([p, c]) => [p, `git:${gitBlobId(c)}`])) });

  it("S2: the manifest's ids match the files: no clash, and both are reported as replaced", async () => {
    const live = placed(ids({ "docs/PRD.md": "old prd\n", "epics/01-A1.md": "old epic\n" }), { "docs/PRD.md": "old prd\n", "epics/01-A1.md": "old epic\n" });
    const got = await requireCleanLayout(live, REPO, PLAN);
    expect([got.all, got.replaced, got.marker]).toEqual([0, ["docs/PRD.md", "epics/01-A1.md"], true]);
  });
  it("S3: one epic edited since it was written: 409 naming that path in the edited group only", async () => {
    const live = placed(ids({ "docs/PRD.md": "old prd\n", "epics/01-A1.md": "old epic\n" }), { "docs/PRD.md": "old prd\n", "epics/01-A1.md": "edited by a person\n" });
    const err = await refused(requireCleanLayout(live, REPO, PLAN));
    expect([err?.status, err?.code]).toEqual([409, "layout_collision"]);
    expect(err?.extra).toEqual({ paths: ["epics/01-A1.md"], groups: { ours_edited: ["epics/01-A1.md"], no_hash: [], foreign: [] }, engine_present: true, all: 1 });
    expect(JSON.stringify(err?.extra)).not.toMatch(/[0-9a-f]{40}|git:/);
  });
  it("S4: a foreign docs/PRD.md and no marker: 409 foreign, engine_present false", async () => {
    const live = placed(null, { "docs/PRD.md": "mine\n" });
    const err = await refused(requireCleanLayout(live, REPO, PLAN));
    expect(err?.extra).toMatchObject({ paths: ["docs/PRD.md", "epics/01-A1.md"], groups: { foreign: ["docs/PRD.md", "epics/01-A1.md"] }, engine_present: false });
  });
  it("S6: a marker with no plan_files (an old install), a different PRD: 409 no_hash", async () => {
    for (const manifest of [JSON.stringify({ engine_commit: "a".repeat(40) }), "{}", "not json", JSON.stringify({ plan_files: { "docs/PRD.md": "sha1:nope" } })]) {
      const live = placed(manifest, { "docs/PRD.md": "old prd\n", "epics/01-A1.md": "old epic\n" });
      const err = await refused(requireCleanLayout(live, REPO, PLAN));
      expect(err?.extra, manifest).toMatchObject({ groups: { ours_edited: [], no_hash: ["docs/PRD.md", "epics/01-A1.md"], foreign: [] }, engine_present: true });
    }
  });
  it("same: the PRD is the new plan's: no clash even with an old marker (an epic is judged by its recorded id alone: the cloud holds no engine template to render it)", async () => {
    const live = placed("{}", { "docs/PRD.md": PRD_NEW });
    const err = await refused(requireCleanLayout(live, REPO, { roadmap: [{ row_key: "A1" }], prd_md: PLAN.prd_md }));
    expect(err?.extra).toMatchObject({ groups: { no_hash: ["epics/01-A1.md"] } });
    expect((err?.extra?.["paths"] as string[]).includes("docs/PRD.md")).toBe(false);
  });
  it("an oversize or cut manifest is an old marker, never a pass; a GitHub that cannot be asked for it is 503", async () => {
    const big = JSON.stringify({ pad: "x".repeat(70_000), plan_files: { "docs/PRD.md": `git:${gitBlobId("old prd\n")}` } });
    const err = await refused(requireCleanLayout(placed(big, { "docs/PRD.md": "old prd\n", "epics/01-A1.md": "e\n" }), REPO, PLAN));
    expect(err?.extra).toMatchObject({ groups: { no_hash: ["docs/PRD.md", "epics/01-A1.md"] } });
    const broken = { repoLayout: async () => layout({ team: [{ name: "engine-install.json", type: "blob", mode: 33188 }] }), engineInstallPlanFiles: async () => { throw new RunPullRequestError("unavailable", 502); } } as unknown as SetupInstallPort;
    const down = await refused(requireCleanLayout(broken, REPO, PLAN));
    expect([down?.status, down?.code]).toEqual([503, "repo_tree_unknown"]);
  });
});
