import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { interpreterGuardedSpawn } from "../../../src/engines/claude/interpreterGuard.js";
import { resolveClaudePath } from "../../../src/engines/claude/pin.js";
import { locateHostClaude } from "../../../src/engines/claude/locateHost.js";
import { plantInterpreterCase, scratchTrust } from "../../helpers/userTrust.js";

/**
 * D#587 follow-up (CWE-426): an npm-installed claude is a `#!/usr/bin/env node` script, so the node it starts is looked up by name on the child's PATH. These run a REAL spawn on a real scratch tree: a planted group-writable
 * `node` earlier on the PATH must never run, and the trusted one must. What cannot be faked faithfully: another user's ownership (injected, a test cannot chown) and a real npm install (a stand-in `node` records which one ran).
 */
const made: string[] = [];
const scratch = (): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fxintp-"));
  made.push(dir);
  return dir;
};
afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

const started = (child: ReturnType<typeof spawn>): Promise<number | null> => new Promise((resolve, reject) => (child.on("error", reject), child.on("exit", (code) => resolve(code))));

describe("every start through the interpreter guard", () => {
  for (const form of ["env", "absolute"] as const) {
    it(`${form} interpreter line: the planted node earlier on the path never runs, the trusted one does`, async () => {
      const root = scratch();
      const planted = plantInterpreterCase(root, "cli", form);
      const guarded = interpreterGuardedSpawn(spawn, () => scratchTrust(root));
      const command = path.join(planted.goodDir, "cli");
      await started(guarded(command, ["--version"], { env: { PATH: planted.searchPath }, stdio: "ignore" }));
      expect(readFileSync(planted.marker, "utf8")).toBe("GOOD-NODE\n");
    });
  }

  it("with no trusted node the start is refused with one path-free sentence, and nothing runs", () => {
    const root = scratch();
    const planted = plantInterpreterCase(root, "cli", "env");
    const guarded = interpreterGuardedSpawn(spawn, () => scratchTrust(root));
    let thrown: unknown;
    try {
      guarded(path.join(planted.goodDir, "cli"), ["--version"], { env: { PATH: planted.evilDir }, stdio: "ignore" });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ code: "claude_binary_missing" });
    expect((thrown as Error).message).toContain("cli is a script that needs node, which cannot be trusted");
    expect((thrown as Error).message).not.toContain(root);
    expect(existsSync(planted.marker)).toBe(false);
  });

  it("a bare command name, a start with no PATH of its own and a native program pass through unchanged", async () => {
    const root = scratch();
    const calls: unknown[][] = [];
    const guarded = interpreterGuardedSpawn(((...args: unknown[]) => (calls.push(args), undefined)) as unknown as typeof spawn, () => scratchTrust(root));
    guarded("cli", ["--version"], { env: { PATH: "/nowhere" } });
    guarded("/definitely/not/here", ["--version"], { env: {} });
    guarded("/definitely/not/here", ["--version"], { env: { PATH: "/nowhere" } });
    expect(calls).toHaveLength(3);
    expect(calls[2]).toEqual(["/definitely/not/here", ["--version"], { env: { PATH: "/nowhere" } }]);
  });
});

describe("the lookups at the runner's start apply the same interpreter rule", () => {
  it("resolveClaudePath returns a script claude only when a trusted interpreter exists on the search path", () => {
    const root = scratch();
    const planted = plantInterpreterCase(root, "claude", "env");
    const trust = scratchTrust(root);
    expect(resolveClaudePath(planted.searchPath, trust)).toBe(realpathSync(path.join(planted.goodDir, "claude")));
    expect(() => resolveClaudePath(planted.goodDir, trust)).not.toThrow();
    rmSync(path.join(planted.goodDir, "node"));
    expect(() => resolveClaudePath(`${planted.goodDir}:${planted.evilDir}`, trust)).toThrow(/claude is a script that needs node, which cannot be trusted/);
  });

  it("locateHostClaude does too, for a path handed over and for a copy under the home directory", () => {
    const root = scratch();
    const planted = plantInterpreterCase(root, "claude", "env");
    const trust = scratchTrust(root);
    const explicit = path.join(planted.goodDir, "claude");
    expect(locateHostClaude({ searchPath: planted.searchPath, home: undefined, explicit, trust })).toBe(realpathSync(explicit));
    rmSync(path.join(planted.goodDir, "node"));
    expect(() => locateHostClaude({ searchPath: planted.evilDir, home: undefined, explicit, trust })).toThrow(/claude is a script that needs node/);
  });
});
