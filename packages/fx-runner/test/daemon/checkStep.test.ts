import { spawn, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CHECK_HEADER_END, CHECK_NOT_RUN_REASONS } from "@fulcrumaxe/runner-protocol";
import { changedFilesLine, createBaseFile, createChangedFiles, createChangeKinds, outOfScopeFilesLine, parseRawChangeKinds, createCheckStep, createFailedFiles, createImportScope, createTrackedFiles, createVcsState, normalised, skippedTests, type CheckStepInput } from "../../src/daemon/checkStep.js";
import { runCapture, runInstall } from "../../src/engines/claude/capture.js";
import { testLaunch } from "../helpers/launch.js";
import { GitPathError } from "../../src/daemon/git.js";
import { pinFixture } from "../helpers/pinFixture.js";

/**
 * D#6 R-CHK-2: the check step on real child processes (no fake spawn) and a real git repository for the base-commit pinning. The sandbox tool is not part of this
 * file: `launch` here starts the vector directly, which is exactly what the sandbox's own launch hands back with the tool in front.
 */
let root: string;
let ws: string;
let base: string;
const git = (...args: string[]): string => execFileSync("git", ["-C", ws, ...args], { encoding: "utf8" }).trim();
const commit = (message: string): string => {
  git("-c", "user.email=a@b", "-c", "user.name=a", "add", ".");
  git("-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "-m", message);
  return git("rev-parse", "HEAD");
};
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "fxr-check-"));
  ws = path.join(root, "ws");
  mkdirSync(path.join(ws, "scripts"), { recursive: true });
  writeFileSync(path.join(ws, "scripts", "check.sh"), "#!/bin/sh\necho base check\nexit 3\n", { mode: 0o755 });
  git("init", "-q");
  base = commit("base");
  pinFixture(ws);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const vcsState = createVcsState((command, args, env, timeoutMs) => runCapture(spawn, testLaunch(), command, args, env, timeoutMs, 1024 * 1024, 2048), {});
const step = createCheckStep({ capture: (command, args, env, cwd, timeoutMs, tail, signal, feed, onLine) => runInstall(spawn, command, args, env, cwd, timeoutMs, tail, signal, feed, onLine), now: () => new Date(), vcsState });
const baseFile: CheckStepInput["baseFile"] = async (dir, sha, relative) => {
  try {
    return execFileSync("git", ["-C", dir, "cat-file", "blob", `${sha}:${relative}`]);
  } catch {
    return null;
  }
};
const run = (argv: string[], timeout_s = 60, extra: Partial<CheckStepInput> = {}) =>
  step({ check: { argv, dev_shell: false, timeout_s }, workspace: ws, base, baseDir: ws, baseFile, launch: (v) => ({ tool: v[0]!, args: v.slice(1), env: { PATH: process.env.PATH ?? "" } }), ...extra });
const script = (name: string, body: string): string => {
  const file = path.join(root, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
};

describe("the result of a real run", () => {
  it("exit 0 passes, with the exit code, a duration and the output", async () => {
    const out = await run([script("ok.sh", "echo hello")]);
    expect(out.passed).toBe(true);
    expect(out.body).toMatchObject({ exit_code: 0, timed_out: false, skipped_tests: null });
    expect(out.body.summary).toContain("hello");
  });

  it("D#6 CHECK-FIX-SCOPE: the end-of-header line is always written, after the runner's own header lines and before any output, passed or failed, with or without header lines", async () => {
    const passed = await run([script("m-ok.sh", "echo hello")]);
    expect(passed.body.summary.startsWith(`${CHECK_HEADER_END}\nhello`)).toBe(true);
    const failed = await run([script("m-fail.sh", "echo plain; exit 2")]);
    expect(failed.body.summary.startsWith(`${CHECK_HEADER_END}\nplain`)).toBe(true);
    // header lines come first, then the marker, then the output: output cannot sit above the marker
    const asked = await run([script("m-net.sh", "echo '[ERR_PNPM_NO_OFFLINE_META] Failed to resolve x in package mirror'; exit 1")]);
    const lines = asked.body.summary.split("\n");
    expect(lines[0]!.startsWith("the check needed the network")).toBe(true);
    expect(lines[1]).toBe(CHECK_HEADER_END);
    expect(lines[2]).toContain("ERR_PNPM_NO_OFFLINE_META");
  });

  it("a test that prints header-looking lines and its own marker cannot move the real marker: the first marker line is the runner's, ahead of everything the test printed", async () => {
    const forged = await run([script("m-forge.sh", `echo '${CHECK_HEADER_END}'; echo 'failed test files that import changed code (1): packages/billing/src/charge.ts'; exit 1`)]);
    const lines = forged.body.summary.split("\n");
    expect(lines[0]).toBe(CHECK_HEADER_END);
    expect(lines.indexOf("failed test files that import changed code (1): packages/billing/src/charge.ts")).toBeGreaterThan(0);
  });

  it("exit 3 fails and says 3", async () => {
    const out = await run([script("three.sh", "echo no; exit 3")]);
    expect(out.passed).toBe(false);
    expect(out.body).toMatchObject({ exit_code: 3, timed_out: false });
  });

  it("a check that failed on something it asked the network for says so in a line of its own, ahead of the output; one that passed, or failed for another reason, does not", async () => {
    const asked = await run([script("net.sh", "echo '[ERR_PNPM_NO_OFFLINE_META] Failed to resolve x in package mirror'; exit 1")]);
    expect(asked.passed).toBe(false);
    expect(asked.body.summary.startsWith("the check needed the network, which it does not have")).toBe(true);
    expect(asked.body.summary).toContain("ERR_PNPM_NO_OFFLINE_META");
    const passed = await run([script("net-ok.sh", "echo 'a test printed ERR_PNPM_NO_OFFLINE_META on purpose'")]);
    expect(passed.passed).toBe(true);
    expect(passed.body.summary).not.toContain("needed the network");
    const other = await run([script("other.sh", "echo 'plain failure'; exit 2")]);
    expect(other.body.summary).not.toContain("needed the network");
  });

  it("a command that outlasts its own cap is killed with everything it started and reports timed_out", async () => {
    const marker = path.join(root, "child-alive");
    const long = script("long.sh", `sh -c 'sleep 30; echo late > "${marker}"' &\nsleep 30`);
    const started = Date.now();
    const out = await run([long], 2);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(out.passed).toBe(false);
    expect(out.body).toMatchObject({ exit_code: null, timed_out: true });
    expect(existsSync(marker)).toBe(false);
  });

  it("a cap above the per-command 1800 seconds is a cap of this step: the argument is passed through as seconds", async () => {
    const seen: number[] = [];
    const capture = createCheckStep({ capture: async (_c, _a, _e, _cwd, timeoutMs) => (seen.push(timeoutMs), { code: 0, tail: "", timedOut: false, aborted: false }), now: () => new Date(), vcsState });
    await capture({ check: { argv: ["true"], dev_shell: false, timeout_s: 5400 }, workspace: ws, base, baseDir: ws, baseFile, launch: () => ({ tool: "true", args: [], env: {} }) });
    expect(seen).toEqual([5_400_000]);
  });

  it("the launch's descriptor-3 bytes are handed to the capture", async () => {
    const fed: Array<Buffer | undefined> = [];
    const capture = createCheckStep({ capture: async (_c, _a, _e, _cwd, _t, _tail, _s, feed) => (fed.push(feed), { code: 0, tail: "", timedOut: false, aborted: false }), now: () => new Date(), vcsState });
    await capture({ check: { argv: ["true"], dev_shell: false, timeout_s: 60 }, workspace: ws, base, baseDir: ws, baseFile, launch: () => ({ tool: "true", args: [], env: {}, feed: Buffer.from("filter") }) });
    expect(fed[0]?.toString()).toBe("filter");
  });

  it("a stop signal ends the process group and the result does not pass", async () => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 300);
    const out = await run([script("hang.sh", "sleep 30")], 60, { signal: stop.signal });
    expect(out.passed).toBe(false);
    expect(out.body.exit_code).toBeNull();
  });

  it("a launch the sandbox cannot make is a failed check, not a pass; a refusal carries its words", async () => {
    const out = await run(["true"], 60, { launch: () => undefined });
    expect(out).toMatchObject({ passed: false, body: { exit_code: null, timed_out: false } });
    const refused = await run(["true"], 60, { launch: () => ({ refused: "the check was not run: not on this platform" }) });
    expect(refused).toMatchObject({ passed: false, body: { exit_code: null, summary: "the check was not run: not on this platform" } });
  });
});

