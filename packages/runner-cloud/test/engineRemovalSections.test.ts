import { describe, expect, it } from "vitest";
import { ENGINE_SECTION_MARKERS, stripMarkedSection } from "../src/engineMarkedSection.js";
import { buildEngineRemovalPr } from "../src/engineRemovalPr.js";
import { localOnlyGithub } from "../src/localOnlyGithub.js";
import { ENGINE_SECTION_CORPUS } from "./helpers/engineSectionCorpus.js";
import { FakeRepoDataApi } from "./helpers/fakeRepoDataApi.js";

const MD = ENGINE_SECTION_MARKERS["CLAUDE.md"]!;
const GI = ENGINE_SECTION_MARKERS[".gitignore"]!;
const section = (m: { start: string; end: string }, body = "engine text\nmore\n"): string => `${m.start}\n${body}${m.end}\n`;
const IN = { owner: "acme", repo: "app", installPr: 7, version: "1.2.3" };
const BRANCH = "fx/engine-remove-1.2.3";

describe("stripMarkedSection (D#845 C-A2)", () => {
  it("takes the section and the one blank line before it, and keeps the rest byte for byte", () => {
    const mine = "# My project\n\nSome rules.\n";
    expect(stripMarkedSection(`${mine}\n${section(MD)}`, MD.start, MD.end)).toEqual({ kind: "removed", text: mine });
    expect(stripMarkedSection(`${section(MD)}tail without newline`, MD.start, MD.end)).toEqual({ kind: "removed", text: "tail without newline" });
    expect(stripMarkedSection(`a\r\n\r\n${MD.start}\r\nx\r\n${MD.end}\r\nb\r\n`, MD.start, MD.end)).toEqual({ kind: "removed", text: "a\r\nb\r\n" });
    expect(stripMarkedSection(`one\n\n\n${section(MD)}two\n`, MD.start, MD.end)).toEqual({ kind: "removed", text: "one\n\ntwo\n" });
  });

  it("finds nothing when there is no marker, or the marker is only mentioned", () => {
    expect(stripMarkedSection("plain\n", MD.start, MD.end)).toEqual({ kind: "absent" });
    expect(stripMarkedSection("", MD.start, MD.end)).toEqual({ kind: "absent" });
    expect(stripMarkedSection(`see ${MD.start} and ${MD.end} in a sentence\n  ${MD.start}\n`, MD.start, MD.end)).toEqual({ kind: "absent" });
    expect(stripMarkedSection(`\`\`\`\n${section(MD)}\`\`\`\n`, MD.start, MD.end)).toEqual({ kind: "absent" }); // inside a code fence
  });

  it("is unclear, never a guess, for a missing, doubled or reversed marker", () => {
    for (const text of [`${MD.start}\nx\n`, `x\n${MD.end}\n`, `${section(MD)}${section(MD)}`, `${MD.end}\nx\n${MD.start}\n`, `${MD.start}\n${MD.start}\n${MD.end}\n`]) {
      expect(stripMarkedSection(text, MD.start, MD.end), text).toEqual({ kind: "unclear" });
    }
  });

  it("matches the engine's block_remove on every case of the recorded corpus (line ends, blank lines, BOM, fences, CRLF, no final newline)", () => {
    expect(Object.keys(ENGINE_SECTION_CORPUS).length).toBeGreaterThanOrEqual(40);
    for (const [name, c] of Object.entries(ENGINE_SECTION_CORPUS)) expect(stripMarkedSection(c.input, MD.start, MD.end), name).toEqual(c.expected);
  });

  it("keeps a section that differs from the installed one, and takes one that is byte-equal", () => {
    const installed = `# Mine\n\n${section(MD)}`;
    expect(stripMarkedSection(installed, MD.start, MD.end, installed)).toEqual({ kind: "removed", text: "# Mine\n" });
    expect(stripMarkedSection(installed.replace("more\n", "more\nmy own line\n"), MD.start, MD.end, installed)).toEqual({ kind: "edited" });
    expect(stripMarkedSection(installed.replace("engine text\n", "engine text\r\n"), MD.start, MD.end, installed)).toEqual({ kind: "edited" }); // one byte different counts
    expect(stripMarkedSection(installed, MD.start, MD.end, "# nothing here\n")).toEqual({ kind: "edited" });
    expect(stripMarkedSection(installed, MD.start, MD.end, null)).toEqual({ kind: "edited" });
    expect(stripMarkedSection("plain\n", MD.start, MD.end, installed)).toEqual({ kind: "absent" });
  });

  it("works for the .gitignore markers", () => {
    expect(stripMarkedSection(`node_modules\n\n${section(GI, ".env\n")}`, GI.start, GI.end)).toEqual({ kind: "removed", text: "node_modules\n" });
  });
});

