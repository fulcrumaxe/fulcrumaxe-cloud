/**
 * D#587 bug 71: the host's short-process runner kills the whole group at its timeout, so a grandchild cannot outlive it.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runProcess } from "../../bin/runProcess.mjs";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "fx-b71r-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("runProcess", () => {
  it("is true only for exit code 0", async () => {
    expect(await runProcess({ file: "sh", args: ["-c", "exit 0"], cwd: dir, env: {}, timeoutMs: 5000 })).toBe(true);
    expect(await runProcess({ file: "sh", args: ["-c", "exit 3"], cwd: dir, env: {}, timeoutMs: 5000 })).toBe(false);
    expect(await runProcess({ file: "/no/such/file", args: [], cwd: dir, env: {}, timeoutMs: 5000 })).toBe(false);
  });

  it("at the timeout kills the child and its sleeping grandchild", async () => {
    const pidFile = path.join(dir, "grandchild.pid");
    const script = path.join(dir, "fake.sh");
    writeFileSync(script, `#!/bin/sh\nsleep 60 &\necho $! > "${pidFile}"\nwait\n`, { mode: 0o700 });
    const ok = await runProcess({ file: script, args: [], cwd: dir, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, timeoutMs: 400 });
    expect(ok).toBe(false);
    expect(existsSync(pidFile)).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(pid).toBeGreaterThan(1);
    for (let i = 0; i < 20 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50));
    expect(alive(pid)).toBe(false);
  });
});