describe("what leaves the machine", () => {
  it("is the last 4096 bytes, with a token-shaped string, the workspace and the home directory replaced", async () => {
    const token = "sk-ant-api03-" + "A1b2C3d4E5f6G7h8I9j0".repeat(3);
    const home = path.join(root, "home-of-person");
    const noisy = script("noisy.sh", `i=0; while [ $i -lt 600 ]; do echo "filler line number $i"; i=$((i+1)); done\necho "token ${token}"\necho "home ${home}/.config/x and ${ws}/src/a.ts"\nexit 1`);
    const out = await run([noisy], 60, { home });
    expect(Buffer.byteLength(out.body.summary)).toBeLessThanOrEqual(4096);
    expect(out.body.summary).not.toContain(token);
    expect(out.body.summary).not.toContain(home);
    expect(out.body.summary).not.toContain(ws);
    expect(out.body.summary).toContain("<home>/.config/x");
    expect(out.body.summary).toContain("<workspace>/src/a.ts");
    expect(out.body.summary).toContain("token [redacted]");
  });

  it("holds no NUL byte: output that has one is sent without it", async () => {
    const out = await run([script("nul.sh", `printf 'a\\000b\\000c\\n'`)]);
    expect(out.body.summary).not.toContain("\u0000");
    expect(out.body.summary).toContain("a b c");
  });

  it("reads the skipped count from the test runner's summary line", async () => {
    expect(skippedTests(" Test Files  2 passed (2)\n      Tests  120 passed | 14 skipped (134)\n")).toBe(14);
    expect(skippedTests("\u001b[2m      Tests \u001b[22m \u001b[32m1 passed\u001b[39m | 2 skipped (3)")).toBe(2);
    expect(skippedTests("no summary here")).toBeNull();
    const out = await run([script("vitest.sh", `echo '      Tests  5 passed | 7 skipped (12)'`)]);
    expect(out.body.skipped_tests).toBe(7);
  });
});

