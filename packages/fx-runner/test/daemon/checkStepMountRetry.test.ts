import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCheckStep, createVcsState, type CheckStepInput } from "../../src/daemon/checkStep.js";
import { runCapture } from "../../src/engines/claude/capture.js";
import { STARTED_MARK } from "../../src/sandbox/mountRetry.js";
import { testLaunch } from "../helpers/launch.js";
import { pinFixture } from "../helpers/pinFixture.js";

/**
 * The check step and a mount that goes away while bubblewrap binds it: the command never started, so it is tried once more with the same arguments, and two such
 * ends are "the sandbox could not start", never a failed check. The program is a stand-in that answers with what bubblewrap or the command would print.
 */
const GONE = "bwrap: Can't bind mount /oldroot/ on /newroot/: Unable to apply mount flags: remount /newroot/var/lib/containers/abc/merged: Invalid argument\n";

describe("the check step when a mount goes away under the sandbox", () => {
  let root: string;
  let ws: string;
  let base: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "fxr-check-mount-"));
    ws = path.join(root, "ws");
    mkdirSync(path.join(ws, "scripts"), { recursive: true });
    writeFileSync(path.join(ws, "scripts", "check.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const git = (...args: string[]): string => execFileSync("git", ["-C", ws, "-c", "user.email=a@b", "-c", "user.name=a", ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    base = git("rev-parse", "HEAD");
    pinFixture(ws);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const ARGS = ["--ro-bind", "/", "/", "--", "pnpm", "test"];
  const vcsState = createVcsState((command, args, env, timeoutMs) => runCapture(spawn, testLaunch(), command, args, env, timeoutMs, 1024 * 1024, 2048), {});
  const baseFile: CheckStepInput["baseFile"] = async () => null;

  async function run(answers: { code: number; tail: string }[]) {
    const seen: string[][] = [];
    const step = createCheckStep({
      capture: async (_command, args) => {
        seen.push([...args]);
        const answer = answers[Math.min(seen.length, answers.length) - 1]!;
        return { ...answer, timedOut: false, aborted: false };
      },
      now: () => new Date(),
      vcsState,
    });
    const out = await step({ check: { argv: ["pnpm", "test"], dev_shell: false, timeout_s: 60 }, workspace: ws, base, baseDir: ws, baseFile, launch: () => ({ tool: "bwrap", args: ARGS, env: {} }) });
    return { out, seen };
  }

  it("is tried again with the same arguments and the second result stands", async () => {
    const { out, seen } = await run([{ code: 1, tail: GONE }, { code: 0, tail: `${STARTED_MARK}\nall good\n` }]);
    expect(out.passed).toBe(true);
    expect(seen).toHaveLength(2);
    expect(seen[1]).toEqual(seen[0]);
    expect(out.body.summary).toContain("all good");
    expect(out.body.summary).not.toContain(STARTED_MARK);
  });

  it("twice is the sandbox that could not start, not a failed check", async () => {
    const { out, seen } = await run([{ code: 1, tail: GONE }]);
    expect(seen).toHaveLength(2);
    expect(out.passed).toBe(false);
    expect(out.body).toMatchObject({ exit_code: null, reason: "sandbox_unavailable" });
    expect(out.body.summary).toContain("the sandbox could not start");
    // No path of this machine goes to the cloud: the summary has a fixed sentence, the mount is for the runner's log.
    expect(JSON.stringify(out.body)).not.toContain("containers");
    expect(out.body.summary).not.toContain("/");
    expect(out.localDetail).toContain("containers/abc/merged");
  });

  it("a command that started is never run again, whatever it prints", async () => {
    const { out, seen } = await run([{ code: 1, tail: `${STARTED_MARK}\n${GONE}` }]);
    expect(seen).toHaveLength(1);
    expect(out.body.exit_code).toBe(1);
    expect(out.body.reason).toBeUndefined();
  });

  it("output that filled the window is not read as bubblewrap's, though the mark is gone from it", async () => {
    const { seen } = await run([{ code: 1, tail: `${"\n".repeat(32 * 1024 - GONE.length)}${GONE}` }]);
    expect(seen).toHaveLength(1);
  });
});
