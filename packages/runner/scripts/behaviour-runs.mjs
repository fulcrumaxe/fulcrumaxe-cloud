// Runs named tests of a change twice in a checkout of its head: once as it is, once with every file that is not a test put back to the base commit. A test
// that shows a behaviour passes with the change and fails without it. No dependencies: the file is copied into a sandbox and started with `node`.
//
//   node behaviour-runs.mjs <input.json>
//
// The answer is printed on stdout; a test's own output goes nowhere.
//
// input: { workdir, base, tests: [{ file, name }], maxTests?, budgetMs? }
// The checkout is left as it was found. Only the test runner's own report is read; what a test prints goes nowhere.
//
// WHAT A RESULT IS WORTH: the code under test can write it. The tests run as the same user as this script, a process a test starts can outlive its run, and
// it can change this script, the checkout or the output before and during the second run. So a result may hold something for a person, and it never counts
// as proof that lets something through.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const MAX_TESTS = 20;
export const BUDGET_MS = 10 * 60_000;
const MAX_REPORT_BYTES = 5 * 1024 * 1024;
const MAX_NOTE = 300;
const MAX_PATH = 500;

/**
 * Test files, and what a test leans on: these stay as the change has them when the rest is put back. Told by the file's name and by the folders kept for
 * helpers, fixtures, snapshots and mocks, never by a folder that is only called "test": product code can live in one (a route named `test`). Directly in a
 * test folder, a global setup and a file named `*-helpers` or `*.support` are a test's own too.
 */
export const TEST_SUPPORT = /(^|\/)(__tests__|__mocks__|__fixtures__|__snapshots__|fixtures|testdata|test-utils|test-support)\/|(^|\/)(tests?|e2e|spec|testing)\/(helpers?|support|utils?|mocks|setup)\/|(^|\/)(tests?|e2e|spec|testing)\/(helpers?|support|utils?|setup|[Gg]lobal-?[Ss]etup|[^/]+-helpers|[^/]+\.support)\.[a-z]+$|\.(test|spec)\.[a-z]+$|\.snap$|_test\.(go|py|rb|[cm]?[jt]sx?)$|(^|\/)(tests?|test-helpers|test-setup|conftest)\.(py|[cm]?[jt]sx?)$|(^|\/)test_[^/]+\.py$/;
/** Code, whose absence a test could notice. A manifest, lockfile or configuration put back changes nothing that is installed or built for the second run. */
const CODE = /\.([cm]?[jt]sx?|py|go|rb|rs|java|kt|php|cs|swift|css|scss|html|sql|vue|svelte)$/;
const CONFIGURATION = /(^|\/)([^/]*\.(config|workspace)\.[a-z]+|\.[^/]+)$|\.d\.[cm]?ts$/;
/** A folder where a file may be a test's own or the product's. */
const BESIDE_TESTS = /(^|\/)(tests?|e2e|spec|testing)\//;
/** A connection that was not there (the network is closed and no service runs): the test cannot be judged here, and is never counted as failing. */
const NO_SERVICE = /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|EADDRNOTAVAIL|getaddrinfo|socket hang up|fetch failed|connection ?refused|could not connect/i;
/** A test that ran out of its own time may have been waiting for such a service. */
const SLOW = /Test timed out in|Hook timed out in|Exceeded timeout of/i;
const failure = (message) => (NO_SERVICE.test(message) ? "no_service" : SLOW.test(message) ? "timed_out" : null);
const MISSING_FILE = /Cannot find module|Cannot find package|Failed to load url|Failed to resolve import|ERR_MODULE_NOT_FOUND|ModuleNotFoundError|No module named/i;
const PLAYWRIGHT_CONFIGS = ["ts", "js", "mjs", "cjs", "mts"].map((x) => `playwright.config.${x}`);
const JEST_CONFIGS = ["ts", "js", "mjs", "cjs", "json"].map((x) => `jest.config.${x}`);
const VITEST_CONFIGS = ["vitest.config", "vitest.workspace", "vite.config"].flatMap((name) => ["ts", "js", "mjs", "cjs", "mts"].map((x) => `${name}.${x}`));