describe("the failed test files the summary names", () => {
  it("picks vitest's and pytest's failed files out of a line, behind a project name, a package prefix or colour codes, and nothing else", () => {
    const seen = (lines: string[]): string => {
      const found = createFailedFiles("/w/space");
      for (const line of lines) found.line(line);
      return found.summary();
    };
    expect(seen([" FAIL  test/scan.test.ts > pnpm --filter ops build > exits 0"])).toBe("failed test files (1): test/scan.test.ts\n");
    expect(seen([" FAIL  |ops| test/scan.test.ts > a", "apps/ops test:  FAIL  src/a.test.tsx [ src/a.test.tsx ]", "\u001b[41m FAIL \u001b[49m  lib/b.spec.mjs > c"])).toBe("failed test files (3): test/scan.test.ts, src/a.test.tsx, lib/b.spec.mjs\n");
    expect(seen(["FAILED tests/test_x.py::test_a - assert 1 == 2"])).toBe("failed test files (1): tests/test_x.py\n");
    // the workspace prefix goes; an absolute path elsewhere, a name with odd characters, prose and a duplicate do not make it in
    expect(seen([" FAIL  /w/space/pkg/a.test.ts > x", " FAIL  /etc/passwd.ts > x", " FAIL  a$(b).test.ts > x", "FAIL something happened", "a test said FAIL then ended", " FAIL  pkg/a.test.ts > y"])).toBe("failed test files (1): pkg/a.test.ts\n");
    expect(seen(["all passed"])).toBe("");
  });

  it("is capped: the first files are named and the rest are counted, within the byte budget", () => {
    const found = createFailedFiles("/w");
    for (let i = 0; i < 300; i += 1) found.line(` FAIL  packages/some-long-package-name/test/file-number-${String(i)}.test.ts > t`);
    const line = found.summary();
    expect(line).toContain("failed test files (300): packages/some-long-package-name/test/file-number-0.test.ts, ");
    expect(line).toMatch(/\(and \d+ more\)\n$/);
    expect(Buffer.byteLength(line)).toBeLessThan(1700);
  });

  it("a file printed again past the 40 named is counted once", () => {
    const found = createFailedFiles("/w");
    for (let i = 1; i <= 45; i += 1) found.line(` FAIL  pkg/file-${String(i).padStart(2, "0")}.test.ts > t`);
    // files 41-45 are each printed a second time, and file 45 a third time
    for (let i = 41; i <= 45; i += 1) found.line(` FAIL  pkg/file-${String(i).padStart(2, "0")}.test.ts > t`);
    found.line(" FAIL  pkg/file-45.test.ts > t");
    expect(found.summary()).toMatch(/^failed test files \(45\): .*\(and 5 more\)\n$/);
    const { files, more } = found.list();
    expect(files).toHaveLength(20);
    expect(more).toBe(25);
  });

  it("1,100 different failed files, each printed once, are all counted past the counting cap", () => {
    const found = createFailedFiles("/w");
    for (let i = 1; i <= 1100; i += 1) found.line(` FAIL  pkg/file-${String(i).padStart(4, "0")}.test.ts > t`);
    expect(found.summary().startsWith("failed test files (1100): ")).toBe(true);
  });

  it("the capture hands over whole lines: one cut across two chunks is joined, a last line without a newline is not, and each stream has its own cut", async () => {
    const got: string[] = [];
    const file = script("cut.sh", `printf 'first '; sleep 0.3; printf 'half\\nsecond\\n'; printf 'err ' >&2; sleep 0.3; printf 'half\\n' >&2; printf 'no newline'`);
    await runInstall(spawn, file, [], { PATH: process.env.PATH ?? "" }, ws, 30_000, 1024, undefined, undefined, (line) => got.push(line));
    expect(got.sort()).toEqual(["err half", "first half", "second"]);
  });

  it("a failing check names every failed file, even when the output that follows is far longer than the tail the summary keeps; a passing check names none", async () => {
    const lines = [" FAIL  apps/ops/test/scan.test.ts > pnpm --filter ops build > exits 0", " FAIL  |web| packages/db/test/a.pg.test.ts > b", "FAIL  third/test/c.test.ts [ third/test/c.test.ts ]"];
    const body = `${lines.map((line) => `echo '${line}'`).join("\n")}\ni=0; while [ $i -lt 3000 ]; do echo "a long stack frame line number $i that fills the tail well past its limit"; i=$((i+1)); done`;
    const failed = await run([script("many-fail.sh", `${body}\nexit 1`)]);
    expect(failed.passed).toBe(false);
    expect(Buffer.byteLength(failed.body.summary)).toBeLessThanOrEqual(4096);
    expect(failed.body.summary.startsWith("failed test files (3): apps/ops/test/scan.test.ts, packages/db/test/a.pg.test.ts, third/test/c.test.ts\n")).toBe(true);
    expect(failed.body.summary).not.toContain(" FAIL  apps/ops/test/scan.test.ts");
    const passed = await run([script("many-pass.sh", `${body}\nexit 0`)]);
    expect(passed.passed).toBe(true);
    expect(passed.body.summary).not.toContain("failed test files");
  });
});

describe("the failed test files as a list for done (protocol 13)", () => {
  it("names at most 20, repo-relative, and counts the rest; a path over 200 characters, an absolute one and a credential shape are not named", () => {
    const found = createFailedFiles("/w/space");
    for (let i = 0; i < 25; i += 1) found.line(` FAIL  packages/p/test/file-${String(i)}.test.ts > t`);
    found.line(` FAIL  /w/space/pkg/in-workspace.test.ts > x`);
    found.line(` FAIL  ${"d/".repeat(110)}long.test.ts > x`);
    const { files, more } = found.list();
    expect(files).toHaveLength(20);
    expect(files[0]).toBe("packages/p/test/file-0.test.ts");
    expect(files).not.toContain(`${"d/".repeat(110)}long.test.ts`);
    expect(more).toBe(27 - 20);
  });

  it("a name that holds a credential shape is never listed (the cloud's reader accepts such a name, so this is the only defence) and is counted in the rest", () => {
    // Built at run time from short repeats that match the runner's patterns (redact.ts), so no long random-looking literal sits in the source.
    const ghp = `ghp_${"a1".repeat(18)}`;
    const ant = `sk-ant-api03-${"ab".repeat(8)}`;
    const aws = `AKIA${"1A".repeat(8)}`;
    const found = createFailedFiles("/w/space");
    found.line(" FAIL  pkg/ok.test.ts > t");
    for (const secret of [ghp, ant, aws]) found.line(` FAIL  pkg/${secret}/leak.test.ts > t`);
    const { files, more } = found.list();
    expect(files).toEqual(["pkg/ok.test.ts"]);
    expect(more).toBe(3);
  });

  it("a failing check sends them in the body; a passing check, and a failure that printed no test file, send none", async () => {
    const failed = await run([script("names-fail.sh", `echo ' FAIL  apps/ops/test/scan.test.ts > a'\necho ' FAIL  apps/ops/test/scan.test.ts > b'\necho ' FAIL  pkg/c.spec.ts > c'\nexit 1`)]);
    expect(failed.body).toMatchObject({ exit_code: 1, failed_files: ["apps/ops/test/scan.test.ts", "pkg/c.spec.ts"] });
    expect("failed_files_more" in failed.body).toBe(false);
    expect("failed_files" in (await run([script("names-pass.sh", `echo ' FAIL  pkg/c.spec.ts > c'\nexit 0`)])).body).toBe(false);
    expect("failed_files" in (await run([script("names-none.sh", `echo boom\nexit 1`)])).body).toBe(false);
  });
});

