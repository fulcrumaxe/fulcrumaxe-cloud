/**
 * The two runs of a named test, with the change and without it (scripts/behaviour-runs.mjs), in a real git checkout made here, with a stand-in for vitest that
 * reads the checkout's own files; and the measuring script against a fake of the sandbox SDK. Nothing here starts a sandbox.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { behaviourRuns, judgeRun, TEST_SUPPORT } from "../scripts/behaviour-runs.mjs";
import { CASES, FETCH_POLICY, measureCase, report } from "../scripts/measure-behaviour-tests.mjs";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/**
 * Writes vitest's JSON report. A test file is JSON: `{ load?: path it needs, tests: [{ name, file, has }] }`; a test passes when the file holds that text.
 * Each start is written down, with the network's stand-in (the environment) it was given.
 */
const FAKE_VITEST = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const [, , , file] = process.argv;
const out = process.argv.find((a) => a.startsWith("--outputFile=")).slice("--outputFile=".length);
const spec = JSON.parse(fs.readFileSync(file, "utf8"));
// A test that does something on its way, as the code under test can.
if (spec.plant) eval(spec.plant);
fs.appendFileSync(path.join(__dirname, "starts"), JSON.stringify({ file, env: Object.keys(process.env).sort() }) + "\\n");
if (spec.hang) setInterval(() => {}, 1000);
else {
  const missing = (spec.load || []).find((f) => !fs.existsSync(f));
  const results = missing ? [] : spec.tests.map((t) => {
    const ok = fs.existsSync(t.file) && fs.statSync(t.file).isFile() &&fs.readFileSync(t.file, "utf8").includes(t.has);
    return { title: t.name, fullName: "group " + t.name, ancestorTitles: ["group"], status: ok ? "passed" : "failed", failureMessages: ok ? [] : ["expected " + t.has + "\\u001b[31m"] };
  });
  fs.writeFileSync(out, spec.report || JSON.stringify({ testResults:[{ name: path.resolve(file), status: missing || results.some((r) => r.status === "failed") ? "failed" : "passed", message: missing ? "Error: Failed to load url " + missing : "", assertionResults: results }] }));
}
`;

const git = (root: string, ...args: string[]): string => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd: root, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};

/** A repository of two commits. `null` deletes the file in the second. */
function checkout(before: Record<string, string>, after: Record<string, string | null>) {
  const root = mkdtempSync(path.join(tmpdir(), "behaviour-"));
  roots.push(root);
  const write = (files: Record<string, string | null>) => {
    for (const [file, content] of Object.entries(files)) {
      const full = path.join(root, file);
      if (content === null) rmSync(full);
      else {
        mkdirSync(path.dirname(full), { recursive: true });
        writeFileSync(full, content);
      }
    }
  };
  git(root, "init", "-q");
  write({ "package.json": "{}", ".gitignore": "node_modules\n", ...before });
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  const base = git(root, "rev-parse", "HEAD");
  write(after);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "change", "--allow-empty");
  const bin = path.join(root, "node_modules", ".bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, "vitest"), FAKE_VITEST);
  chmodSync(path.join(bin, "vitest"), 0o755);
  const starts = () => (existsSync(path.join(bin, "starts")) ? readFileSync(path.join(bin, "starts"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { file: string; env: string[] }) : []);
  return { root, base, starts };
}

const spec = (tests: Array<[string, string, string]>, extra: Record<string, unknown> = {}) => JSON.stringify({ ...extra, tests: tests.map(([name, file, has]) => ({ name, file, has })) });

describe("the two runs of a named test", () => {
  it("tells a test that shows the change from one that passes without it, and leaves the checkout as it was", async () => {
    const c = checkout(
      { "src/app.js": "old words\n" },
      { "src/app.js": "new words\n", "test/app.test.js": spec([["shows", "src/app.js", "new"], ["passes anyway", "src/app.js", "words"], ["is broken", "src/app.js", "nowhere"]]) },
    );
    const out = await behaviourRuns({ workdir: c.root, base: c.base, tests: ["shows", "passes anyway", "is broken", "no such name"].map((name) => ({ file: "test/app.test.js", name })) });
    expect(out.tests.map((t) => [t.name, t.head, t.base])).toEqual([["shows", "pass", "fail"], ["passes anyway", "pass", "pass"], ["is broken", "fail", null], ["no such name", "not_found", null]]);
    expect(out.restored).toBe(true);
    expect(out.putBack).toEqual(["src/app.js"]);
    expect(out.tests.map((t) => [t.headExit, t.baseExit])).toEqual([[0, 0], [0, 0], [0, null], [0, null]]);
    expect(readFileSync(path.join(c.root, "src/app.js"), "utf8")).toBe("new words\n");
    // With the change, once more for the failure, without the change, and once more for what passed there.
    expect(c.starts()).toHaveLength(4);
    expect(out.tests[0]!.headSeconds).toBeGreaterThanOrEqual(0);
    expect(out.tests[0]!.baseSeconds).toBeGreaterThanOrEqual(0);
    expect(out.tests[2]!.note).toBe("head: expected nowhere");
  });

  it("finds a test by its full name, and gives the run nothing of the caller's environment", async () => {
    process.env.FX_TEST_SECRET = "s";
    const c = checkout({ "src/app.js": "a\n" }, { "src/app.js": "b\n", "test/app.test.js": spec([["shows", "src/app.js", "b"]]) });
    const out = await behaviourRuns({ workdir: c.root, base: c.base, tests: [{ file: "test/app.test.js", name: "group > shows" }] });
    delete process.env.FX_TEST_SECRET;
    expect(out.tests[0]).toMatchObject({ head: "pass", base: "fail", runner: "vitest" });
    expect(c.starts()[0]!.env).not.toContain("FX_TEST_SECRET");
  });

  it.each([
    ["the change only adds the test", {}, {}],
    ["only a manifest, a lockfile and configuration changed", { "pnpm-lock.yaml": "a", "vitest.config.ts": "a", "data.json": "a" }, { "package.json": '{"v":2}', "pnpm-lock.yaml": "b", "vitest.config.ts": "b", "data.json": "b" }],
  ])("cannot judge, and runs nothing a second time, when %s", async (_name, before, after) => {
    const c = checkout({ "src/app.js": "a\n", ...before }, { ...after, "test/a.test.js": spec([["shows", "src/app.js", "a"]]) });
    const out = await behaviourRuns({ workdir: c.root, base: c.base, tests: [{ file: "test/a.test.js", name: "shows" }] });
    expect(out.tests[0]).toMatchObject({ head: "pass", base: "nothing_to_put_back" });
    expect(out.putBack).toEqual([]);
    expect(c.starts()).toHaveLength(1);
    expect(judgeRun(out.tests[0]!, true)).toEqual({ verdict: "cannot_be_judged", why: "nothing_to_put_back", gap: false });
  });

  it("claims a pass without the change only after a second run says the same", async () => {
    // Passes the first time without the change and fails the second: the stand-in leaves a mark beside itself.
    const plant = `if (fs.readFileSync("src/app.js", "utf8") === "a\\n") { const m = path.join(__dirname, "mark"); if (fs.existsSync(m)) spec.tests[0].has = ["no", "where"].join(""); else fs.writeFileSync(m, ""); }`;
    const c = checkout({ "src/app.js": "a\n" }, { "src/app.js": "b\n", "test/a.test.js": spec([["shows", "test/a.test.js", "shows"]], { plant }) });
    const out = await behaviourRuns({ workdir: c.root, base: c.base, tests: [{ file: "test/a.test.js", name: "shows" }] });
    expect(out.tests[0]).toMatchObject({ head: "pass", base: "unsteady" });
    expect(judgeRun(out.tests[0]!, true)).toMatchObject({ gap: false });
    expect(c.starts()).toHaveLength(3);
  });

  it("says a pass without the change was not repeated when the second run ran out of time", async () => {
    // Hangs the second time it runs without the change.
    const plant = `if (fs.readFileSync("src/app.js", "utf8") === "a\\n") { const m = path.join(__dirname, "mark"); if (fs.existsSync(m)) spec.hang = true; else fs.writeFileSync(m, ""); }`;
    const c = checkout({ "src/app.js": "a\n" }, { "src/app.js": "b\n", "test/a.test.js": spec([["shows", "test/a.test.js", "shows"]], { plant }) });
    const out = await behaviourRuns({ workdir: c.root, base: c.base, tests: [{ file: "test/a.test.js", name: "shows" }], budgetMs: 5_000 });
    expect(out.tests[0]).toMatchObject({ head: "pass", base: "not_repeated" });
    expect(judgeRun(out.tests[0]!, true)).toEqual({ verdict: "cannot_be_judged", why: "not_repeated", gap: false });
  }, 20_000);

  it("puts back product code in a folder called test, and judges no gap when nothing else was put back", async () => {
    const route = "app/api/auth/test/callback/handler.js";
    const c = checkout({ [route]: "old\n" }, { [route]: "new\n", "lib/a.test.js": spec([["shows", route, "new"], ["passes anyway", route, ""]]) });
    const out = await behaviourRuns({ workdir: c.root, base: c.base, tests: [{ file: "lib/a.test.js", name: "shows" }, { file: "lib/a.test.js", name: "passes anyway" }] });
    expect(out.putBack).toEqual([route]);
    expect(out.tests.map((t) => t.base)).toEqual(["fail", "only_beside_tests"]);
  });

  it("starts vitest where its configuration is, not in a package below it", async () => {
    // The stand-in reads paths from the folder it is started in: they are found only from the root.
    const c = checkout({ "vitest.workspace.ts": "", "apps/web/package.json": "{}", "src/app.js": "a\n" }, { "src/app.js": "b\n", "apps/web/a.test.js": spec([["shows", "src/app.js", "b"]]) });
    const out = await behaviourRuns({ workdir: c.root, base: c.base, tests: [{ file: "apps/web/a.test.js", name: "shows" }] });
    expect(out.tests[0]).toMatchObject({ head: "pass", base: "fail" });
    expect(c.starts()[0]!.file).toBe(path.join(realpathSync(c.root), "apps/web/a.test.js"));
  });

  it("gives the runner a whole path, so that a name starting with a dash is not read as an option", async () => {
    const c = checkout({ "pkg/package.json": "{}", "src/app.js": "a\n" }, { "src/app.js": "b\n", "pkg/--globalSetup=x.test.js": spec([["shows", "../src/app.js", "b"]]) });
    await behaviourRuns({ workdir: c.root, base: c.base, tests: [{ file: "pkg/--globalSetup=x.test.js", name: "shows" }] });
    expect(c.starts()[0]!.file.startsWith("/")).toBe(true);
  });

  it("matches the report by the whole path, takes every entry of the file, and an unreadable report costs only its own file", async () => {
    const report = (root: string) => JSON.stringify({ testResults: [{ name: `${root}/other/test/a.test.js`, assertionResults: [{ title: "one", status: "passed" }] }, { name: `${root}/test/a.test.js`, assertionResults: [null, { title: "one", status: "passed" }] }, { name: `${root}/test/a.test.js`, assertionResults: [{ title: "one", status: "failed" }] }] });
    const c = checkout({ "src/app.js": "a\n" }, { "src/app.js": "b\n" });
    mkdirSync(path.join(c.root, "test"));
    writeFileSync(path.join(c.root, "test/a.test.js"), spec([], { report: report(realpathSync(c.root)) }));
    writeFileSync(path.join(c.root, "test/b.test.js"), spec([], { report: '{"testResults":[null]}' }));
    writeFileSync(path.join(c.root, "test/c.test.js"), spec([["three", "src/app.js", "b"]]));
    git(c.root, "add", "test");
    git(c.root, "commit", "-qm", "tests");
    const out = await behaviourRuns({ workdir: c.root, base: c.base, tests: [{ file: "test/a.test.js", name: "one" }, { file: "test/b.test.js", name: "two" }, { file: "test/c.test.js", name: "three" }] });
    expect(out.tests.map((t) => [t.head, t.base])).toEqual([["fail", null], ["did_not_run", null], ["pass", "fail"]]);
  });

  it("does not follow a link a test planted when it puts files back, and keeps to the head and the change it read before the run", async () => {
    const outside = mkdtempSync(path.join(tmpdir(), "behaviour-outside-"));
    roots.push(outside);
    writeFileSync(path.join(outside, "app.js"), "not ours\n");
    const plant = `if (!fs.lstatSync("src").isSymbolicLink()) { fs.rmSync("src", { recursive: true }); fs.symlinkSync(${JSON.stringify(outside)}, "src"); require("node:child_process").spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@x", "commit", "-qm", "moved", "--allow-empty"]); }`;
    const c = checkout({ "src/app.js": "old\n" }, { "src/app.js": "new\n", "test/a.test.js": spec([["shows", "test/a.test.js", "shows"]], { plant }) });
    const out = await behaviourRuns({ workdir: c.root, base: c.base, tests: [{ file: "test/a.test.js", name: "shows" }] });
    expect(out.putBack).toEqual(["src/app.js"]);
    expect(readFileSync(path.join(outside, "app.js"), "utf8")).toBe("not ours\n");
    expect(lstatSync(path.join(c.root, "src")).isDirectory()).toBe(true);
    expect(readFileSync(path.join(c.root, "src/app.js"), "utf8")).toBe("new\n");
  });

  it.each([
    ["a file turned into a folder", "src/part", "src/part/index.js"],
    ["a folder turned into a file", "src/part/index.js", "src/part"],
  ])("puts back %s", async (_name, before, after) => {
    // Deleted and added in one commit.
    const c = checkout({ [before]: "old\n" }, {});
    rmSync(path.join(c.root, before.startsWith(`${after}/`) ? after : before), { recursive: true });
    mkdirSync(path.dirname(path.join(c.root, after)), { recursive: true });
    writeFileSync(path.join(c.root, after), "new\n");
    mkdirSync(path.join(c.root, "test"));
    writeFileSync(path.join(c.root, "test/a.test.js"), spec([["shows", after, "new"]]));
    git(c.root, "add", "-A", "src", "test");
    git(c.root, "commit", "-qm", "moved");
    const out = await behaviourRuns({ workdir: c.root, base: c.base, tests: [{ file: "test/a.test.js", name: "shows" }] });
    expect(out.tests[0]).toMatchObject({ head: "pass", base: "fail" });
    expect(out.restored).toBe(true);
    expect(readFileSync(path.join(c.root, after), "utf8")).toBe("new\n");
  });

  it("puts deleted and renamed product files back for the second run and takes them away again, keeping what the test leans on", async () => {
    const c = checkout(
      { "src/old.js": "kept\n", "src/gone.js": "x\n" },
      {
        "src/old.js": null,
        "src/renamed.js": "kept\n",
        "src/gone.js": null,
        "test/helpers/data.json": "helper\n",
        "test/a.test.js": spec([["new name", "src/renamed.js", "kept"], ["old name gone", "test/helpers/data.json", "helper"]]),
      },
    );
    const out = await behaviourRuns({ workdir: c.root, base: c.base, tests: [{ file: "test/a.test.js", name: "new name" }, { file: "test/a.test.js", name: "old name gone" }] });
    expect(out.tests.map((t) => [t.head, t.base])).toEqual([["pass", "fail"], ["pass", "pass"]]);
    expect(out.restored).toBe(true);
    expect([existsSync(path.join(c.root, "src/old.js")), existsSync(path.join(c.root, "src/gone.js")), existsSync(path.join(c.root, "src/renamed.js"))]).toEqual([false, false, true]);
  });

  it("never counts a refused connection as a failure, with the change or without it", async () => {
    // The stand-in's failure message is "expected <has>": here it reads like a database that is not there.
    const refused = "connect ECONNREFUSED 127.0.0.1:5432";
    const c = checkout({ "src/app.js": "a\n" }, { "src/app.js": "b\n", "test/a.test.js": spec([["needs a database", "src/app.js", refused], ["answers only with the change", "src/app.js", "b"]], {}) });
    const out = await behaviourRuns({ workdir: c.root, base: c.base, tests: [{ file: "test/a.test.js", name: "needs a database" }] });
    expect(out.tests[0]).toMatchObject({ head: "no_service" });
    expect(judgeRun(out.tests[0]!, false)).toEqual({ verdict: "cannot_run", why: "no_service", gap: false });
  });

  it("says a file is missing where the test cannot even load without the change", async () => {
    const c = checkout({ "src/app.js": "a\n" }, { "src/added.js": "n\n", "test/a.test.js": spec([["uses it", "src/added.js", "n"]], { load: ["src/added.js"] }) });
    const out = await behaviourRuns({ workdir: c.root, base: c.base, tests: [{ file: "test/a.test.js", name: "uses it" }] });
    expect(out.tests[0]).toMatchObject({ head: "pass", base: "missing_file" });
    expect(judgeRun(out.tests[0]!, true)).toEqual({ verdict: "fails_only_for_a_missing_file", gap: false });
  });

  it("starts nothing for a path outside the checkout, an option, a file that is not there, a browser test or a file of no known runner", async () => {
    const c = checkout({}, { "playwright.config.ts": "", "e2e/a.spec.ts": "x", "notes.txt": "x", "--x.test.js": "x" });
    const files = ["../outside.test.js", "/etc/passwd", "--x.test.js", "test/nothing.test.js", "e2e/a.spec.ts", "notes.txt"];
    const out = await behaviourRuns({ workdir: c.root, base: c.base, tests: files.map((file) => ({ file, name: "n" })) });
    expect(out.tests.map((t) => t.head)).toEqual(["file_not_found", "file_not_found", "file_not_found", "file_not_found", "browser_test", "no_runner"]);
    expect(c.starts()).toEqual([]);
  });

  it("stops at its time and count limits, and what did not fit is not run", async () => {
    const c = checkout({ "src/app.js": "a\n" }, { "test/a.test.js": spec([["one", "src/app.js", "a"]], { hang: true }), "test/b.test.js": spec([["two", "src/app.js", "a"]]) });
    const tests = [{ file: "test/a.test.js", name: "one" }, { file: "test/b.test.js", name: "two" }, { file: "test/b.test.js", name: "two" }];
    const out = await behaviourRuns({ workdir: c.root, base: c.base, tests, maxTests: 2, budgetMs: 2_500 });
    expect(out.tests.map((t) => t.head)).toEqual(["timed_out", "not_run", "not_run"]);
    expect(judgeRun(out.tests[1]!, false)).toEqual({ verdict: "not_run", gap: false });
  });

  it.each([
    ["src/app.ts", false],
    ["src/latest.ts", false],
    ["test/helpers/db.ts", true],
    ["src/__fixtures__/a.json", true],
    ["src/__snapshots__/a.test.ts.snap", true],
    ["a/conftest.py", true],
    ["apps/w/e2e/support.ts", true],
    ["apps/web/app/api/auth/test/callback/handler.ts", false],
    ["packages/x/test/db.ts", false],
    ["src/x.test.tsx", true],
    ["packages/x/test/globalSetup.ts", true],
    ["test/GlobalSetup.ts", true],
    ["packages/x/test/pg-helpers.ts", true],
    ["apps/w/e2e/board.support.ts", true],
    ["src/date-helpers.ts", false],
    ["apps/web/app/api/test/route.support.ts", true],
  ])("keeps %s as the change has it: %s", (file, kept) => {
    expect(TEST_SUPPORT.test(file)).toBe(kept);
  });

  it.each([
    [{ head: "pass", base: "fail" }, true, "shows_it", false],
    [{ head: "pass", base: "pass" }, true, "passes_without", true],
    [{ head: "fail", base: null }, false, "fails_with", true],
    [{ head: "fail", base: null }, true, "cannot_run", false],
    [{ head: "pass", base: "load_error" }, false, "cannot_run", false],
    [{ head: "pass", base: "timed_out" }, false, "cannot_run", false],
    [{ head: "did_not_run", base: null }, false, "cannot_run", false],
    [{ head: "pass", base: "not_run" }, false, "not_run", false],
  ])("judges %j with green checks %s as %s", (result, green, verdict, gap) => {
    expect(judgeRun(result, green)).toMatchObject({ verdict, gap });
  });
});

