import { describe, expect, it } from "vitest";
import { adoptRefusal, approveWords, describeStep, layoutNotice, layoutRefusalText, layoutState, partsText, readLayout, retryRefusal } from "../apps/onboarding/onboarding-engine.js";

/**
 * Bug 7: what the setup screen says under the Start button for each state of the repository (S1 to S6), word for word, and what never reaches a screen.
 */
const read = (over = {}) => readLayout({ groups: { ours_edited: [], no_hash: [], foreign: [], ...(over.groups || {}) }, all: over.all, replaced: over.replaced || [], skip_offered: over.engine === true });
const say = (l) => { const n = layoutNotice(l); return n === null ? null : n.paragraphs.map(partsText); };

describe("the notice under the Start button (bug 7)", () => {
  it("S1: a clean repo with no install says nothing and offers nothing", () => {
    const l = read();
    expect(layoutState(l)).toBe("s1");
    expect(layoutNotice(l)).toBeNull();
  });

  it("S2: our install, every plan file replaceable. A notice, Start stays on, the skip is offered", () => {
    const l = read({ engine: true, replaced: ["docs/PRD.md", "epics/01-A1.md"] });
    expect(layoutState(l)).toBe("s2");
    const n = layoutNotice(l);
    expect(n.blocked).toBe(false);
    expect(n.skip).toBe(true);
    expect(n.paragraphs.map(partsText)).toEqual(["This project already has our engine. Starting again replaces the plan files we wrote: docs/PRD.md, epics/01-A1.md. Your other files stay. We check the files when you press Start."]);
    // each path is drawn as code
    expect(n.paragraphs[0].filter((x) => typeof x !== "string").map((x) => x.code)).toEqual(["docs/PRD.md", "epics/01-A1.md"]);
  });

  it("S2 with no file to replace names the plan files, never an empty list", () => {
    expect(say(read({ engine: true }))).toEqual(["This project already has our engine. Starting again replaces the plan files we wrote: the plan files. Your other files stay. We check the files when you press Start."]);
  });

  it("S3: a plan file edited since we wrote it. Start is off, the skip is offered", () => {
    const l = read({ engine: true, groups: { ours_edited: ["epics/02-B2.md"] } });
    expect(layoutState(l)).toBe("s3");
    expect(layoutNotice(l)).toMatchObject({ blocked: true, skip: true });
    expect(say(l)).toEqual(["Someone changed epics/02-B2.md after we wrote it. We will not overwrite your edits. Move or rename the file, or keep the existing engine."]);
  });

  it("S4: a file the cloud did not write, no install in the repo. Start is off and there is no skip", () => {
    const l = read({ groups: { foreign: ["docs/PRD.md"] } });
    expect(layoutState(l)).toBe("s4");
    expect(layoutNotice(l)).toMatchObject({ blocked: true, skip: false });
    expect(say(l)).toEqual(["docs/PRD.md already exists and the cloud did not write it. We will not overwrite it. Move or rename it, then start again."]);
  });

  it("S6: an old install that recorded no ids says why it cannot tell, and offers the skip", () => {
    const l = read({ engine: true, groups: { no_hash: ["docs/PRD.md"] } });
    expect(layoutState(l)).toBe("s6");
    expect(layoutNotice(l)).toMatchObject({ blocked: true, skip: true });
    expect(say(l)).toEqual(["This project has our engine, but it was installed before we recorded plan files, so we cannot tell if docs/PRD.md was edited. We will not overwrite it. Move or rename the file, or keep the existing engine."]);
  });

  it("S5: one paragraph per kind, each with its own paths, none twice; the skip only with the install's marker", () => {
    const groups = { ours_edited: ["epics/01-A1.md"], foreign: ["docs"], no_hash: ["docs/PRD.md"] };
    const l = read({ engine: true, groups });
    expect(layoutState(l)).toBe("s5");
    const paragraphs = say(l);
    expect(paragraphs).toHaveLength(3);
    expect(paragraphs[0]).toBe("Someone changed epics/01-A1.md after we wrote it. We will not overwrite your edits. Move or rename the file, or keep the existing engine.");
    expect(paragraphs[1]).toBe("docs already exists and the cloud did not write it. We will not overwrite it. Move or rename it, then start again.");
    expect(paragraphs[2]).toMatch(/^This project has our engine, but it was installed before we recorded plan files, so we cannot tell if docs\/PRD\.md was edited\./);
    const all = paragraphs.join(" ");
    for (const p of ["epics/01-A1.md", "docs/PRD.md"]) expect(all.split(p)).toHaveLength(2);
    expect(layoutNotice(l).skip).toBe(true);
    expect(layoutNotice(read({ groups: { ours_edited: ["a"], foreign: ["b"] } })).skip).toBe(false);
  });

  it("a cut list ends with the count of the rest, once, on the last paragraph", () => {
    const l = read({ engine: true, groups: { ours_edited: ["epics/01-A1.md"], foreign: ["docs"] }, all: 9 });
    const paragraphs = say(l);
    expect(paragraphs[0]).not.toMatch(/more/);
    expect(paragraphs[1]).toMatch(/^docs and 7 more already exists/);
  });

  it("no null, undefined, empty list or code reaches a screen, whatever the server sent", () => {
    for (const body of [null, undefined, {}, { groups: null }, { groups: { ours_edited: "x" } }, { groups: { ours_edited: [null, "", "../x", 3, "a\u0000b"], no_hash: undefined, foreign: ["ok"] }, all: "many" }]) {
      const l = readLayout(body);
      if (l === null) continue;
      const text = (say(l) || []).join(" ");
      expect(text).not.toMatch(/undefined|null|layout_collision|\[\]|\.\./);
    }
    expect(readLayout({ groups: { ours_edited: [null, "", "../x", 3, "a\u0000b"], no_hash: undefined, foreign: ["ok"] } }).groups).toEqual({ ours_edited: [], no_hash: [], foreign: ["ok"] });
  });

  it("the refusal on Approve or Retry carries the same words, and the old paths-only answer still reads as a sentence", () => {
    const err = { code: "layout_collision", message: "SERVER", paths: ["epics/02-B2.md"], groups: { ours_edited: ["epics/02-B2.md"], no_hash: [], foreign: [] }, engine_present: true, all: 1 };
    const approved = approveWords({ install: null, gate: null, install_error: err });
    expect(approved.layout).toMatchObject({ engine: true });
    expect(layoutRefusalText(err)).toBe("Someone changed epics/02-B2.md after we wrote it. We will not overwrite your edits. Move or rename the file, or keep the existing engine.");
    expect(retryRefusal(err).text).toBe(layoutRefusalText(err));
    expect(retryRefusal({ code: "layout_collision", message: "SERVER", paths: ["docs/PRD.md"] }).text).toBe("This repo already has files the install would write: docs/PRD.md. Nothing was changed. Move or rename them first.");
    expect(approved.lines.join(" ")).not.toMatch(/layout_collision|SERVER|undefined|null/);
  });
});