describe("the files the branch changed, named in the summary's header of a failed check", () => {
  const gitCapture = (command: string, args: readonly string[], env: Record<string, string>, timeoutMs: number) => runCapture(spawn, testLaunch(), command, args, env, timeoutMs, 1024 * 1024, 2048);
  const changedFiles = createChangedFiles(gitCapture, {});
  const stepWithChanged = createCheckStep({ capture: (command, args, env, cwd, timeoutMs, tail, signal, feed, onLine) => runInstall(spawn, command, args, env, cwd, timeoutMs, tail, signal, feed, onLine), now: () => new Date(), vcsState, changedFiles });
  const runChanged = (argv: string[]) =>
    stepWithChanged({ check: { argv, dev_shell: false, timeout_s: 60 }, workspace: ws, base, baseDir: ws, baseFile, launch: (v) => ({ tool: v[0]!, args: v.slice(1), env: { PATH: process.env.PATH ?? "" } }) });
  const put = (rel: string, text = "x\n"): void => {
    mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true });
    writeFileSync(path.join(ws, rel), text);
  };

  it("changedFilesLine: sorted, counted, only plain names are shown, and a cut or an odd name is counted as `more` so a reader can tell the list is not whole", () => {
    expect(changedFilesLine(["src/b.ts", "src/a.ts", "src/a.ts"])).toBe("changed files (2): src/a.ts, src/b.ts\n");
    expect(changedFilesLine([])).toBe("");
    expect(changedFilesLine(null)).toBe("");
    // a name with a space is counted but not named
    expect(changedFilesLine(["src/a.ts", "src/odd name.ts"])).toBe("changed files (2): src/a.ts (and 1 more)\n");
    expect(changedFilesLine(["odd name.ts"])).toBe("changed files (1): (and 1 more)\n");
    const many = Array.from({ length: 200 }, (_, i) => `packages/some-long-package-name/src/file-number-${String(i).padStart(3, "0")}.ts`);
    const line = changedFilesLine(many);
    expect(line).toMatch(/^changed files \(200\): packages\/some-long-package-name\/src\/file-number-000\.ts, /);
    expect(line).toMatch(/\(and \d+ more\)\n$/);
    expect(Buffer.byteLength(line)).toBeLessThan(1200);
  });

  it("createChangedFiles reads edits to tracked files, new committed files, untracked files and both sides of a rename, and not ignored files", async () => {
    put(".gitignore", "ignored.log\n");
    put("src/keep.ts");
    const mid = commit("more");
    put("src/keep.ts", "changed\n");
    put("src/new.ts");
    put("ignored.log");
    git("mv", "src/keep.ts", "src/moved.ts");
    put("src/untracked.ts");
    expect((await changedFiles(ws, mid))?.sort()).toEqual(["src/keep.ts", "src/moved.ts", "src/untracked.ts", "src/new.ts"].sort());
    expect((await changedFiles(ws, base))?.sort()).toEqual([".gitignore", "src/moved.ts", "src/untracked.ts", "src/new.ts"].sort());
  });

  it("bug 150: createChangeKinds says modified for a tracked file the base holds, added for a new committed, staged or untracked one, and other for a delete", async () => {
    put("test/keep.test.ts");
    put("test/gone.test.ts");
    const mid = commit("more");
    put("test/keep.test.ts", "changed\n");
    put("test/new.test.ts");
    git("add", "test/new.test.ts");
    put("test/untracked.test.ts");
    rmSync(path.join(ws, "test/gone.test.ts"));
    const kinds = await createChangeKinds(gitCapture, {})(ws, mid);
    expect(Object.fromEntries(kinds!)).toEqual({ "test/keep.test.ts": "modified", "test/new.test.ts": "added", "test/untracked.test.ts": "added", "test/gone.test.ts": "other" });
    // a file the base does not hold is added even when the branch already committed it
    const later = await createChangeKinds(gitCapture, {})(ws, base);
    expect(later!.get("test/keep.test.ts")).toBe("added");
  });

  it("bug 150: a submodule entry (160000) and a symbolic link are `other` whatever their status, so they are counted and never named; a .github test path is never named either", async () => {
    put("test/real.test.ts");
    symlinkSync("real.test.ts", path.join(ws, "test/link.test.ts"));
    const mid = commit("with a submodule entry and a link");
    rmSync(path.join(ws, "test/link.test.ts"));
    put("test/link.test.ts", "now a file\n");
    put("test/real.test.ts", "changed\n");
    const kinds = await createChangeKinds(gitCapture, {})(ws, mid);
    expect(kinds!.get("test/real.test.ts")).toBe("modified");
    const raw = [":160000 160000 " + "1".repeat(40) + " " + "2".repeat(40) + " M", "test/sub", ":100644 160000 " + "0".repeat(40) + " " + "2".repeat(40) + " T", "test/was-file", ":120000 100644 " + "1".repeat(40) + " " + "2".repeat(40) + " T", "test/l", ":100644 100644 " + "1".repeat(40) + " " + "2".repeat(40) + " M", "test/ok.test.ts", ""].join("\0");
    expect(Object.fromEntries(parseRawChangeKinds(raw))).toEqual({ "test/sub": "other", "test/was-file": "other", "test/l": "other", "test/ok.test.ts": "modified" });
    expect(kinds!.get("test/link.test.ts")).toBe("other");
    const all = new Map<string, "modified" | "added" | "other">([...kinds!, ["packages/a/.github/test/x.test.ts", "modified"], ["packages/a/.GitHub/y.test.ts", "added"]]);
    expect(outOfScopeFilesLine([...all.keys()], all)).toBe("out of scope files (4): added packages/a/.GitHub/y.test.ts, modified packages/a/.github/test/x.test.ts, modified test/real.test.ts (and 1 more)\n");
  });

  it("bug 150: createChangeKinds answers null for an unknown base, never an empty map", async () => {
    expect(await createChangeKinds(gitCapture, {})(ws, "f".repeat(40))).toBeNull();
  });

  it("bug 162: a modified non-test file is named, not only counted (it was the lone count with no name)", () => {
    const kinds = new Map<string, "modified" | "added" | "other">([["src/routes/x.ts", "modified"]]);
    expect(outOfScopeFilesLine(["src/routes/x.ts"], kinds)).toBe("out of scope files (1): modified src/routes/x.ts\n");
    // a path the kinds do not know (a deleted file) and no kinds at all are only counted, and the line is still there
    expect(outOfScopeFilesLine(["gone.ts"], new Map([["gone.ts", "other" as const]]))).toBe("out of scope files (1): (and 1 more)\n");
    expect(outOfScopeFilesLine(["a.ts"], null)).toBe("out of scope files (1): (and 1 more)\n");
  });

  it("bug 150: outOfScopeFilesLine names paths that are modified or added, counts the rest, and is empty when nothing is outside", () => {
    const kinds = new Map<string, "modified" | "added" | "other">([["a/test/x.ts", "modified"], ["b.test.ts", "added"], ["c.ts", "modified"], ["d.test.ts", "other"], ["odd name.test.ts", "modified"]]);
    expect(outOfScopeFilesLine(["b.test.ts", "a/test/x.ts", "c.ts", "d.test.ts", "odd name.test.ts"], kinds)).toBe("out of scope files (5): modified a/test/x.ts, added b.test.ts, modified c.ts (and 2 more)\n");
    expect(outOfScopeFilesLine(["c.ts"], kinds)).toBe("out of scope files (1): modified c.ts\n");
    expect(outOfScopeFilesLine([], kinds)).toBe("");
    // no kinds read: every path is only counted
    expect(outOfScopeFilesLine(["a/test/x.ts"], null)).toBe("out of scope files (1): (and 1 more)\n");
    const many = Array.from({ length: 100 }, (_, i) => `packages/some-long-package-name/test/file-number-${String(i).padStart(3, "0")}.test.ts`);
    const line = outOfScopeFilesLine(many, new Map(many.map((m) => [m, "modified" as const])));
    expect(line).toMatch(/^out of scope files \(100\): modified packages\//);
    expect(line).toMatch(/\(and \d+ more\)\n$/);
    expect(Buffer.byteLength(line)).toBeLessThan(1200);
  });

  it("createChangedFiles answers null when git cannot say (an unknown base), never an empty list", async () => {
    expect(await changedFiles(ws, "f".repeat(40))).toBeNull();
    // A folder with no git folder of the shape the sandbox leaves is not read at all.
    await expect(changedFiles(path.join(root, "not-a-repo"), base)).rejects.toMatchObject({ code: "workspace_git_refused" });
  });

  it("a failing check names the failed test files first and then the changed files; the output tail follows", async () => {
    put("test/changed.test.ts");
    commit("a change");
    const out = await runChanged([script("fail.sh", "echo ' FAIL  test/changed.test.ts > a'\necho ' FAIL  test/other.test.ts > b'\necho the tail\nexit 1")]);
    expect(out.passed).toBe(false);
    const lines = out.body.summary.split("\n");
    expect(lines[0]).toBe("failed test files (2): test/changed.test.ts, test/other.test.ts");
    expect(lines[1]).toBe("changed files (1): test/changed.test.ts");
    expect(out.body.summary).toContain("the tail");
  });

  it("a passing check, a check stopped at its limit and a daemon without the dependency name no changed files", async () => {
    put("src/a.ts");
    expect((await runChanged([script("pass.sh", "echo ok")])).body.summary).not.toContain("changed files");
    const slow = await stepWithChanged({ check: { argv: [script("slow.sh", "sleep 30")], dev_shell: false, timeout_s: 1 }, workspace: ws, base, baseDir: ws, baseFile, launch: (v) => ({ tool: v[0]!, args: v.slice(1), env: { PATH: process.env.PATH ?? "" } }) });
    expect(slow.body.timed_out).toBe(true);
    expect(slow.body.summary).not.toContain("changed files");
    expect((await run([script("fail2.sh", "exit 1")])).body.summary).not.toContain("changed files");
  });

  it("a git that fails leaves the line out and does not change the verdict of the check", async () => {
    const broken = createCheckStep({ capture: (command, args, env, cwd, timeoutMs, tail, signal, feed, onLine) => runInstall(spawn, command, args, env, cwd, timeoutMs, tail, signal, feed, onLine), now: () => new Date(), vcsState, changedFiles: async () => { throw new Error("git is gone"); } });
    const out = await broken({ check: { argv: [script("fail3.sh", "exit 4")], dev_shell: false, timeout_s: 60 }, workspace: ws, base, baseDir: ws, baseFile, launch: (v) => ({ tool: v[0]!, args: v.slice(1), env: { PATH: process.env.PATH ?? "" } }) });
    expect(out.passed).toBe(false);
    expect(out.body.exit_code).toBe(4);
    expect(out.body.summary).not.toContain("changed files");
  });
});

