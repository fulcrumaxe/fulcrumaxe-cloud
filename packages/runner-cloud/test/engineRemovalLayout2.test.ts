import { describe, expect, it } from "vitest";
import { ENGINE_SECTION_MARKERS, ENGINE_SECTION_MARKERS_V2, stripEngineSection } from "../src/engineMarkedSection.js";
import { buildEngineRemovalPr } from "../src/engineRemovalPr.js";
import { localOnlyGithub, localOnlyViolation } from "../src/localOnlyGithub.js";
import { FakeRepoDataApi } from "./helpers/fakeRepoDataApi.js";

const V1 = ENGINE_SECTION_MARKERS["CLAUDE.md"]!;
const V2 = ENGINE_SECTION_MARKERS_V2["CLAUDE.md"]!;
const GI = ENGINE_SECTION_MARKERS[".gitignore"]!;
const section = (m: { start: string; end: string }, body = "engine text\n"): string => `${m.start}\n${body}${m.end}\n`;
const IN = { owner: "acme", repo: "app", installPr: 7, version: "0.5.0" };
const BRANCH = "fx/engine-remove-0.5.0";
const ENGINE_FILES = Array.from({ length: 1100 }, (_, i) => `.fulcrumaxe/engine/${["fx_engine", "scripts", "hooks", "templates"][i % 4]}/f${i}.txt`);

/** A repo where a layout 2 install added the engine folder, `fx-*` agents and commands, and the cloud's own config, and merged the engine's section into the user's CLAUDE.md and .gitignore. */
function layout2(over: { claude?: string; ignore?: string } = {}) {
  const fake = new FakeRepoDataApi();
  fake.pageSize = 100;
  fake.commit("main", { README: "one", "CLAUDE.md": "# Mine\n", ".gitignore": "dist\n", ".claude/settings.json": "{}\n", ".fulcrumaxe/runner-sandbox.json": "{}\n", "scripts/mine.sh": "mine" });
  const added = { ...Object.fromEntries(ENGINE_FILES.map((p) => [p, p])), ".claude/agents/fx-executor.md": "a", ".claude/commands/fx-update.md": "c", ".fulcrumaxe/roadmap.json": "{}", ".autonomous-team/engine-install.json": "{\"layout\":2}" };
  const merge = fake.commit("main", {
    ...added,
    "CLAUDE.md": over.claude ?? `# Mine\n\n${section(V2)}`,
    ".gitignore": over.ignore ?? `dist\n\n${section(GI, ".env\n")}`,
    ".claude/settings.json": "{\"hooks\":\".fulcrumaxe/engine/hooks/sandbox.py\"}\n",
  });
  fake.merged(7, merge, [
    ...Object.keys(added).map((path) => ({ path, changeType: "ADDED" })),
    ...["CLAUDE.md", ".gitignore", ".claude/settings.json"].map((path) => ({ path, changeType: "MODIFIED" })),
  ]);
  return { fake, github: localOnlyGithub(fake, { exclude: ["A10"], engineRemove: true }) };
}

describe("the removal pull request on a layout 2 install (D#893 NS-C-B4)", () => {
  it("takes the whole .fulcrumaxe/engine/ folder, the fx-* agents and commands, in a chain of commits that each fit the fence, and leaves no engine file behind", async () => {
    const { fake, github } = layout2();
    const out = await buildEngineRemovalPr(github, IN);
    expect(out.outcome).toBe("opened");
    expect(fake.headTree(BRANCH).filter((p) => p.startsWith(".fulcrumaxe/engine"))).toEqual([]);
    expect(fake.headTree(BRANCH)).not.toContain(".claude/agents/fx-executor.md");
    expect(fake.headTree(BRANCH)).not.toContain(".claude/commands/fx-update.md");
    expect(fake.headTree(BRANCH)).not.toContain(".autonomous-team/engine-install.json");
    expect(out.removed).toHaveLength(ENGINE_FILES.length + 3);
    // 1,103 deletions and one edit: three trees of at most 500, three commits, then the ref and the pull request.
    expect(fake.writes.map((c) => c.path.replace("/repos/acme/app/", ""))).toEqual(["git/trees", "git/commits", "git/trees", "git/commits", "git/trees", "git/commits", "git/refs", "pulls"]);
    for (const c of fake.writes.filter((w) => w.path.endsWith("/git/trees"))) expect((c.body as { tree: unknown[] }).tree.length).toBeLessThanOrEqual(500);
    expect(fake.headTree("main").filter((p) => p.startsWith(".fulcrumaxe/engine"))).toHaveLength(ENGINE_FILES.length); // the default branch is untouched
  });

  it("keeps the project's own files: the cloud's config under .fulcrumaxe/ and the user's scripts, even one the install added", async () => {
    const { fake, github } = layout2();
    const out = await buildEngineRemovalPr(github, IN);
    expect(fake.headTree(BRANCH)).toEqual(expect.arrayContaining([".fulcrumaxe/runner-sandbox.json", ".fulcrumaxe/roadmap.json", "scripts/mine.sh", "README"]));
    expect(out.left).toContainEqual({ path: ".fulcrumaxe/roadmap.json", why: "user_file" });
    expect(out.left).toContainEqual({ path: ".claude/settings.json", why: "changed_by_install" });
    expect(fake.pulls.find((p) => p.number === out.prNumber)!.body).toContain("`.fulcrumaxe/roadmap.json` (it is your project's own file, not the engine's, so it is kept)");
  });

  it("takes the layout 2 section out of CLAUDE.md and the block out of .gitignore, and keeps the rest byte for byte", async () => {
    const { fake, github } = layout2();
    const out = await buildEngineRemovalPr(github, IN);
    expect(out.edited).toEqual(["CLAUDE.md", ".gitignore"]);
    expect(fake.text(BRANCH, "CLAUDE.md")).toBe("# Mine\n");
    expect(fake.text(BRANCH, ".gitignore")).toBe("dist\n");
  });

  it("does not take a layout 2 section somebody edited since the install, or one with a missing end marker", async () => {
    const { fake, github } = layout2();
    fake.commit("main", { "CLAUDE.md": `# Mine\n\n${section(V2, "engine text\nmy own rule\n")}` });
    const edited = await buildEngineRemovalPr(github, IN);
    expect(edited.left).toContainEqual({ path: "CLAUDE.md", why: "section_edited" });
    expect(fake.text(BRANCH, "CLAUDE.md")).toContain("my own rule");
    const open = layout2({ claude: `# Mine\n${V2.start}\nhalf\n` });
    const out = await buildEngineRemovalPr(open.github, IN);
    expect(out.left).toContainEqual({ path: "CLAUDE.md", why: "markers_unclear" });
    expect(open.fake.text(BRANCH, "CLAUDE.md")).toContain("half");
  });

  it("a rerun finds its open pull request and opens no second one, however many commits it has", async () => {
    const { fake, github } = layout2();
    const first = await buildEngineRemovalPr(github, IN);
    const again = await buildEngineRemovalPr(github, IN);
    expect(again).toMatchObject({ outcome: "exists", prNumber: first.prNumber });
    expect(fake.pulls.filter((p) => p.head === BRANCH)).toHaveLength(1);
  });
});

