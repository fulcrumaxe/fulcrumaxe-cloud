import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { locateHostClaude } from "../../../src/engines/claude/locateHost.js";
import { resolveClaudePath } from "../../../src/engines/claude/pin.js";
import { PACKAGE_DIR } from "../../helpers/srcFiles.js";
import { closedDir, scratchTrust } from "../../helpers/userTrust.js";

const roots: string[] = [];
function home(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "fx-locate-"));
  roots.push(dir);
  return dir;
}
function exe(file: string): string {
  closedDir(path.dirname(file));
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
    expect(locateHostClaude({ searchPath: unitPath, home: h, trust: scratchTrust(h), explicit: undefined })).toBe(realpathSync(claude));
  });

  it("finds the newest build in the versions directory when there is no link", () => {
    const h = home();
    exe(path.join(h, ".local", "share", "claude", "versions", "2.1.9"));
    const newest = exe(path.join(h, ".local", "share", "claude", "versions", "2.1.296"));
    expect(locateHostClaude({ searchPath: unitPath, home: h, trust: scratchTrust(h), explicit: undefined })).toBe(realpathSync(newest));
  });

  it("uses the absolute path handed in, resolving a link, and prefers it to the search path", () => {
    const h = home();
    const real = exe(path.join(h, "real", "claude"));
    symlinkSync(real, path.join(h, "link"));
    const other = exe(path.join(h, "onpath", "claude"));
    expect(locateHostClaude({ searchPath: path.dirname(other), home: h, trust: scratchTrust(h), explicit: path.join(h, "link") })).toBe(realpathSync(real));
  });

  it("prefers the search path to the home directories", () => {
    const h = home();
    exe(path.join(h, ".local", "bin", "claude"));
    const onPath = exe(path.join(h, "onpath", "claude"));
    expect(locateHostClaude({ searchPath: path.dirname(onPath), home: h, trust: scratchTrust(h), explicit: undefined })).toBe(realpathSync(onPath));
  });

  it("refuses with the missing-binary reason when there is none anywhere", () => {
    expect(() => locateHostClaude({ searchPath: unitPath, home: home(), explicit: undefined })).toThrow(/no runnable claude/);
    expect(() => locateHostClaude({ searchPath: unitPath, home: undefined, explicit: undefined })).toThrow(/no runnable claude/);
  });

  it("refuses a handed-in path that is not a runnable absolute file instead of searching on", () => {
    const h = home();
    exe(path.join(h, ".local", "bin", "claude"));
    expect(() => locateHostClaude({ searchPath: unitPath, home: h, trust: scratchTrust(h), explicit: "relative/claude" })).toThrow(/no runnable claude/);
    expect(() => locateHostClaude({ searchPath: unitPath, home: h, trust: scratchTrust(h), explicit: path.join(h, "gone") })).toThrow(/no runnable claude/);
  });

  it("is what bin/fx-runner.mjs gives the engine host, from HOME and FX_ENGINE_CLAUDE only", () => {
    const text = readFileSync(path.join(PACKAGE_DIR, "bin", "fx-runner.mjs"), "utf8");
    expect(text).toContain('locateClaude: () => locateHostClaude({ searchPath: cleanEnv({ mode: "subscription" }).PATH ?? "", home: process.env.HOME, explicit: process.env.FX_ENGINE_CLAUDE })');
  });
});