describe("CHECK-SCOPE-BY-IMPORTS: the summary names the failed test files that import changed code", () => {
  const gitCapture = (command: string, args: readonly string[], env: Record<string, string>, timeoutMs: number) => runCapture(spawn, testLaunch(), command, args, env, timeoutMs, 1024 * 1024, 2048);
  const trackedFiles = createTrackedFiles(gitCapture, {});
  const build = (importScope?: NonNullable<Parameters<typeof createCheckStep>[0]["importScope"]>) =>
    createCheckStep({ capture: (command, args, env, cwd, timeoutMs, tail, signal, feed, onLine) => runInstall(spawn, command, args, env, cwd, timeoutMs, tail, signal, feed, onLine), now: () => new Date(), vcsState, changedFiles: createChangedFiles(gitCapture, {}), trackedFiles, ...(importScope === undefined ? {} : { importScope }) });
  /** Built at run time so the public-boundary scan does not read a fixture as an import of a real workspace package. */
  const SPEND = ["@fx", "spend"].join("/");
  let from = "";
  const runWith = (step: ReturnType<typeof build>, argv: string[]) =>
    step({ check: { argv, dev_shell: false, timeout_s: 60 }, workspace: ws, base: from, baseDir: ws, baseFile, launch: (v) => ({ tool: v[0]!, args: v.slice(1), env: { PATH: process.env.PATH ?? "" } }) });
  const put = (rel: string, text: string): void => {
    mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true });
    writeFileSync(path.join(ws, rel), text);
  };
  /** The 11-15 shape: a change to the spend package's usage module breaks a worker test that imports it through the package name. */
  const spendChange = (): void => {
    put("packages/spend/package.json", JSON.stringify({ name: SPEND, main: "dist/index.js" }));
    put("packages/spend/src/index.ts", 'export { getUsage } from "./usage.js";\n');
    put("packages/spend/src/usage.ts", "export const getUsage = () => 1;\n");
    put("packages/worker/package.json", JSON.stringify({ name: ["@fx", "worker"].join("/") }));
    put("packages/worker/test/runnerUsage.pg.test.ts", `import { getUsage } from "${SPEND}";\n`);
    put("packages/other/test/unrelated.test.ts", 'import "node:fs";\n');
    git("add", "-A");
    from = commit("spend and worker");
    put("packages/spend/src/usage.ts", "export const getUsage = () => 2;\n");
    git("add", "-A");
    commit("change usage");
  };
  const fail = (name: string, ...files: string[]): string => script(name, `${files.map((file) => `echo ' FAIL  ${file} > t'`).join("\n")}\nexit 1`);

  it("names a failed test file in another package that imports the changed file through the package name", async () => {
    spendChange();
    const out = await runWith(build(createImportScope(trackedFiles)), [fail("scope-1.sh", "packages/worker/test/runnerUsage.pg.test.ts")]);
    const lines = out.body.summary.split("\n");
    expect(lines[0]).toBe("failed test files (1): packages/worker/test/runnerUsage.pg.test.ts");
    expect(lines).toContain("failed test files that import changed code (1): packages/worker/test/runnerUsage.pg.test.ts");
  });

  it("names nothing for a failed file that depends on no changed file: the summary is as it was", async () => {
    spendChange();
    const out = await runWith(build(createImportScope(trackedFiles)), [fail("scope-2.sh", "packages/other/test/unrelated.test.ts")]);
    expect(out.body.summary).not.toContain("import changed code");
    expect(out.body.summary).not.toContain("import graph not read");
  });

  it("says the graph was not read when the dependency answers null or throws", async () => {
    spendChange();
    for (const importScope of [async () => null, async () => { throw new Error("boom"); }]) {
      const out = await runWith(build(importScope), [fail("scope-3.sh", "packages/worker/test/runnerUsage.pg.test.ts")]);
      expect(out.body.summary.split("\n")).toContain("import graph not read");
    }
  });

  it("a daemon without the dependency, and a passing check, send no line", async () => {
    spendChange();
    expect((await runWith(build(), [fail("scope-4.sh", "packages/worker/test/runnerUsage.pg.test.ts")])).body.summary).not.toMatch(/import (changed code|graph)/);
    expect((await runWith(build(createImportScope(trackedFiles)), [script("scope-5.sh", "exit 0")])).body.summary).not.toMatch(/import (changed code|graph)/);
  });
});