/** A report's message: one line, no control or invisible characters, cut. */
const note = (value) => Array.from(String(value ?? "").replace(/\u001b\[[0-9;]*m/g, "").replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim()).slice(0, MAX_NOTE).join("");

function git(workdir, args) {
  const r = spawnSync("git", ["-c", "core.quotePath=false", ...args], { cwd: workdir, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed`);
  return r.stdout;
}

/** `[status, path]` of every file the change touched; a rename is its deletion and its addition. */
export function changedFiles(workdir, base, head = "HEAD") {
  const parts = git(workdir, ["diff", "--name-status", "--no-renames", "-z", base, head]).toString().split("\0");
  const out = [];
  for (let i = 0; i + 1 < parts.length; i += 2) out.push([parts[i], parts[i + 1]]);
  return out;
}

/** What is at a path itself, a link not followed; undefined for nothing. */
function at(full) {
  try {
    return lstatSync(full);
  } catch {
    return undefined;
  }
}

/** The folders between the checkout and a file, outermost first. */
function folders(workdir, file) {
  const out = [];
  for (let dir = path.dirname(path.join(workdir, file)); dir !== workdir && dir !== path.dirname(dir); dir = path.dirname(dir)) out.unshift(dir);
  return out;
}

/** Takes the file away, and the folders that leaves empty. Where one of them is not a real folder there is nothing of ours below it: a link is never followed. */
function takeAway(workdir, file) {
  const dirs = folders(workdir, file);
  if (!dirs.every((dir) => at(dir)?.isDirectory())) return;
  const full = path.join(workdir, file);
  const found = at(full);
  if (found !== undefined && !found.isDirectory()) rmSync(full, { force: true });
  for (const dir of dirs.reverse()) {
    try {
      rmdirSync(dir);
    } catch {
      return; // not empty
    }
  }
}

/** Writes the file as it is in `commit`, where that commit has it. Whatever stands in its way (a link, a file for a folder, a folder for a file) is removed. */
function write(workdir, commit, file) {
  const entry = git(workdir, ["ls-tree", "-z", commit, "--", file]).toString();
  const mode = entry.slice(0, 6);
  if (entry === "" || mode === "160000" || mode === "040000") return;
  const content = git(workdir, ["cat-file", "blob", `${commit}:${file}`]);
  for (const dir of folders(workdir, file)) {
    if (at(dir)?.isDirectory()) continue;
    rmSync(dir, { force: true });
    mkdirSync(dir);
  }
  const full = path.join(workdir, file);
  rmSync(full, { recursive: true, force: true });
  if (mode === "120000") return symlinkSync(content.toString(), full);
  writeFileSync(full, content);
  chmodSync(full, mode === "100755" ? 0o755 : 0o644);
}

/** Makes these paths what they are in `commit`. Returns those that could not be. */
function putBack(workdir, commit, files) {
  const failed = new Set();
  for (const step of [(file) => takeAway(workdir, file), (file) => write(workdir, commit, file)]) {
    for (const file of files) {
      try {
        step(file);
      } catch {
        failed.add(file);
      }
    }
  }
  return [...failed];
}

/** A path inside the checkout, tracked at its head, that cannot be read as an option. */
function usable(workdir, file) {
  if (typeof file !== "string" || file.length === 0 || file.length > MAX_PATH || file.includes("\0")) return false;
  if (path.isAbsolute(file) || file.startsWith("-") || file.split("/").includes("..")) return false;
  if (spawnSync("git", ["cat-file", "-e", `HEAD:${file}`], { cwd: workdir }).status !== 0) return false;
  try {
    return lstatSync(path.join(workdir, file)).isFile();
  } catch {
    return false;
  }
}

function upward(root, from, has) {
  for (let dir = from; ; dir = path.dirname(dir)) {
    if (has(dir)) return dir;
    if (dir === root || dir === path.dirname(dir)) return undefined;
  }
}

/** The runner for a test file and the folder it is started in, or why there is none. */
export function runnerFor(workdir, file) {
  const full = path.join(workdir, file);
  const dir = path.dirname(full);
  if (file.endsWith(".py")) {
    const home = upward(workdir, dir, (d) => ["pyproject.toml", "pytest.ini", "setup.cfg", "tox.ini"].some((c) => existsSync(path.join(d, c)))) ?? workdir;
    return { kind: "pytest", dir: home, command: ["python3", "-m", "pytest"] };
  }
  if (!/\.[cm]?[jt]sx?$/.test(file)) return { why: "no_runner" };
  const configured = upward(workdir, dir, (d) => PLAYWRIGHT_CONFIGS.some((c) => existsSync(path.join(d, c))));
  // Beside a browser configuration, the files of its `e2e` folder (or a `.spec` of it) are browser tests; the app does not run those yet.
  if (configured !== undefined && /(^|\/)e2e\//.test(file)) return { why: "browser_test" };
  const home = upward(workdir, dir, (d) => existsSync(path.join(d, "package.json")));
  if (home === undefined) return { why: "no_runner" };
  const bin = (name) => {
    const at = upward(workdir, home, (d) => existsSync(path.join(d, "node_modules", ".bin", name)));
    return at === undefined ? undefined : path.join(at, "node_modules", ".bin", name);
  };
  const jestHome = upward(workdir, dir, (d) => JEST_CONFIGS.some((c) => existsSync(path.join(d, c))));
  const jest = bin("jest");
  if (jest !== undefined && (jestHome !== undefined || bin("vitest") === undefined)) return { kind: "jest", dir: jestHome ?? home, command: [jest] };
  const vitest = bin("vitest");
  // Vitest is started where its configuration is: from a folder below a workspace file it reads that file's paths from the wrong place and does not start.
  const configHome = upward(workdir, dir, (d) => VITEST_CONFIGS.some((c) => existsSync(path.join(d, c))));
  if (vitest !== undefined) return { kind: "vitest", dir: configHome ?? home, command: [vitest, "run"] };
  return { why: "no_runner" };
}

function start(command, args, cwd, ms) {
  return new Promise((resolve) => {
    let timedOut = false;
    const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? tmpdir(), LANG: "C.UTF-8", CI: "true", FORCE_COLOR: "0" };
    const child = spawn(command[0], [...command.slice(1), ...args], { cwd, env, stdio: "ignore", detached: true });
    const stop = () => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, ms);
    const done = (code) => {
      clearTimeout(timer);
      // Whatever the run left behind goes with it.
      if (child.pid !== undefined) stop();
      resolve({ timedOut, exit: typeof code === "number" ? code : null });
    };
    child.on("error", done);
    child.on("close", done);
  });
}

function reportText(file) {
  try {
    return lstatSync(file).isFile() && lstatSync(file).size <= MAX_REPORT_BYTES ? readFileSync(file, "utf8") : undefined;
  } catch {
    return undefined;
  }
}

const unescaped = (text) => text.replace(/&(lt|gt|quot|apos|amp);/g, (_, name) => ({ lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" })[name]);

/** vitest and jest write the same shape; pytest writes JUnit XML. `{ tests: [{ names, status, message }], loadError }`, or undefined for no report. */
function readReport(kind, text, testFile) {
  if (text === undefined) return undefined;
  if (kind === "pytest") {
    const tests = [];
    let loadError;
    // Cut into entries by hand: a pattern over the whole report takes the square of its size on one that is not closed.
    for (const chunk of text.split("<testcase").slice(1)) {
      const tagEnd = chunk.indexOf(">");
      if (tagEnd < 0 || !/^[\s/>]/.test(chunk)) continue;
      const attrs = chunk.slice(0, tagEnd);
      const close = attrs.endsWith("/") ? tagEnd + 1 : chunk.indexOf("</testcase>", tagEnd);
      if (close < 0) continue;
      const body = chunk.slice(tagEnd + 1, close);
      const attr = (name) => unescaped(new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)?.[1] ?? "");
      const bad = /<(failure|error)\b/.test(body);
      const message = bad ? unescaped(body) : "";
      if (bad && /collection failure/.test(message)) loadError = message;
      const name = attr("name");
      const group = attr("classname").split(".").at(-1);
      const bracket = name.endsWith("]") ? name.indexOf("[") : -1;
      tests.push({ names: [name, bracket < 0 ? name : name.slice(0, bracket), `${group}::${name}`], status: bad ? "fail" : /<skipped\b/.test(body) ? "skipped" : "pass", message });
    }
    return { tests, loadError };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  // The whole path, not its end; a file run by several projects has an entry for each.
  const suites = (Array.isArray(parsed?.testResults) ? parsed.testResults : []).filter((s) => s?.name === testFile);
  if (suites.length === 0) return undefined;
  const assertions = suites.flatMap((s) => (Array.isArray(s.assertionResults) ? s.assertionResults : [])).filter((a) => a !== null && typeof a === "object");
  const tests = assertions.map((a) => {
    const chain = [...(Array.isArray(a.ancestorTitles) ? a.ancestorTitles : []), a.title].filter((s) => typeof s === "string" && s !== "");
    return {
      names: [a.title, a.fullName, chain.join(" > "), chain.join(" ")],
      status: a.status === "passed" ? "pass" : a.status === "failed" ? "fail" : "skipped",
      message: (Array.isArray(a.failureMessages) ? a.failureMessages : []).join(" "),
    };
  });
  const failedSuite = suites.find((s) => s.status === "failed");
  return { tests, loadError: tests.length === 0 && failedSuite !== undefined ? String(failedSuite.message ?? "") : undefined };
}

/** One run of one test file: what each wanted name did. */
async function runFile(runner, workdir, file, names, ms, scratch, count) {
  if (ms < 2_000) return names.map(() => ({ state: "not_run" }));
  const report = path.join(scratch, `report-${count}`);
  // The whole path: a path from the runner's folder could begin with "-" and be read as an option.
  const full = path.join(workdir, file);
  const args = runner.kind === "vitest"
    ? [full, "--reporter=json", `--outputFile=${report}`, "--retry=0", "--coverage.enabled=false"]
    : runner.kind === "jest"
      ? ["--json", `--outputFile=${report}`, "--ci", "--runTestsByPath", full]
      : [full, "-q", "-p", "no:cacheprovider", `--junitxml=${report}`];
  const { timedOut, exit } = await start(runner.command, args, runner.dir, ms);
  if (timedOut) return names.map(() => ({ state: "timed_out" }));
  const read = readReport(runner.kind, reportText(report), full);
  if (read === undefined) return names.map(() => ({ state: "did_not_run", exit }));
  const state = (name) => {
    if (read.loadError !== undefined) return { state: failure(read.loadError) ?? (MISSING_FILE.test(read.loadError) ? "missing_file" : "load_error"), note: note(read.loadError) };
    // A name may stand for several runs of it (parameters, projects): one failing is a failure. An `it.each` title written with placeholders (`adds %i`) is
    // not matched, the report holds the filled-in one; it comes out as not found.
    const hits = read.tests.filter((t) => t.names.includes(name));
    const bad = hits.find((t) => t.status === "fail");
    if (bad) return { state: failure(bad.message) ?? (MISSING_FILE.test(bad.message) ? "missing_file" : "fail"), note: note(bad.message) };
    if (hits.some((t) => t.status === "pass")) return { state: "pass" };
    return { state: hits.length > 0 ? "skipped" : "not_found" };
  };
  return names.map((name) => ({ ...state(name), exit }));
}

/**
 * `{ tests: [{ file, name, runner, head, base, headExit, baseExit, note }], putBack, restored }`; `head` and `base` are a state above, or why the test was not
 * started; the exit codes are those of the run of its file; `putBack` names the files that were at the base commit for the run without the change.
 */
export async function behaviourRuns({ workdir, base, tests, maxTests = MAX_TESTS, budgetMs = BUDGET_MS }) {
  const root = realpathSync(path.resolve(workdir));
  if (!/^[0-9a-f]{40}$/.test(base)) throw new Error("base must be a full commit id");
  // Both read before anything of the change has run: a test may move HEAD or write to the repository.
  const headCommit = git(root, ["rev-parse", "HEAD"]).toString().trim();
  const changed = changedFiles(root, base, headCommit).map(([, file]) => file);
  const until = Date.now() + budgetMs;
  const left = () => until - Date.now();
  const scratch = mkdtempSync(path.join(tmpdir(), "fx-behaviour-"));
  const out = tests.map((t, i) => {
    const entry = { file: String(t?.file ?? "").slice(0, MAX_PATH), name: String(t?.name ?? "").slice(0, MAX_PATH), runner: null, head: null, base: null, headExit: null, baseExit: null, headSeconds: null, baseSeconds: null, note: "" };
    if (i >= maxTests) entry.head = "not_run";
    else if (!usable(root, t?.file)) entry.head = "file_not_found";
    return entry;
  });
  const groups = new Map();
  for (const entry of out.filter((e) => e.head === null)) {
    const runner = runnerFor(root, entry.file);
    if (runner.why !== undefined) {
      entry.head = runner.why;
      continue;
    }
    entry.runner = runner.kind;
    if (!groups.has(entry.file)) groups.set(entry.file, { runner, entries: [] });
    groups.get(entry.file).entries.push(entry);
  }
  let count = 0;
  const run = async (file, runner, entries, side) => {
    // One file's report or run that cannot be read costs that file's tests and no others.
    const from = Date.now();
    const got = await runFile(runner, root, file, entries.map((e) => e.name), left(), scratch, (count += 1)).catch(() => entries.map(() => ({ state: "did_not_run" })));
    const seconds = (Date.now() - from) / 1000;
    got.forEach((result, i) => {
      // The time of the file's run, a second look included.
      entries[i][`${side}Seconds`] = Math.round(((entries[i][`${side}Seconds`] ?? 0) + seconds) * 10) / 10;
      entries[i][side] = result.state;
      entries[i][`${side}Exit`] = result.exit ?? null;
      if (result.note) entries[i].note = `${side}: ${result.note}`;
    });
  };
  let reverted = [];
  try {
    for (const [file, { runner, entries }] of groups) {
      await run(file, runner, entries, "head");
      // A failure with the change is run once more before it counts.
      const failed = entries.filter((e) => e.head === "fail");
      if (failed.length > 0 && left() >= 2_000) {
        failed.forEach((e) => (e.note = ""));
        await run(file, runner, failed, "head");
      }
    }
    // Only what passed with the change can say anything without it.
    const again = [...groups].map(([file, g]) => [file, g.runner, g.entries.filter((e) => e.head === "pass")]).filter(([, , entries]) => entries.length > 0);
    if (again.length > 0) {
      const product = changed.filter((file) => !TEST_SUPPORT.test(file) && !groups.has(file));
      const code = product.filter((file) => CODE.test(file) && !CONFIGURATION.test(file));
      // With no code to put back the second run would only repeat the first.
      if (code.length === 0) for (const [, , entries] of again.splice(0)) entries.forEach((e) => (e.base = "nothing_to_put_back"));
      try {
        const failed = again.length === 0 ? [] : putBack(root, base, product);
        if (again.length > 0) reverted = product.filter((file) => !failed.includes(file));
        for (const [file, runner, entries] of again) {
          // With a file still as the change has it, a second run would say nothing about the change.
          if (failed.length > 0) {
            entries.forEach((e) => Object.assign(e, { base: "did_not_run", note: "base: a file could not be put back" }));
            continue;
          }
          await run(file, runner, entries, "base");
          // Passing without the change is a claim against it: it counts only when a second run says the same.
          const passed = entries.filter((e) => e.base === "pass");
          if (passed.length === 0) continue;
          await run(file, runner, passed, "base");
          for (const e of passed) {
            // A second run that never started or ran out of time says nothing about the test being unsteady.
            if (["not_run", "did_not_run", "timed_out"].includes(e.base)) e.base = "not_repeated";
            else if (e.base !== "pass") e.base = "unsteady";
            else if (code.every((changedFile) => BESIDE_TESTS.test(changedFile))) e.base = "only_beside_tests";
          }
        }
      } finally {
        // Every changed file, the tests too: making room for a file may have removed a folder that held one.
        putBack(root, headCommit, changed);
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return { tests: out, putBack: reverted.slice(0, 200).map((file) => file.slice(0, MAX_PATH)), restored: git(root, ["diff", "--name-only", headCommit]).length === 0 };
}

/** Results without the change that leave nothing to judge by. */
const CANNOT_JUDGE = new Set(["nothing_to_put_back", "only_beside_tests", "unsteady", "not_repeated"]);

/**
 * What one result says. `ciGreen`: the repository's own checks passed on this head; false must mean that one failed, a check still running is not that.
 * Only `passes_without` and `fails_with` are gaps; everything else says why nothing is claimed. The result comes from a place the code under test can write (see the top of this file): no verdict, `shows_it` included, is ever
 * proof that lets something through. A gap may hold a change for a person.
 */
export function judgeRun({ head, base }, ciGreen) {
  if (head === "not_run" || base === "not_run") return { verdict: "not_run", gap: false };
  if (head === "fail") return ciGreen ? { verdict: "cannot_run", why: "passes_in_ci_only", gap: false } : { verdict: "fails_with", gap: true };
  if (head !== "pass") return { verdict: "cannot_run", why: head ?? "did_not_run", gap: false };
  if (CANNOT_JUDGE.has(base)) return { verdict: "cannot_be_judged", why: base, gap: false };
  if (base === "pass") return { verdict: "passes_without", gap: true };
  if (base === "fail") return { verdict: "shows_it", gap: false };
  if (base === "missing_file") return { verdict: "fails_only_for_a_missing_file", gap: false };
  return { verdict: "cannot_run", why: `without_${base ?? "did_not_run"}`, gap: false };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [input] = process.argv.slice(2);
  process.stdout.write(JSON.stringify(await behaviourRuns(JSON.parse(readFileSync(input, "utf8")))));
}