describe("D#587 CWE-426: claude is taken only from a copy the login or root owns and nobody else can change", () => {
  const unitPath = "/nonexistent-unit/bin";
  const groupWritable = (file: string): string => (chmodSync(file, 0o775), file);
  const REFUSED = /claude_binary_missing: claude can be changed by its group or by other users: remove group and other write permission from it and the directories above it \(chmod g-w,o-w\), or install it under your own account or system-wide/;

  it("the search path: a group-writable earlier copy is skipped and the trusted later one is used (resolveClaudePath and locateHostClaude agree)", () => {
    const h = home();
    const bad = groupWritable(exe(path.join(h, "bad", "claude")));
    const good = exe(path.join(h, "nvm", "bin", "claude"));
    const searchPath = [path.dirname(bad), path.dirname(good)].join(path.delimiter);
    expect(resolveClaudePath(searchPath, scratchTrust(h))).toBe(realpathSync(good));
    expect(locateHostClaude({ searchPath, home: undefined, explicit: undefined, trust: scratchTrust(h) })).toBe(realpathSync(good));
  });

  it("a copy another user owns is skipped the same way", () => {
    const h = home();
    const bad = exe(path.join(h, "other", "claude"));
    const good = exe(path.join(h, "mine", "claude"));
    const trust = scratchTrust(h, { [path.join(realpathSync(h), "other")]: 4242 });
    expect(resolveClaudePath([path.dirname(bad), path.dirname(good)].join(path.delimiter), trust)).toBe(realpathSync(good));
  });

  it("with no trusted copy it refuses with one path-free sentence and never falls back to the untrusted copy", () => {
    const h = home();
    const bad = groupWritable(exe(path.join(h, "bad", "claude")));
    let said = "";
    try {
      resolveClaudePath(path.dirname(bad), scratchTrust(h));
    } catch (error) {
      said = (error as Error).message;
    }
    expect(said).toMatch(REFUSED);
    expect(said).not.toContain(h);
    expect(() => locateHostClaude({ searchPath: path.dirname(bad), home: undefined, explicit: undefined, trust: scratchTrust(h) })).toThrow(REFUSED);
  });

  it("a copy in a group-writable directory, and a link that reaches a good file through one, are refused", () => {
    const h = home();
    const open = exe(path.join(h, "open", "claude"));
    chmodSync(path.dirname(open), 0o775);
    expect(() => resolveClaudePath(path.dirname(open), scratchTrust(h))).toThrow(/sits in a directory/);
    const target = exe(path.join(h, "real", "claude"));
    mkdirSync(path.join(h, "links"));
    symlinkSync(target, path.join(h, "links", "claude"));
    chmodSync(path.join(h, "links"), 0o775);
    expect(() => resolveClaudePath(path.join(h, "links"), scratchTrust(h))).toThrow(/sits in a directory/);
  });

  it("the installer's directories under HOME are judged too: an untrusted link is skipped for a trusted build, and when nothing is trusted it refuses", () => {
    const h = home();
    const link = exe(path.join(h, ".local", "bin", "claude"));
    chmodSync(link, 0o777);
    const build = exe(path.join(h, ".local", "share", "claude", "versions", "2.1.296"));
    expect(locateHostClaude({ searchPath: unitPath, home: h, explicit: undefined, trust: scratchTrust(h) })).toBe(realpathSync(build));
    chmodSync(build, 0o777);
    expect(() => locateHostClaude({ searchPath: unitPath, home: h, explicit: undefined, trust: scratchTrust(h) })).toThrow(REFUSED);
  });

  it("a newest build another user owns is skipped for an older one the login owns", () => {
    const h = home();
    const older = exe(path.join(h, ".local", "share", "claude", "versions", "2.1.296"));
    exe(path.join(h, ".local", "share", "claude", "versions", "2.1.400"));
    const trust = scratchTrust(h, { [path.join(realpathSync(h), ".local", "share", "claude", "versions", "2.1.400")]: 4242 });
    expect(locateHostClaude({ searchPath: unitPath, home: h, explicit: undefined, trust })).toBe(realpathSync(older));
  });

  it("a handed-in path that fails the rule is refused; it is never replaced by a trusted copy on the search path", () => {
    const h = home();
    const bad = groupWritable(exe(path.join(h, "handed", "claude")));
    const good = exe(path.join(h, "onpath", "claude"));
    expect(() => locateHostClaude({ searchPath: path.dirname(good), home: h, explicit: bad, trust: scratchTrust(h) })).toThrow(REFUSED);
  });

  it("no plain lookup remains: the sources start no claude without the rule", () => {
    for (const rel of ["pin.ts", "locateHost.ts"]) {
      const text = readFileSync(path.join(PACKAGE_DIR, "src", "engines", "claude", rel), "utf8");
      expect(text, rel).not.toMatch(/\bfindTools?\(/);
    }
    const pin = readFileSync(path.join(PACKAGE_DIR, "src", "engines", "claude", "pin.ts"), "utf8");
    expect(pin).toContain("resolveGuardedToolAmong(");
  });
});
