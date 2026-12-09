// D#587 bug 58: the engine host brings its checkout up to date with the remote's default branch before it starts, fast-forward only. These run the real git
// (the runner's own `createGit` with its guard config) against a local bare "remote" and a clone, so what is pinned is what git does, not what a fake says.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CHECKOUT_UPDATE_MAX_MS, SKIP_WORDS, updateEngineCheckout, updateLine, type CheckoutUpdate } from "../../src/engineHost/checkoutUpdate.js";
import { createGit, type GitCapture } from "../../src/daemon/git.js";

const IDENT = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t.invalid" };
const sh = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, env: { ...process.env, ...IDENT, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }, encoding: "utf8" }).trim();

/** Runs the real git with exactly the environment the runner gives it, a time limit, no shell. */
const capture: GitCapture = (command, args, env, timeoutMs) =>
  new Promise((resolve) => {
    execFile(command, [...args], { env, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      const e = error as (NodeJS.ErrnoException & { killed?: boolean }) | null;
      resolve({ code: e === null ? 0 : typeof e.code === "number" ? e.code : null, stdout, stderr, timedOut: e?.killed === true });
    });
  });
const runner = createGit({ capture });
const never = (): (() => void) => () => undefined;

let dir: string;
let origin: string;
let work: string; // a second clone, used to push new commits to the remote
let root: string; // the engine's checkout
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "fx-bug58-"));
  origin = path.join(dir, "origin.git");
  sh(dir, "init", "--bare", "-b", "main", origin);
  work = path.join(dir, "work");
  sh(dir, "clone", "-q", origin, work);
  writeFileSync(path.join(work, "engine.txt"), "0.3.0\n");
  sh(work, "add", "engine.txt");
  sh(work, "commit", "-q", "-m", "engine 0.3.0");
  sh(work, "push", "-q", "origin", "HEAD:main");
  root = path.join(dir, "checkout");
  sh(dir, "clone", "-q", origin, root);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const publish = (version: string): string => {
  writeFileSync(path.join(work, "engine.txt"), `${version}\n`);
  sh(work, "commit", "-q", "-am", `engine ${version}`);
  sh(work, "push", "-q", "origin", "HEAD:main");
  return sh(work, "rev-parse", "HEAD");
};
const head = (): string => sh(root, "rev-parse", "HEAD");
const commitLocal = (): void => {
  writeFileSync(path.join(root, "local.txt"), "mine\n");
  sh(root, "add", "local.txt");
  sh(root, "commit", "-q", "-m", "local work");
};
const run = (over: Partial<Parameters<typeof updateEngineCheckout>[0]> = {}): Promise<CheckoutUpdate> => updateEngineCheckout({ git: runner, root, after: never, ...over });