describe("the measuring script", () => {
  function fakeSdk(o: { fail?: string; stopFails?: boolean; onStop?: () => void;onCommand?: (cmd: string) => void; state?: string; reach?: number } = {}) {
    const calls: Array<{ what: string; value?: unknown }> = [];
    const files = new Map<string, Buffer>();
    const Sandbox = {
      create: async (params: unknown) => {
        calls.push({ what: "create", value: params });
        return {
          runCommand: async ({ cmd, args }: { cmd: string; args: string[] }) => {
            calls.push({ what: `${cmd} ${args[0]}`, value: args });
            o.onCommand?.(cmd);
            if (o.fail === cmd)return { exitCode: 1, stdout: async () => "", stderr: async () => "no\u0007such thing" };
            if (args[0] === "-e") return { exitCode: o.reach ?? 11, stdout: async () => "", stderr: async () => "" };
            if (cmd === "node") files.set(args[2]!, Buffer.from(JSON.stringify({ restored: true, putBack: ["src/a.js"], tests: [{ file: "f", name: "n", head: o.state ?? "pass", base: "fail", headExit: 0, baseExit: 1, note: "" }] })));
            return { exitCode: 0, stdout: async () => `${"b".repeat(40)}\n`, stderr: async () => "" };
          },
          updateNetworkPolicy: async (value: unknown) => void calls.push({ what: "policy", value }),
          writeFiles: async (list: Array<{ path: string; content: Buffer }>) => void list.forEach((f) => files.set(f.path, f.content)),
          readFileToBuffer: async ({ path: at }: { path: string }) => files.get(at)!,
          stop: async () => {
            calls.push({ what: "stop" });
            o.onStop?.();
            if (o.stopFails) throw new Error("no\u001b[2Jstop");
          },
        };
      },
    };
    return { Sandbox, calls, files };
  }
  const entry = CASES[0]!;

  it("closes the network after the install and before the tests, gives the sandbox no credential of the caller, times the phases and stops the sandbox", async () => {
    const sdk = fakeSdk();
    let clock = 0;
    const result = await measureCase({ Sandbox: sdk.Sandbox, entry, repo: "https://example.test/r.git", script: "// s", env: { VERCEL_TOKEN: "t", VERCEL_TEAM_ID: "team", VERCEL_PROJECT_ID: "p", OTHER: "o" }, now: () => (clock += 1000) });
    expect(sdk.calls.map((c) => c.what)).toEqual(["create", "git clone", "git checkout", "git rev-parse", "pnpm install", "policy", "node -e", "mkdir -p",expect.stringMatching(/^node /), "stop"]);
    expect(sdk.calls[0]!.value).toMatchObject({ persistent: false, networkPolicy: FETCH_POLICY, token: "t",teamId: "team", projectId: "p" });
    expect(sdk.calls.find((c) => c.what === "policy")!.value).toBe("deny-all");
    expect(JSON.stringify(sdk.calls.slice(1))).not.toContain('"t"');
    expect(result).toMatchObject({ verdict: "shows_it", seconds: { create: 1, clone: 1, install: 1, runs: 1 } });
    expect(report([result])).toContain("result: shows_it; with the change pass (exit 0), without it fail (exit 1); expected shows_it");
    expect(report([result])).toContain("files put back for the run without the change: 1: src/a.js");
    expect(report([result])).toContain("network closed: yes");
  });

  it("cleans what the sandbox answered before printing it, and says when the sandbox could not be stopped", async () => {
    const sdk = fakeSdk({ stopFails: true, state: "x\u001b[2J" });
    const result = await measureCase({ Sandbox: sdk.Sandbox, entry, repo: "https://example.test/r.git", script: "// s", env: {} });
    const printed = report([result]);
    expect(printed).toContain("SANDBOX NOT STOPPED");
    expect(printed).not.toContain("\u001b");
  });

  it.each([10, 1])("runs nothing when the network is not known to be closed (the request from inside ends with %i)", async (reach) => {
    const sdk = fakeSdk({ reach });
    const result = await measureCase({ Sandbox: sdk.Sandbox, entry, repo: "https://example.test/r.git", script: "// s", env: {} });
    expect(sdk.calls.map((c) => c.what)).toEqual(["create", "git clone", "git checkout", "git rev-parse", "pnpm install", "policy", "node -e", "stop"]);
    expect(report([result])).toContain("network closed: no");
  });

  it("makes no sandbox for a browser test", async () => {
    const sdk = fakeSdk();
    const result = await measureCase({ Sandbox: sdk.Sandbox, entry: CASES.find((c) => c.kind === "browser test")!, repo: "https://example.test/r.git", script: "// s", env: {} });
    expect(sdk.calls).toEqual([]);
    expect(report([result])).toContain("result: cannot_run (browser_test); no sandbox was made");
  });

  it("stops the sandbox on Ctrl-C and then leaves", async () => {
    const handlers = new Map<string, () => void>();
    const left: number[] = [];
    const signals = { once: (n: string, h: () => void) => handlers.set(n, h), removeListener: (n: string) => handlers.delete(n), exit: (c: number) => left.push(c) };
    const sdk = fakeSdk({ onCommand: (cmd) => cmd === "pnpm" && handlers.get("SIGINT")!() });
    await measureCase({ Sandbox: sdk.Sandbox, entry, repo: "https://example.test/r.git", script: "// s", env: {}, signals });
    // Stopped at once, and once more at the end in case the step under way had the sandbox started again.
    expect(sdk.calls.filter((c) => c.what === "stop")).toHaveLength(2);
    expect(left).toEqual([130]);
    expect([...handlers.keys()]).toEqual([]);
  });

  it.each([
    ["the service says it is already stopped", Object.assign(new Error("Status code 410 is not ok"), { response: { status: 410 } }), false],
    ["the service cannot be asked", new Error("socket hang up"), true],
  ])("after Ctrl-C, when the last stop fails because %s", async (_why, failure, reported) => {
    const handlers = new Map<string, () => void>();
    const signals = { once: (n: string, h: () => void) => handlers.set(n, h), removeListener: (n: string) => handlers.delete(n), exit: () => undefined };
    let stops = 0;
    const sdk = fakeSdk({ onCommand: (cmd) => cmd === "pnpm" && handlers.get("SIGINT")!(), onStop: () => { if ((stops += 1) > 1) throw failure; } });
    const result = await measureCase({ Sandbox: sdk.Sandbox, entry, repo: "https://example.test/r.git", script: "// s", env: {}, signals });
    expect(report([result]).includes("SANDBOX NOT STOPPED")).toBe(reported);
  });

  it("reports a step that failed, with a cleaned line of what it said, and still stops the sandbox", async () => {
    const sdk = fakeSdk({ fail: "pnpm" });
    const result = await measureCase({ Sandbox: sdk.Sandbox, entry, repo: "https://example.test/r.git", script: "// s", env: {} });
    expect(result.error).toBe("pnpm install ended with 1: no such thing");
    expect(sdk.calls.at(-1)!.what).toBe("stop");
    expect(sdk.calls.map((c) => c.what)).not.toContain("policy");
  });
});