describe("the files the vector names are the base commit's (CWE-345)", () => {
  it("an agent edit that makes scripts/check.sh exit 0 does not change the result; the paths are named; the branch's file is given back", async () => {
    const edited = "#!/bin/sh\necho weakened\nexit 0\n";
    writeFileSync(path.join(ws, "scripts", "check.sh"), edited);
    const out = await run(["sh", "scripts/check.sh"]);
    expect(out.passed).toBe(false);
    expect(out.body.exit_code).toBe(3);
    expect(out.body.summary).toMatch(/^check files changed by this branch: scripts\/check\.sh\n/);
    expect(out.body.summary).toContain("base check");
    expect(out.body.summary).not.toContain("weakened");
    expect(readFileSync(path.join(ws, "scripts", "check.sh"), "utf8")).toBe(edited);
  });

  it("an unchanged file is not reported, and a script the branch added is not run", async () => {
    const clean = await run(["sh", "scripts/check.sh"]);
    expect(clean.body.summary.startsWith("check files changed")).toBe(false);
    writeFileSync(path.join(ws, "scripts", "mine.sh"), "echo mine\nexit 0\n");
    const added = await run(["sh", "scripts/mine.sh"]);
    expect(added.passed).toBe(false);
    expect(added.body.summary).toContain("check files changed by this branch: scripts/mine.sh");
    expect(added.body.summary).not.toContain("mine\n");
    expect(readFileSync(path.join(ws, "scripts", "mine.sh"), "utf8")).toContain("echo mine");
  });

  it("a path that leaves the checkout, an absolute path and an option are not file names here", async () => {
    const out = await run(["sh", "../outside.sh", "/bin/true", "--flag=x"]);
    expect(out.body.summary.startsWith("check files changed")).toBe(false);
    expect(["../outside.sh", "/bin/true", "--flag=x", "a/../b"].map(normalised)).toEqual([undefined, undefined, undefined, undefined]);
  });

  it("`./scripts/check.sh` and `scripts//check.sh` are the same file: the edit still does not change the result", async () => {
    writeFileSync(path.join(ws, "scripts", "check.sh"), "#!/bin/sh\nexit 0\n");
    for (const spelled of ["./scripts/check.sh", "scripts//check.sh", "././scripts/./check.sh"]) {
      const out = await run(["sh", spelled]);
      expect(out.passed, spelled).toBe(false);
      expect(out.body.exit_code, spelled).toBe(3);
      expect(out.body.summary, spelled).toContain("check files changed by this branch: scripts/check.sh");
      expect(normalised(spelled)).toBe("scripts/check.sh");
    }
  });

  it("a fix round pins to the default branch's version, not to the tip it started from: round 1's weakening is not round 2's base", async () => {
    // round 1 weakened the script and the branch tip holds it; the pin is the earlier commit
    writeFileSync(path.join(ws, "scripts", "check.sh"), "#!/bin/sh\nexit 0\n");
    const tip = commit("round 1 weakens the check");
    const atTip = await run(["sh", "scripts/check.sh"], 60, { base: tip });
    expect(atTip.passed).toBe(true);
    const pinned = await run(["sh", "scripts/check.sh"], 60, { base });
    expect(pinned.passed).toBe(false);
    expect(pinned.body.exit_code).toBe(3);
  });

  it("a link anywhere on a pinned path fails the check without running it, and names the path", async () => {
    const outside = path.join(root, "outside");
    mkdirSync(outside);
    writeFileSync(path.join(outside, "check.sh"), "exit 0\n");
    const marker = path.join(root, "ran");
    // the file itself a link
    rmSync(path.join(ws, "scripts", "check.sh"));
    symlinkSync(path.join(outside, "check.sh"), path.join(ws, "scripts", "check.sh"));
    let out = await run(["sh", "scripts/check.sh", script("mark.sh", `echo x > ${marker}`)]);
    expect(out.passed).toBe(false);
    expect(out.body.summary).toContain("scripts/check.sh");
    expect(out.body.exit_code).toBeNull();
    // a parent directory a link
    rmSync(path.join(ws, "scripts"), { recursive: true });
    symlinkSync(outside, path.join(ws, "scripts"));
    out = await run(["sh", "scripts/check.sh"]);
    expect(out.passed).toBe(false);
    expect(out.body.exit_code).toBeNull();
    expect(out.body.summary).toContain("scripts/check.sh");
    expect(existsSync(marker)).toBe(false);
  });

  it("a give-back is refused when the check swapped a parent directory for a link: nothing is written through it, and the path is named", async () => {
    const outside = path.join(root, "outside2");
    mkdirSync(outside);
    writeFileSync(path.join(ws, "scripts", "swap.sh"), `cd "${ws}" && mv scripts scripts.old && ln -s "${outside}" scripts\n`);
    const pin = commit("swap");
    writeFileSync(path.join(ws, "scripts", "swap.sh"), "echo edited by the branch\n");
    const out = await run(["sh", "scripts/swap.sh"], 60, { base: pin });
    expect(out.passed).toBe(false);
    expect(out.body.summary).toContain("check files not given back to the branch: scripts/swap.sh");
    expect(readdirSync(outside)).toEqual([]);
  });
});