/** A repo where the install added engine/a.txt and appended its sections to the user's CLAUDE.md and .gitignore. */
function world(files: { claude?: string; ignore?: string } = {}) {
  const fake = new FakeRepoDataApi();
  fake.commit("main", { README: "one", "CLAUDE.md": "# Mine\n", ".gitignore": "dist\n" });
  const claude = files.claude ?? `# Mine\n\n${section(MD)}`;
  const ignore = files.ignore ?? `dist\n\n${section(GI, ".env\n")}`;
  const merge = fake.commit("main", { "engine/a.txt": "a", "CLAUDE.md": claude, ".gitignore": ignore });
  fake.merged(7, merge, [{ path: "engine/a.txt", changeType: "ADDED" }, { path: "CLAUDE.md", changeType: "MODIFIED" }, { path: ".gitignore", changeType: "MODIFIED" }]);
  return { fake, github: localOnlyGithub(fake, { exclude: ["A10"], engineRemove: true }) };
}

describe("the removal pull request edits the marked sections (D#845 C-A2)", () => {
  it("writes CLAUDE.md and .gitignore back without the engine's section, and deletes the added file", async () => {
    const { fake, github } = world();
    const out = await buildEngineRemovalPr(github, IN);
    expect(out).toMatchObject({ outcome: "opened", branch: BRANCH, removed: ["engine/a.txt"], edited: ["CLAUDE.md", ".gitignore"], left: [] });
    expect(fake.text(BRANCH, "CLAUDE.md")).toBe("# Mine\n");
    expect(fake.text(BRANCH, ".gitignore")).toBe("dist\n");
    expect(fake.headTree(BRANCH)).toEqual([".gitignore", "CLAUDE.md", "README"]);
    expect(fake.text("main", "CLAUDE.md")).toContain(MD.start); // the default branch is untouched
    const pr = fake.pulls.find((p) => p.number === out.prNumber)!;
    expect(pr.body).toContain("takes the engine's own section out of `CLAUDE.md` and `.gitignore`");
    expect(pr.body).not.toContain("engine text"); // file text never reaches the pull request
  });

  it("reads only those two files' blobs, and never any other file's text", async () => {
    const { fake, github } = world();
    await buildEngineRemovalPr(github, IN);
    expect(fake.blobReads).toHaveLength(2); // the head blob is the install's blob, so each file is read once
    expect(fake.unrouted).toEqual([]);
    expect(fake.calls.filter((c) => c.path.includes("/git/blobs/") && c.method !== "GET")).toEqual([]);
  });

  it("deletes the file when nothing but the engine's section was in it, and reads no text for a file it deletes whole", async () => {
    const only = world({ claude: section(MD) });
    const out = await buildEngineRemovalPr(only.github, IN);
    expect(out.removed).toContain("CLAUDE.md");
    expect(out.edited).toEqual([".gitignore"]);
    expect(only.fake.headTree(BRANCH)).not.toContain("CLAUDE.md");
    // The install ADDED CLAUDE.md and nobody changed it: removed as a whole by the old rule, without reading it.
    const fake = new FakeRepoDataApi();
    const merge = fake.commit("main", { "CLAUDE.md": section(MD), "engine/a.txt": "a" });
    fake.merged(7, merge, [{ path: "CLAUDE.md", changeType: "ADDED" }, { path: "engine/a.txt", changeType: "ADDED" }]);
    const res = await buildEngineRemovalPr(localOnlyGithub(fake, { engineRemove: true }), IN);
    expect(res.removed).toEqual(["CLAUDE.md", "engine/a.txt"]);
    expect(fake.blobReads).toEqual([]);
  });

  it("leaves a file with unclear markers alone and lists it, in words the body can show", async () => {
    const { fake, github } = world({ claude: `# Mine\n${MD.start}\nhalf a section\n` });
    const out = await buildEngineRemovalPr(github, IN);
    expect(out.edited).toEqual([".gitignore"]);
    expect(out.left).toEqual([{ path: "CLAUDE.md", why: "markers_unclear" }]);
    expect(fake.text(BRANCH, "CLAUDE.md")).toContain("half a section");
    expect(fake.pulls.find((p) => p.number === out.prNumber)!.body).toContain("`CLAUDE.md` (the engine's section could not be found with certainty, so the file was not touched)");
  });

  it("keeps every byte outside the section, a leading BOM included", async () => {
    const { fake, github } = world({ claude: `\ufeff# Mine\r\n\r\n${section(MD)}`, ignore: `\ufeffdist\n\n${section(GI, ".env\n")}` });
    const out = await buildEngineRemovalPr(github, IN);
    expect(out.edited).toEqual(["CLAUDE.md", ".gitignore"]);
    expect(fake.text(BRANCH, "CLAUDE.md")).toBe("\ufeff# Mine\r\n");
    expect(fake.text(BRANCH, ".gitignore")).toBe("\ufeffdist\n");
  });

  it("does not take a section somebody edited since the install, and lists the file", async () => {
    const { fake, github } = world();
    fake.commit("main", { "CLAUDE.md": `# Mine\n\n${section(MD, "engine text\nmy own rule\n")}` }); // a person adds a line inside the section
    const out = await buildEngineRemovalPr(github, IN);
    expect(out.edited).toEqual([".gitignore"]);
    expect(out.left).toEqual([{ path: "CLAUDE.md", why: "section_edited" }]);
    expect(fake.text(BRANCH, "CLAUDE.md")).toContain("my own rule");
    expect(fake.text(BRANCH, "CLAUDE.md")).toContain(MD.start);
    const body = fake.pulls.find((p) => p.number === out.prNumber)!.body;
    expect(body).toContain("`CLAUDE.md` (the engine's section was edited since the install, so the file was not touched)");
    expect(body).toContain("dashboard token");
    expect(body).not.toContain("my own rule");
  });

  it("still takes the section when only text OUTSIDE it changed since the install", async () => {
    const { fake, github } = world();
    fake.commit("main", { "CLAUDE.md": `# Mine, grown\n\nmore rules\n\n${section(MD)}` });
    const out = await buildEngineRemovalPr(github, IN);
    expect(out.edited).toEqual(["CLAUDE.md", ".gitignore"]);
    expect(fake.text(BRANCH, "CLAUDE.md")).toBe("# Mine, grown\n\nmore rules\n");
  });

  it("leaves a file that is not UTF-8, or too large, or a link, alone", async () => {
    const bad = world({ claude: `# Mine\n\n${section(MD)}` });
    bad.fake.blobEncoding = "utf-8"; // the read cannot be decoded as base64 text: unclear, not a guess
    const out = await buildEngineRemovalPr(bad.github, IN);
    expect(out.left.map((l) => l.path)).toEqual([".gitignore", "CLAUDE.md"]);
    expect(out.edited).toEqual([]);
    const big = world({ claude: `# Mine\n\n${section(MD, "x".repeat(1_048_576))}` });
    const res = await buildEngineRemovalPr(big.github, IN);
    expect(res.left).toEqual([{ path: "CLAUDE.md", why: "markers_unclear" }]);
    expect(res.edited).toEqual([".gitignore"]);
    const link = new FakeRepoDataApi();
    link.commit("main", { "engine/a.txt": "a" });
    const merge = link.commit("main", { "CLAUDE.md": section(MD) }, "120000");
    link.merged(7, merge, [{ path: "CLAUDE.md", changeType: "MODIFIED" }]);
    const l = await buildEngineRemovalPr(localOnlyGithub(link, { engineRemove: true }), IN);
    expect(l.outcome).toBe("nothing_to_remove");
    expect(l.left).toEqual([{ path: "CLAUDE.md", why: "markers_unclear" }]);
    expect(link.blobReads).toEqual([]);
  });

  it("does nothing for files with no engine section, and keeps the changed-by-install note", async () => {
    const { fake, github } = world({ claude: "# Mine\n", ignore: "dist\n" });
    const out = await buildEngineRemovalPr(github, IN);
    expect(out.edited).toEqual([]);
    expect(out.left).toEqual([{ path: ".gitignore", why: "changed_by_install" }, { path: "CLAUDE.md", why: "changed_by_install" }]);
    expect(fake.text(BRANCH, "CLAUDE.md")).toBe("# Mine\n");
  });

  it("is idempotent with edits, and refuses an open pull request that does not make exactly this edit set", async () => {
    const { fake, github } = world();
    const first = await buildEngineRemovalPr(github, IN);
    const writes = fake.writes.length;
    expect(await buildEngineRemovalPr(github, IN)).toMatchObject({ outcome: "exists", prNumber: first.prNumber, edited: ["CLAUDE.md", ".gitignore"] });
    expect(fake.writes.length).toBe(writes);
    const other = world();
    other.fake.addRef(BRANCH, other.fake.sha("main"));
    other.fake.commit(BRANCH, { "engine/a.txt": null }); // deletes the file but does not touch the two sections
    other.fake.openPr(BRANCH);
    await expect(buildEngineRemovalPr(other.github, IN)).rejects.toMatchObject({ code: "removal_branch_conflict" });
    expect(other.fake.writes).toEqual([]);
  });

  it("fails closed when the blob read fails, before any write", async () => {
    const { fake, github } = world();
    const real = fake.request.bind(fake);
    fake.request = async (req) => (req.path.includes("/git/blobs/") ? { status: 500, body: {} } : real(req));
    await expect(buildEngineRemovalPr(github, IN)).rejects.toMatchObject({ code: "github_unavailable" });
    expect(fake.writes).toEqual([]);
  });
});
