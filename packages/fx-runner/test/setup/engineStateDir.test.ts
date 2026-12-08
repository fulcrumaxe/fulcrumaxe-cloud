import { lstatSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { engineStateDirOf, ensureEngineStateDir } from "../../src/setup/engineStateDir.js";

const dirs: string[] = [];
const home = (): string => {
  const d = mkdtempSync(path.join(tmpdir(), "fx-esd-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("the engine's state directory an install makes", () => {
  it("is ~/.<name>-state, made 0700, and left as it is the second time", () => {
    const h = home();
    expect(ensureEngineStateDir(h, "widgets", { mkdirSync, lstatSync })).toBe("created");
    expect(statSync(path.join(h, ".widgets-state")).mode & 0o777).toBe(0o700);
    expect(ensureEngineStateDir(h, "widgets", { mkdirSync, lstatSync })).toBe("exists");
  });
  it("never goes over a file or a link, and takes only a plain name below an absolute home", () => {
    const h = home();
    writeFileSync(path.join(h, ".a-state"), "x");
    expect(ensureEngineStateDir(h, "a", { mkdirSync, lstatSync })).toBe("unusable");
    mkdirSync(path.join(h, "elsewhere"));
    symlinkSync(path.join(h, "elsewhere"), path.join(h, ".b-state"));
    expect(ensureEngineStateDir(h, "b", { mkdirSync, lstatSync })).toBe("unusable");
    expect(engineStateDirOf("relative/home", "widgets")).toBeUndefined();
    for (const bad of ["../x", "a/b", "A", "", "-x", "x y"]) expect(engineStateDirOf(h, bad)).toBeUndefined();
  });
});
