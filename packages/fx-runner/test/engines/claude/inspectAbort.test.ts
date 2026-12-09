import { spawn } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { createClaudeKit } from "../../../src/engines/claude/kit.js";
import { testLaunch } from "../../helpers/launch.js";
import { tempDir } from "../../helpers/tempTree.js";

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
};

/**
 * Waits, up to five seconds, until `pid` is no longer a running process. A killed process whose parent is gone stays in the table as a
 * zombie until init reaps it, and `kill(pid, 0)` still succeeds on it, so a zombie counts as gone. The abort settles when the CLI's output
 * pipe closes, which is when the process dies, not when init collects it.
 */
async function endsWithin(pid: number): Promise<boolean> {
  const zombie = (): boolean => {
    try {
      return /^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
    } catch {
      // fx-swallow-ok: no such entry (already reaped, or no procfs here), so there is no zombie to see
      return false;
    }
  };
  for (let i = 0; i < 200; i++) {
    if (!alive(pid) || zombie()) return true;
    await delay(25);
  }
  return false;
}

/** Waits until `file` exists, without a fixed delay: a short poll, only for the fake CLI's start-up. */
async function appears(file: string): Promise<string> {
  for (let i = 0; i < 2000; i++) {
    if (existsSync(file)) return readFileSync(file, "utf8").trim();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`${file} never appeared`);
}

describe("inspect is ended by its abort signal (a hung CLI is not left running)", () => {
  it("kills the CLI and what it started, and starts no second probe", async () => {
    const dir = tempDir("fxr-inspect-abort-");
    const binary = path.join(dir, "agent-cli");
    // Hangs on every question; records its own pid and a background child's pid (each moved into place whole), and each start.
    writeFileSync(
      binary,
      `#!/bin/sh\necho "$*" >> "${dir}/calls"\nsleep 300 &\necho $! > "${dir}/child.tmp" && mv "${dir}/child.tmp" "${dir}/child"\necho $$ > "${dir}/pid.tmp" && mv "${dir}/pid.tmp" "${dir}/pid"\nwait\n`,
    );
    chmodSync(binary, 0o755);
    const kit = createClaudeKit(spawn, { launch: testLaunch() });
    const limit = new AbortController();
    const reading = kit.inspect({ binaryPath: binary, envOptions: {}, stateDir: dir, loginMode: "subscription", signal: limit.signal });
    const pid = Number(await appears(path.join(dir, "pid")));
    const child = Number(await appears(path.join(dir, "child")));
    expect(alive(pid)).toBe(true);
    expect(alive(child)).toBe(true);

    limit.abort();
    await reading.catch(() => undefined);

    expect(await endsWithin(pid)).toBe(true);
    expect(await endsWithin(child)).toBe(true);
    expect(readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n")).toEqual(["--version"]);
  });

  it("an already aborted signal starts nothing", async () => {
    const dir = tempDir("fxr-inspect-abort-");
    const binary = path.join(dir, "agent-cli");
    writeFileSync(binary, `#!/bin/sh\necho started >> "${dir}/calls"\nexit 0\n`);
    chmodSync(binary, 0o755);
    const kit = createClaudeKit(spawn, { launch: testLaunch() });
    await kit.inspect({ binaryPath: binary, envOptions: {}, stateDir: dir, loginMode: "subscription", signal: AbortSignal.abort() });
    expect(existsSync(path.join(dir, "calls"))).toBe(false);
  });
});
