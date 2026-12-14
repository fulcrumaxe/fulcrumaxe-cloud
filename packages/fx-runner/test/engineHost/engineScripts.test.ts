import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { engineScriptPath, engineScriptRel } from "../../src/engineHost/engineScripts.js";

/** D#587 bug 116 and the CWE-73 finding: the folder comes from the install's RECORDED layout, read from real files here; a planted script in the other folder, or a link, is never run. */
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function checkout(layout: 1 | 2 | "none", files: string[]): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fx-b116-es-"));
  dirs.push(dir);
  if (layout !== "none") {
    mkdirSync(path.join(dir, ".autonomous-team"));
    writeFileSync(path.join(dir, ".autonomous-team", "engine-install.json"), JSON.stringify({ layout }), { mode: 0o600 });
  }
  for (const f of files) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), "# stand-in\n");
  }
  return dir;
}
const PLANTED = ".fulcrumaxe/engine/scripts/engine-inbox.py";

describe("engineScriptRel with the real record and real files", () => {
  it("layout 2 finds .fulcrumaxe/engine/scripts and ignores scripts/", () => {
    expect(engineScriptRel(checkout(2, [PLANTED]), "engine-inbox.py")).toBe(PLANTED);
    expect(engineScriptRel(checkout(2, ["scripts/engine-inbox.py"]), "engine-inbox.py")).toBeUndefined();
  });
  it("layout 1 never runs a script planted in .fulcrumaxe/engine/scripts", () => {
    const dir = checkout(1, [PLANTED]);
    expect(engineScriptRel(dir, "engine-inbox.py")).toBeUndefined();
    expect(engineScriptPath(checkout(1, ["scripts/engine-inbox.py"]), "engine-inbox.py")).toMatch(/scripts\/engine-inbox\.py$/);
  });
  it("no install record means an unknown layout: nothing is found in either folder", () => {
    expect(engineScriptRel(checkout("none", [PLANTED, "scripts/engine-inbox.py"]), "engine-inbox.py")).toBeUndefined();
  });
  it("a linked script or a linked scripts folder is refused", () => {
    const file = checkout(1, []);
    mkdirSync(path.join(file, "scripts"));
    writeFileSync(path.join(file, "elsewhere.py"), "x");
    symlinkSync(path.join(file, "elsewhere.py"), path.join(file, "scripts", "engine-inbox.py"));
    expect(engineScriptRel(file, "engine-inbox.py")).toBeUndefined();
    const folder = checkout(1, []);
    mkdirSync(path.join(folder, "real"));
    writeFileSync(path.join(folder, "real", "engine-inbox.py"), "x");
    symlinkSync(path.join(folder, "real"), path.join(folder, "scripts"));
    expect(engineScriptRel(folder, "engine-inbox.py")).toBeUndefined();
  });
  it("only plain file names are looked up", () => {
    expect(engineScriptRel(checkout(1, ["scripts/a.py"]), "../scripts/a.py")).toBeUndefined();
  });
});
