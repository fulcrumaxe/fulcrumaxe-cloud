import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { locateHostClaude } from "../../../src/engines/claude/locateHost.js";
import { PACKAGE_DIR } from "../../helpers/srcFiles.js";

const roots: string[] = [];
function home(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "fx-locate-"));
  roots.push(dir);
  return dir;
}
function exe(file: string): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "#!/bin/sh\n");
  chmodSync(file, 0o755);
  return file;
}
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe("D#587 bug 22: finding claude inside a unit whose PATH is short", () => {
  const unitPath = "/nonexistent-unit/bin";

  it("finds the installer's directory under HOME when the PATH holds none", () => {
    const h = home();
    const claude = exe(path.join(h, ".local", "bin", "claude"));
    expect(locateHostClaude({ searchPath: unitPath, home: h, explicit: undefined })).toBe(realpathSync(claude));
  });

  it("finds the newest build in the versions directory when there is no link", () => {
    const h = home();
    exe(path.join(h, ".local", "share", "claude", "versions", "2.1.9"));
    const newest = exe(path.join(h, ".local", "share", "claude", "versions", "2.1.296"));
    expect(locateHostClaude({ searchPath: unitPath, home: h, explicit: undefined })).toBe(realpathSync(newest));
  });

  it("uses the absolute path handed in, resolving a link, and prefers it to the search path", () => {
    const h = home();
    const real = exe(path.join(h, "real", "claude"));
    symlinkSync(real, path.join(h, "link"));
    const other = exe(path.join(h, "onpath", "claude"));
    expect(locateHostClaude({ searchPath: path.dirname(other), home: h, explicit: path.join(h, "link") })).toBe(realpathSync(real));
  });

  it("prefers the search path to the home directories", () => {
    const h = home();
    exe(path.join(h, ".local", "bin", "claude"));
    const onPath = exe(path.join(h, "onpath", "claude"));
    expect(locateHostClaude({ searchPath: path.dirname(onPath), home: h, explicit: undefined })).toBe(realpathSync(onPath));
  });

  it("refuses with the missing-binary reason when there is none anywhere", () => {
    expect(() => locateHostClaude({ searchPath: unitPath, home: home(), explicit: undefined })).toThrow(/no runnable claude/);
    expect(() => locateHostClaude({ searchPath: unitPath, home: undefined, explicit: undefined })).toThrow(/no runnable claude/);
  });

  it("refuses a handed-in path that is not a runnable absolute file instead of searching on", () => {
    const h = home();
    exe(path.join(h, ".local", "bin", "claude"));
    expect(() => locateHostClaude({ searchPath: unitPath, home: h, explicit: "relative/claude" })).toThrow(/no runnable claude/);
    expect(() => locateHostClaude({ searchPath: unitPath, home: h, explicit: path.join(h, "gone") })).toThrow(/no runnable claude/);
  });

  it("is what bin/fx-runner.mjs gives the engine host, from HOME and FX_ENGINE_CLAUDE only", () => {
    const text = readFileSync(path.join(PACKAGE_DIR, "bin", "fx-runner.mjs"), "utf8");
    expect(text).toContain('locateClaude: () => locateHostClaude({ searchPath: cleanEnv({ mode: "subscription" }).PATH ?? "", home: process.env.HOME, explicit: process.env.FX_ENGINE_CLAUDE })');
  });
});