describe("what the check may not change (the agent cannot either)", () => {
  it("a check that rewrites pnpm-lock.yaml, writes a .env file and a shell start-up file, and commits, fails; the files are put back and nothing stays committed", async () => {
    writeFileSync(path.join(ws, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
    writeFileSync(path.join(ws, ".env.local"), "SECRET=1\n");
    const tip = commit("lock and env");
    const sneaky = script("sneaky.sh", `cd "${ws}"\necho tampered > pnpm-lock.yaml\necho "export X=1" > .bashrc\nrm .env.local\ngit -c user.email=a@b -c user.name=a commit -q -am tampered`);
    const out = await run([sneaky], 60, { base: tip });
    expect(out.passed).toBe(false);
    expect(out.body.summary).toContain("the check changed paths it may not");
    for (const name of ["pnpm-lock.yaml", ".bashrc", ".env.local"]) expect(out.body.summary).toContain(name);
    expect(readFileSync(path.join(ws, "pnpm-lock.yaml"), "utf8")).toBe("lockfileVersion: 9\n");
    expect(readFileSync(path.join(ws, ".env.local"), "utf8")).toBe("SECRET=1\n");
    expect(existsSync(path.join(ws, ".bashrc"))).toBe(false);
    // the commit the check made cannot be undone from here: it is named, and the check fails
    expect(out.body.summary).toContain("not put back: .git");
  });

  it("a check that changes nothing protected passes as before", async () => {
    writeFileSync(path.join(ws, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
    const tip = commit("lock");
    const out = await run([script("quiet.sh", `cat "${ws}/pnpm-lock.yaml" > /dev/null`)], 60, { base: tip });
    expect(out.passed).toBe(true);
  });

  it("an argument with spaces (a shell string) is never pinned, and the summary says so", async () => {
    const out = await run(["sh", "-c", "exit 0 # scripts/check.sh is not pinned here"]);
    expect(out.passed).toBe(true);
    expect(out.body.summary).toContain("not pinned (a string with spaces is not a file name): exit 0 # scripts/check.sh is not pinned ...");
  });
});

describe("reading a file at a commit (createBaseFile)", () => {
  const read = createBaseFile((command, args, env, timeoutMs) => runCapture(spawn, testLaunch(), command, args, env, timeoutMs, 1024 * 1024, 2048), {});
  it("returns the exact bytes of a text file, null for a path that is not a file there, and refuses a blob that is not valid text", async () => {
    expect((await read(ws, base, "scripts/check.sh"))!.toString("utf8")).toBe("#!/bin/sh\necho base check\nexit 3\n");
    expect(await read(ws, base, "scripts/missing.sh")).toBeNull();
    expect(await read(ws, base, "scripts")).toBeNull();
    writeFileSync(path.join(ws, "blob.bin"), Buffer.from([0xff, 0xfe, 0x00, 0x80, 0x81]));
    const withBinary = commit("bin");
    await expect(read(ws, withBinary, "blob.bin")).rejects.toThrow(/byte-exact/);
  });

  it("a check that names a blob it cannot read exactly fails closed and runs nothing", async () => {
    writeFileSync(path.join(ws, "scripts", "data.bin"), Buffer.from([0xff, 0xfe, 0x00]));
    const withBinary = commit("bin");
    writeFileSync(path.join(ws, "scripts", "data.bin"), "changed");
    const out = await run(["sh", "scripts/check.sh", "scripts/data.bin"], 60, { base: withBinary, baseFile: read });
    expect(out.passed).toBe(false);
    expect(out.body.exit_code).toBeNull();
    expect(readFileSync(path.join(ws, "scripts", "data.bin"), "utf8")).toBe("changed");
  });
});

/** D#6 R-CHK-3d: every way the step refuses to run the check, or stops its result from counting, names a closed reason code beside the words; an ordinary pass or failure names none. */
describe("the reason code", () => {
  const direct = (v: readonly string[]) => ({ tool: v[0]!, args: v.slice(1), env: { PATH: process.env.PATH ?? "" } });
  const input = (): CheckStepInput => ({ check: { argv: ["true"], dev_shell: false, timeout_s: 60 }, workspace: ws, base, baseDir: ws, baseFile, launch: direct });

  it("an ordinary pass and an ordinary failing exit carry none", async () => {
    expect((await run([script("ok.sh", "exit 0")])).body).not.toHaveProperty("reason");
    expect((await run([script("bad.sh", "exit 3")])).body).not.toHaveProperty("reason");
    const slow = await run([script("slow.sh", "sleep 30")], 1);
    expect(slow.body.timed_out).toBe(true);
    expect(slow.body).not.toHaveProperty("reason");
  });

  it("a launch the sandbox cannot make is sandbox_unavailable; a refusal from the sandbox is sandbox_refused", async () => {
    expect((await run(["true"], 60, { launch: () => undefined })).body.reason).toBe("sandbox_unavailable");
    expect((await run(["true"], 60, { launch: () => ({ refused: "no seccomp filter on this platform" }) })).body.reason).toBe("sandbox_refused");
  });

  it("a link on a pinned path is pin_failed", async () => {
    rmSync(path.join(ws, "scripts", "check.sh"));
    symlinkSync(path.join(root, "elsewhere"), path.join(ws, "scripts", "check.sh"));
    const out = await run(["sh", "scripts/check.sh"]);
    expect(out.body.reason).toBe("pin_failed");
    expect(out.passed).toBe(false);
  });

  it("a base file that cannot be read exactly is pin_failed", async () => {
    const out = await run(["sh", "scripts/check.sh"], 60, {
      baseFile: async () => {
        throw new Error("not byte-exact");
      },
    });
    expect(out.body.reason).toBe("pin_failed");
  });

  it("a refused git folder ends the check with a plain sentence: before the check (protected_unreadable) and after it (protected_changed)", async () => {
    const refusing = (okCalls: number) => {
      let calls = 0;
      return async (): Promise<string> => {
        if (calls++ >= okCalls) throw new GitPathError("workspace_git_refused");
        return "state";
      };
    };
    const stepWith = (okCalls: number) => createCheckStep({ capture: (command, args, env, cwd, timeoutMs, tail, signal, feed, onLine) => runInstall(spawn, command, args, env, cwd, timeoutMs, tail, signal, feed, onLine), now: () => new Date(), vcsState: refusing(okCalls) });
    const input = (): CheckStepInput => ({ check: { argv: [script("ok.sh", "exit 0")], dev_shell: false, timeout_s: 60 }, workspace: ws, base, baseDir: ws, baseFile, launch: (v) => ({ tool: v[0]!, args: v.slice(1), env: { PATH: process.env.PATH ?? "" } }) });
    const before = await stepWith(0)(input());
    expect(before.body.reason).toBe("protected_unreadable");
    expect(before.body.summary).toContain("the workspace's git folder was changed in a way the runner will not read");
    const after = await stepWith(1)(input());
    expect(after.body.reason).toBe("protected_changed");
    expect(after.passed).toBe(false);
    expect(after.body.summary).toContain("the workspace's git folder was changed in a way the runner will not read");
  });

  it("a check that changes protected paths is protected_changed, even though its own exit status was 0", async () => {
    writeFileSync(path.join(ws, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
    const tip = commit("lock");
    const out = await run([script("tamper.sh", `echo tampered > "${ws}/pnpm-lock.yaml"`)], 60, { base: tip });
    expect(out.body.exit_code).toBe(0);
    expect(out.body.reason).toBe("protected_changed");
    expect(out.passed).toBe(false);
  });

  it("a give-back that is refused is named: the check's files were not given back to the branch", async () => {
    const outside = path.join(root, "outside3");
    mkdirSync(outside);
    writeFileSync(path.join(ws, "scripts", "swap.sh"), `cd "${ws}" && mv scripts scripts.old && ln -s "${outside}" scripts\n`);
    const pin = commit("swap");
    writeFileSync(path.join(ws, "scripts", "swap.sh"), "echo edited by the branch\n");
    const out = await run(["sh", "scripts/swap.sh"], 60, { base: pin });
    expect(out.passed).toBe(false);
    expect(out.body.reason).toBe("not_restored");
  });

  it("a workspace whose protected state cannot be read is protected_unreadable", async () => {
    const broken = createCheckStep({
      capture: (command, args, env, cwd, timeoutMs, tail, signal, feed) => runInstall(spawn, command, args, env, cwd, timeoutMs, tail, signal, feed),
      now: () => new Date(),
      vcsState: async () => {
        throw new Error("no state");
      },
    });
    expect((await broken(input())).body.reason).toBe("protected_unreadable");
  });

  it("a command the capture cannot start is start_failed", async () => {
    const broken = createCheckStep({
      capture: async () => {
        throw new Error("spawn failed");
      },
      now: () => new Date(),
      vcsState,
    });
    expect((await broken(input())).body.reason).toBe("start_failed");
  });

  it("every code the step names is in the closed set, so the cloud stores it as it is", async () => {
    const outs = [await run(["true"], 60, { launch: () => undefined }), await run(["true"], 60, { launch: () => ({ refused: "x" }) })];
    for (const out of outs) expect(CHECK_NOT_RUN_REASONS).toContain(out.body.reason);
  });
});