describe("updateEngineCheckout", () => {
  it("fast-forwards to the remote's default branch and reports the before and after commit", async () => {
    const before = head();
    const tip = publish("0.4.4");
    const result = await run();
    expect(result).toEqual({ status: "updated", from: before, to: tip });
    expect(head()).toBe(tip);
    expect(readFileSync(path.join(root, "engine.txt"), "utf8")).toBe("0.4.4\n");
    expect(updateLine(result)).toBe(`engine checkout: updated ${before.slice(0, 7)} -> ${tip.slice(0, 7)} (fast-forward from the remote's default branch)`);
  });

  it("says it is current when there is nothing new, and changes nothing", async () => {
    const before = head();
    expect(await run()).toEqual({ status: "current", head: before });
    expect(head()).toBe(before);
  });

  it("works when the clone never recorded the remote's HEAD (asks the remote by name)", async () => {
    sh(root, "remote", "set-head", "origin", "-d");
    const tip = publish("0.4.4");
    expect(await run()).toMatchObject({ status: "updated", to: tip });
  });

  it("skips a dirty tree, leaves the file as it was, and starts anyway", async () => {
    writeFileSync(path.join(root, "engine.txt"), "local edit\n");
    const before = head();
    publish("0.4.4");
    expect(await run()).toEqual({ status: "skipped", reason: "dirty", head: before });
    expect(readFileSync(path.join(root, "engine.txt"), "utf8")).toBe("local edit\n");
    expect(head()).toBe(before);
  });

  it("ignores untracked files (the engine's own state files live there)", async () => {
    writeFileSync(path.join(root, "state.db"), "x");
    const tip = publish("0.4.4");
    expect(await run()).toMatchObject({ status: "updated", to: tip });
  });

  const publishFile = (name: string, body: string): string => {
    writeFileSync(path.join(work, name), body);
    sh(work, "add", name);
    sh(work, "commit", "-q", "-m", `add ${name}`);
    sh(work, "push", "-q", "origin", "HEAD:main");
    return sh(work, "rev-parse", "HEAD");
  };

  it("skips, keeping the bytes, when an IGNORED local file is in the way of the new commit", async () => {
    writeFileSync(path.join(root, ".git", "info", "exclude"), ".env\n");
    writeFileSync(path.join(root, ".env"), "SECRET=local\n");
    const before = head();
    publishFile(".env", "SECRET=from-remote\n");
    expect(await run()).toEqual({ status: "skipped", reason: "merge_refused", head: before });
    expect(readFileSync(path.join(root, ".env"), "utf8")).toBe("SECRET=local\n");
    expect(head()).toBe(before);
  });

  it("skips, keeping the bytes, when a plain UNTRACKED local file is in the way of the new commit", async () => {
    writeFileSync(path.join(root, "notes.txt"), "mine\n");
    const before = head();
    publishFile("notes.txt", "theirs\n");
    expect(await run()).toEqual({ status: "skipped", reason: "merge_refused", head: before });
    expect(readFileSync(path.join(root, "notes.txt"), "utf8")).toBe("mine\n");
    expect(head()).toBe(before);
  });

  it("skips a diverged checkout and moves nothing", async () => {
    commitLocal();
    const before = head();
    publish("0.4.4");
    expect(await run()).toEqual({ status: "skipped", reason: "diverged", head: before });
    expect(head()).toBe(before);
  });

  it("skips a checkout that is ahead of the remote", async () => {
    commitLocal();
    const before = head();
    expect(await run()).toEqual({ status: "skipped", reason: "local_ahead", head: before });
  });

  it("skips when the checked-out branch is not the default branch", async () => {
    sh(root, "checkout", "-q", "-b", "feature");
    sh(root, "push", "-q", "origin", "feature");
    sh(root, "branch", "-q", "--set-upstream-to=origin/feature");
    const before = head();
    publish("0.4.4");
    expect(await run()).toEqual({ status: "skipped", reason: "not_default_branch", head: before });
    expect(head()).toBe(before);
  });

  it("skips a detached HEAD", async () => {
    sh(root, "checkout", "-q", "--detach");
    const before = head();
    publish("0.4.4");
    expect(await run()).toEqual({ status: "skipped", reason: "not_a_branch", head: before });
  });

  it("skips a branch with no configured remote", async () => {
    sh(root, "config", "--unset", "branch.main.remote");
    publish("0.4.4");
    expect(await run()).toMatchObject({ status: "skipped", reason: "no_remote" });
  });

  it("skips when the fetch fails (remote gone), keeping the commit and finishing well inside the limit", async () => {
    const before = head();
    sh(root, "remote", "set-url", "origin", path.join(dir, "no-such-remote.git"));
    const started = Date.now();
    expect(await run()).toEqual({ status: "skipped", reason: "fetch_failed", head: before });
    expect(Date.now() - started).toBeLessThan(CHECKOUT_UPDATE_MAX_MS);
    expect(head()).toBe(before);
  });

  it("a fetch killed at its own time limit is a skip, and no merge is attempted", async () => {
    const seen: string[] = [];
    const slow: GitCapture = async (command, args, env, timeoutMs) => {
      const sub = args.find((a) => a === "fetch" || a === "merge");
      if (sub !== undefined) seen.push(sub);
      if (sub === "fetch") return { code: null, stdout: "", timedOut: true };
      return capture(command, args, env, timeoutMs);
    };
    const before = head();
    publish("0.4.4");
    expect(await run({ git: createGit({ capture: slow }) })).toEqual({ status: "skipped", reason: "fetch_failed", head: before });
    expect(seen).toEqual(["fetch"]);
  });

  it("gives up after its overall limit even when a git call never returns", async () => {
    const hang: GitCapture = (command, args, env, timeoutMs) => (args.includes("fetch") ? new Promise(() => undefined) : capture(command, args, env, timeoutMs));
    const timers: Array<{ ms: number; fn: () => void }> = [];
    const pending = run({ git: createGit({ capture: hang }), after: (ms, fn) => (timers.push({ ms, fn }), never()) });
    publish("0.4.4");
    await new Promise((r) => setTimeout(r, 300));
    expect(timers.map((t) => t.ms)).toEqual([CHECKOUT_UPDATE_MAX_MS]);
    timers[0]!.fn();
    expect(await pending).toMatchObject({ status: "skipped", reason: "timeout" });
  });

  it("runs git with the guard config: no hook or fsmonitor from the repo runs on the move", async () => {
    const marker = path.join(dir, "hook-ran");
    writeFileSync(path.join(root, ".git", "hooks", "post-merge"), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    sh(root, "config", "core.fsmonitor", `touch ${marker}`);
    const tip = publish("0.4.4");
    expect(await run()).toMatchObject({ status: "updated", to: tip });
    expect(existsSync(marker)).toBe(false);
  });

  it("every skip reason has a fixed sentence that carries no path or branch", () => {
    for (const [reason, words] of Object.entries(SKIP_WORDS)) {
      const line = updateLine({ status: "skipped", reason: reason as keyof typeof SKIP_WORDS, head: "a".repeat(40) });
      expect(line).toBe(`engine checkout: not updated, ${words} (staying at aaaaaaa); the engine host starts anyway`);
      expect(line).not.toMatch(/[/\\]/);
    }
  });
});