describe("bug 7: keeping the existing engine", () => {
  const steps = (extra) => ["machine", "claude", "github_app", "project", "plan", "install", "live"].map((step) => ({ step, state: step === "live" ? "active" : "done", completed_at: "2026-01-01T00:00:00Z", failure: null, ...(step === "install" ? extra : {}) }));
  it("the install step says Kept the existing engine and that the plan was not written, with no pull request link", () => {
    const v = describeStep(steps({ adopted: true }), 5, {});
    expect(v.lines).toEqual(["Kept the existing engine", "Plan approved, not written to the repo"]);
    expect(v.actions || []).toEqual([]);
    expect(describeStep(steps({}), 5, {}).lines).toEqual(["The engine is installed"]);
  });
  it("a refusal is said in words and the state is read again where the repo or setup moved on", () => {
    expect(adoptRefusal({ code: "no_engine_install", message: "SERVER" })).toEqual({ text: "The engine's files are no longer in this repo, so there is nothing to keep. Check again.", reread: true });
    expect(adoptRefusal({ code: "repo_tree_unknown" }).reread).toBe(false);
    expect(adoptRefusal({ code: "zzz", message: "SERVER x" }).text).toBe("The engine couldn't be kept. Try again.");
    expect(adoptRefusal(null).text).not.toMatch(/undefined|null|SERVER/);
  });
});