describe("stripEngineSection (both layouts' markers)", () => {
  it("takes either layout's CLAUDE.md pair, and .gitignore's pair, and nothing else", () => {
    expect(stripEngineSection("CLAUDE.md", `# Mine\n\n${section(V1)}`)).toEqual({ kind: "removed", text: "# Mine\n" });
    expect(stripEngineSection("CLAUDE.md", `# Mine\n\n${section(V2)}`)).toEqual({ kind: "removed", text: "# Mine\n" });
    expect(stripEngineSection(".gitignore", `dist\n\n${section(GI)}`)).toEqual({ kind: "removed", text: "dist\n" });
    expect(stripEngineSection("CLAUDE.md", "# plain\n")).toEqual({ kind: "absent" });
    // another layout number is not ours to take, and a marker only mentioned in a sentence is no marker
    expect(stripEngineSection("CLAUDE.md", `# Mine\n<!-- FULCRUMAXE:BEGIN v3 -->\nx\n${V2.end}\n`)).toEqual({ kind: "unclear" });
    expect(stripEngineSection("CLAUDE.md", `see ${V2.start} and ${V2.end} here\n`)).toEqual({ kind: "absent" });
  });

  it("is unclear, never a guess, when one file holds both layouts' sections", () => {
    expect(stripEngineSection("CLAUDE.md", `# Mine\n\n${section(V1)}\n${section(V2)}`)).toEqual({ kind: "unclear" });
  });

  it("keeps a section that differs from the installed one", () => {
    const installed = `# Mine\n\n${section(V2)}`;
    expect(stripEngineSection("CLAUDE.md", installed, installed)).toEqual({ kind: "removed", text: "# Mine\n" });
    expect(stripEngineSection("CLAUDE.md", installed.replace("engine text\n", "engine text\nmine\n"), installed)).toEqual({ kind: "edited" });
  });
});

describe("the removal fence on layout 2 paths", () => {
  const R = "/repos/acme/app";
  const S = "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567";
  const del = (path: string) => ({ path, mode: "100644", type: "blob", sha: null });
  const run = (tree: unknown[]) => localOnlyViolation({ method: "POST", path: `${R}/git/trees`, body: { base_tree: S, tree } }, [], { engineRemove: true });

  it("holds deletions under .fulcrumaxe/engine/, up to 500 at a time, and still takes a text edit for CLAUDE.md and .gitignore only", () => {
    expect(run(ENGINE_FILES.slice(0, 500).map(del))).toBeNull();
    expect(run(ENGINE_FILES.slice(0, 501).map(del))).toBe("not_allowlisted");
    expect(run([del(".fulcrumaxe/engine/.venv/lib/x.py"), del(".claude/agents/fx-executor.md")])).toBeNull();
    for (const path of [".fulcrumaxe/engine/VERSION", ".fulcrumaxe/engine/../../x", ".fulcrumaxe/roadmap.json"]) {
      const edit = { path, mode: "100644", type: "blob", content: "x" };
      expect(run([edit]), path).toBe("not_allowlisted");
    }
    expect(run([{ path: "CLAUDE.md", mode: "100644", type: "blob", content: "mine\n" }])).toBeNull();
    // the removal client can still not delete a tree, create a ref off the removal branch or reach the engine folder through the contents API
    expect(run([{ path: ".fulcrumaxe/engine", mode: "040000", type: "tree", sha: null }])).toBe("not_allowlisted");
    expect(localOnlyViolation({ method: "GET", path: `${R}/contents/.fulcrumaxe/engine/VERSION` }, [], { engineRemove: true })).toBe("not_allowlisted");
    expect(localOnlyViolation({ method: "POST", path: `${R}/git/refs`, body: { ref: "refs/heads/fx/engine-remove-0.5.0", sha: S } }, [], { engineRemove: true })).toBeNull();
  });
});
