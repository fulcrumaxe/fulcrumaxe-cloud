import { spawn } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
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

    expect(alive(pid)).toBe(false);
    expect(alive(child)).toBe(false);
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
