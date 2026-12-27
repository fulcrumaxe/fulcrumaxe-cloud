// The tests the change adds or edits, run by the builder's own check (ownCheckScript.ts puts this text into its script). Kept apart for its size.

/** What the tests may take on top of lint and typecheck. */
export const OWN_TEST_BUDGET_S = 180;

/**
 * Both reporters write one JSON line per fact as it happens, so what finished is known even when the runner is stopped. Each start gets its own copy of the
 * reporter with a line in front that names the file (LOG), so nothing is passed through the environment.
 */
const PLAYWRIGHT_REPORTER = `import { appendFileSync } from "node:fs";
const out = (v) => appendFileSync(LOG, JSON.stringify(v) + "\\n");
const words = (error) => { const all = String(error?.message ?? error?.value ?? ""); return all.length > 4000 ? all.slice(0, 4000).replace(/\\S*$/, "") : all; };
export default class {
  onBegin(config, suite) {
    for (const test of suite.allTests()) out({ t: "test", id: test.id, file: test.location.file, line: test.location.line, name: test.titlePath().slice(3).join(" > "), project: test.parent.project()?.name ?? "", skip: test.expectedStatus === "skipped", full: config.fullyParallel === true });
  }
  onTestBegin(test) { out({ t: "begin", id: test.id }); }
  onTestEnd(test, result) {
    // A test stopped by the runner, or skipped though nobody asked for that (one before it in a serial group failed), did not finish.
    if (result.status === "interrupted" || (result.status === "skipped" && test.expectedStatus !== "skipped")) return;
    out({ t: "end", id: test.id, file: test.location.file, line: test.location.line, name: test.titlePath().slice(3).join(" > "), skipped: result.status === "skipped", failed: result.status !== test.expectedStatus, error: words(result.error) });
  }
  onError(error) { out({ t: "error", kind: "runner", error: words(error) }); }
  printsToStdio() { return false; }
}
`;

const VITEST_REPORTER = `import { appendFileSync } from "node:fs";
const out = (v) => appendFileSync(LOG, JSON.stringify(v) + "\\n");
const words = (error) => { const all = String(error?.message ?? error ?? ""); return all.length > 4000 ? all.slice(0, 4000).replace(/\\S*$/, "") : all; };
const named = (task) => { const names = []; for (let at = task; at?.suite; at = at.suite) names.unshift(at.name); return names.join(" > ") || task.name; };
export default class {
  onInit(ctx) { this.ctx = ctx; for (const p of [ctx, ...(ctx.projects ?? [])]) if (p.config) p.config.includeTaskLocation = true; }
  onCollected(files) {
    const walk = (task, file) => { if (task.type === "test") out({ t: "test", id: task.id, file, line: task.location?.line ?? 0, name: named(task), skip: task.mode === "skip" || task.mode === "todo" }); for (const sub of task.tasks ?? []) walk(sub, file); };
    for (const f of files ?? []) walk(f, f.filepath);
  }
  onTaskUpdate(packs) {
    for (const [id, result] of packs) {
      const task = this.ctx.state.idMap.get(id);
      if (task?.type !== "test" || (result?.state !== "pass" && result?.state !== "fail")) continue;
      out({ t: "end", id, file: task.file.filepath, line: task.location?.line ?? 0, name: named(task), failed: result.state === "fail", error: words(result.errors?.[0]) });
    }
  }
  onFinished(files, errors) {
    // A hook or a file that threw, and whatever nobody caught: no test need have failed for these.
    const walk = (task) => { if (task.type !== "test") { if (task.result?.state === "fail") for (const e of task.result.errors ?? []) out({ t: "error", kind: "hook", error: words(e) }); for (const sub of task.tasks ?? []) walk(sub); } };
    for (const f of files ?? []) walk(f);
    for (const e of errors ?? []) out({ t: "error", kind: "unhandled", error: words(e) });
  }
}
`;

/**
 * Names, messages and command output come from code under test: before the builder reads them each is cleaned and fenced on its own, as a red CI run's
 * messages are. A minimal copy of `sanitize` from `@fx/trust` (the script runs on its own in the sandbox); a test in the pipeline package pins it to that one.
 */
export const FX_OWN_FENCE = String.raw`const INVISIBLE = /(?<=\p{Extended_Pictographic})([\ufe0e\ufe0f])|(?<=[0-9#*])(\ufe0f)(?=\u20e3)|[\p{Cf}\p{Default_Ignorable_Code_Point}\u034f\u180e\u2800]/gu;
const LOOKALIKES = {
  "\u2215": "/", "\u2044": "/", "\u2571": "/", "\u29f8": "/", "\u226a": "<<", "\u226b": ">>",
  "\u2039": "<", "\u27e8": "<", "\u3008": "<", "\u00ab": "<", "\u203a": ">", "\u27e9": ">", "\u3009": ">", "\u00bb": ">",
  "\u0443": "u", "\u03c5": "u", "\u057d": "u", "\u0578": "n", "\u043f": "n", "\u0442": "t", "\u0433": "r", "\u0455": "s", "\u0435": "e", "\u0501": "d",
  "\u0423": "u", "\u03a5": "u", "\u054d": "u", "\u0548": "n", "\u041f": "n", "\u0422": "t", "\u0413": "r", "\u0405": "s", "\u0415": "e", "\u0500": "d",
  "\u0395": "e", "\u039d": "n", "\u03a4": "t", "\u039f": "o", "\u03a7": "x", "\u0391": "a", "\u043e": "o", "\u041e": "o", "\u03bf": "o", "\u0441": "c", "\u0421": "c", "\u0445": "x", "\u0425": "x", "\u0430": "a", "\u0410": "a", "\u04cf": "l",
};
const classOf = (ch) => "[" + ch + Object.entries(LOOKALIKES).filter(([, v]) => v === ch).map(([k]) => k).join("") + "]";
const GAP = "[\\s\\p{Mn}]*";
const spelled = (w) => [...w].map(classOf).join(GAP);
const OPEN = "(?:\u226a|" + classOf("<") + GAP + classOf("<") + ")";
const CLOSE = "(?:\u226b|" + classOf(">") + GAP + classOf(">") + ")";
const FENCE_MARKER = new RegExp(OPEN + GAP + "(" + spelled("end") + GAP + ")?" + spelled("untrusted") + "(?:" + GAP + spelled("external") + GAP + spelled("content") + ")?[^<>\u226a\u226b]{0,40}" + CLOSE, "giu");

function fenced(text) {
  let s = String(text).normalize("NFKC").replace(INVISIBLE, (_m, pict, keycap) => pict ?? keycap ?? "");
  s = s.replace(/<!--[\s\S]*?(?:-->|$)/g, "[removed]").replace(/SPAWN_REQUEST[^\n]*(\n?)/gi, "[removed]$1").replace(/TERMINATE_REQUEST[^\n]*(\n?)/gi, "[removed]$1").replace(/^STATUS:[A-Za-z_]+[^\n]*(\n?)/gim, "[removed]$1");
  const apart = s.normalize("NFD");
  const neutral = apart.replace(FENCE_MARKER, (_m, end) => (end === undefined ? "<<UNTRUSTED EXTERNAL CONTENT (neutralized)>>" : "<<END UNTRUSTED (neutralized)>>"));
  if (neutral !== apart) s = neutral.normalize("NFC");
  return "<<UNTRUSTED EXTERNAL CONTENT>>\n" + s + "\n<<END UNTRUSTED>>";
}

/** Terminal colour codes out, then control, direction and other characters that draw nothing; line breaks stay, unless it has to be one line. */
const readable = (text, oneLine) => {
  const clean = String(text).replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/\r\n?/g, "\n").replace(/(?!\n)[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ");
  return oneLine ? clean.replace(/\s+/g, " ").trim() : clean;
};

/** A cut never leaves part of a word: half a token or a password would no longer be seen as one where what is kept is masked. */
const headOf = (text, max) => (text.length <= max ? text : text.slice(0, max).replace(/\S*$/, ""));
const tailOf = (text, max) => (text.length <= max ? text : text.slice(-max).replace(/^\S*/, ""));
`;

/**
 * The one place that says what became of the tests. Each wanted test is failed, skipped, another project's, passed, or did not run; a failure is never replaced
 * by a pass. `broken` says a run did not end cleanly, whatever its tests said. Kept on its own so that a table test can give it every outcome.
 */
export const FX_OWN_TESTS_JUDGE = String.raw`const NO_BROWSER = /Executable doesn't exist|browserType\.launch|Please run the following command to download new browsers|missing dependencies to run browsers/i;
const NO_SERVER = /ECONNREFUSED|ERR_CONNECTION_REFUSED|spawn \S+ ENOENT/;
const plain = (text) => String(text).replace(/\x1b\[[0-9;]*m/g, "");

/** wanted: {id, part: "mine" or "rest", skip, other}. starts: {entries, state} for each start of a runner. */
function judge(wanted, starts) {
  const out = { mine: { ran: 0, of: 0, failed: 0 }, rest: { ran: 0, of: 0, failed: 0 }, skipped: 0, other: 0, why: undefined, broken: false, broke: undefined, error: undefined, failures: [] };
  const why = (word) => { if (out.why === undefined || out.why === "unfinished") out.why = word; };
  const entries = starts.flatMap((s) => s.entries);
  for (const test of wanted) {
    const part = out[test.part];
    part.of += 1;
    if (test.other) { out.other += 1; continue; }
    if (test.skip) { out.skipped += 1; continue; }
    const ends = entries.filter((e) => e.t === "end" && e.id === test.id);
    const bad = ends.find((e) => e.failed && !NO_BROWSER.test(e.error) && !NO_SERVER.test(e.error));
    if (bad) { part.ran += 1; part.failed += 1; out.failures.push(bad); continue; }
    const lacking = ends.find((e) => e.failed);
    if (lacking) why(NO_BROWSER.test(lacking.error) ? "no_browser" : "could_not_start");
    else if (ends.some((e) => e.skipped)) out.skipped += 1;
    else if (ends.length > 0) part.ran += 1;
    else why("unfinished");
  }
  const ran = out.mine.ran + out.rest.ran;
  for (const e of entries) {
    // Our own global limit is reported as an error too: what it stopped is counted above as not finished.
    if (e.t !== "error" || /^Timed out waiting .* for the /.test(plain(e.error))) continue;
    if (NO_BROWSER.test(e.error)) why("no_browser");
    else if (ran === 0) why("could_not_start");
    else { out.broken = true; out.broke ??= e.kind ?? "runner"; out.error ??= plain(e.error); }
  }
  // A run that ended badly with no failed test and nothing unfinished to explain it is not a pass either.
  if (out.why === undefined && starts.some((s) => s.state !== "passed" && !s.entries.some((e) => e.t === "end" && e.failed))) { out.broken = true; out.broke ??= "exit"; }
  return out;
}
`;

/**
 * Part of FX_OWN_CHECK_SCRIPT. It uses that script's git, readJson, upward and run.
 *
 * Only a test the project's own runner reports as failed counts as failed. A runner that does not start, a browser that is not there, a server that does not
 * answer and time running out are all "did not run", with numbers, and the step is never "passed" unless every test the change adds or edits ran.
 *
 * The text holds no backtick and no dollar-brace, so it is stored as it is.
 */
export const FX_OWN_TESTS_PART = String.raw`const TEST_BUDGET_S = ${OWN_TEST_BUDGET_S};
const PLAYWRIGHT_REPORTER = ${JSON.stringify(PLAYWRIGHT_REPORTER)};
const VITEST_REPORTER = ${JSON.stringify(VITEST_REPORTER)};
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;
${FX_OWN_FENCE}
${FX_OWN_TESTS_JUDGE}
// The bounds a red CI run's messages have on their way to a fix round.
const MAX_SHOWN = 10;
const MAX_MESSAGE = 1000;

/** The lines of a file the change added or edited, in the file as it is now; null for every line (a file git does not know yet). */
function changedLines(root, base, file) {
  if (git(root, ["ls-files", "--", file])?.trim() === "") return null;
  const lines = new Set();
  for (const hunk of (git(root, ["diff", "-U0", base, "--", file]) ?? "").matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm)) {
    const at = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    // A hunk that only removes names the line before it.
    if (count === 0) lines.add(at);
    for (let i = 0; i < count; i += 1) lines.add(at + i);
  }
  return lines;
}

/** The last line of the test that starts on this one: the next line that only closes, no further in than the start. */
function testEnd(text, start, next) {
  const first = text[start - 1] ?? "";
  if (/\)\s*;\s*$/.test(first)) return start;
  const indent = first.length - first.trimStart().length;
  for (let i = start; i < text.length; i += 1) {
    const line = text[i].trimStart();
    if (text[i].length - line.length <= indent && /^[})\]]+[,;]?\s*(\/\/.*)?$/.test(line)) return i + 1;
  }
  return next === undefined ? text.length : next - 1;
}

/** Which of a file's test lines hold a changed line, and whether code outside every test changed. */
function touchedTests(file, lines, starts) {
  if (lines === null) return { touched: new Set(starts), outside: false };
  const text = readFileSync(file, "utf8").split("\n");
  const sorted = [...new Set(starts)].sort((a, b) => a - b);
  const ranges = sorted.map((start, i) => [start, testEnd(text, start, sorted[i + 1])]);
  const touched = new Set();
  let outside = false;
  for (const line of lines) {
    const hit = ranges.filter(([a, b]) => line >= a && line <= b);
    for (const [a] of hit) touched.add(a);
    if (hit.length === 0 && !/^\s*($|\/\/|\/\*|\*|[})\]]+[,;]?\s*$|(test\.)?describe[.(])/.test(text[line - 1] ?? "")) outside = true;
  }
  return { touched, outside };
}

const literal = (text) => text.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
function logged(file) {
  const out = [];
  let text = "";
  try { text = readFileSync(file, "utf8"); } catch {}
  // A line cut off by a stop is left out.
  for (const line of text.split("\n")) if (line !== "") try { out.push(JSON.parse(line)); } catch {}
  return out;
}

/** One start of a test runner with its reporter; what it wrote down, even when it was stopped. */
async function runner(dir, cmd, args, source, ms, place) {
  const at = path.join(place.dir, "start-" + String((place.count += 1)));
  if (ms < 2000) return { entries: [], state: "not_run" };
  writeFileSync(at + ".mjs", "const LOG = " + JSON.stringify(at + ".log") + ";\n" + source);
  const { state } = await run({ cmd, args: [...args, "--reporter=" + at + ".mjs"], dir }, ms);
  return { entries: logged(at + ".log"), state };
}

/** The part of the project's own browser-test script that runs before Playwright, which its servers may need (a build). */
function prepareOf(dir) {
  const scripts = readJson(path.join(dir, "package.json"))?.scripts ?? {};
  for (const name of ["e2e", "test:e2e", ...Object.keys(scripts).sort()]) {
    const found = /^(.*?)\s*&&\s*(?:npx\s+|pnpm\s+exec\s+)?playwright test(\s|$)/.exec(String(scripts[name] ?? ""));
    if (found) return found[1];
  }
  return undefined;
}

const PLAYWRIGHT_CONFIGS = ["ts", "js", "mjs", "cjs", "mts"].map((x) => "playwright.config." + x);
const VITEST_CONFIGS = ["ts", "js", "mjs", "cjs", "mts"].flatMap((x) => ["vitest.config." + x, "vite.config." + x, "vitest.workspace." + x]);
const binAbove = (root, dir, name) => {
  const found = upward(root, dir, (d) => existsSync(path.join(d, "node_modules", ".bin", name)));
  return found === undefined ? undefined : path.join(found, "node_modules", ".bin", name);
};

const IMPORTS = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["']([^"'\n]+)["']/g;
const ENDINGS = ["", ".ts", ".tsx", ".js", ".mjs", ".cjs", ".mts", ".cts", "/index.ts", "/index.js", "/index.mjs"];

/**
 * Whether a file may set its tests to run one after another, itself or through what it imports by path (a helper that wraps describe). The word anywhere is
 * enough, and so is an import that cannot be followed: the price of being wrong this way is only that more of the file runs.
 */
function mayBeSerial(file, seen = new Set()) {
  if (seen.has(file)) return false;
  seen.add(file);
  if (seen.size > 30) return true;
  let text;
  try { text = readFileSync(file, "utf8"); } catch { return true; }
  if (/\bserial\b/i.test(text)) return true;
  for (const [, from] of text.matchAll(IMPORTS)) {
    if (/^(@\/|~\/|#)/.test(from)) return true;
    if (!from.startsWith(".")) continue;
    const at = path.resolve(path.dirname(file), from);
    const found = [...ENDINGS.map((end) => at + end), at.replace(/\.([cm]?)js$/, ".$1ts")].find((f) => /\.([cm]?[jt]sx?|json)$/.test(f) && existsSync(f));
    if (found === undefined || mayBeSerial(found, seen)) return true;
  }
  return false;
}

/**
 * Runs the tests the change adds or edits, in the copy. Returns how many of them there are, ran and failed, the same for the rest of the files when code
 * outside every test changed, what did not run and why, and what failed.
 */
async function ownTests(root, copy, base, files, ms, dir) {
  const until = Date.now() + ms;
  const left = () => until - Date.now();
  const place = { dir, count: 0 };
  const sum = { ran: 0, of: 0, failed: 0, skipped: 0, other: 0, rest: { ran: 0, of: 0, failed: 0 }, why: undefined, broken: false, broke: undefined, error: undefined, shown: [] };
  const why = (word) => { if (sum.why === undefined || sum.why === "unfinished") sum.why = word; };
  const lines = new Map(files.map((file) => [path.join(copy, file), changedLines(root, base, file)]));
  const add = (wanted, starts) => {
    const got = judge(wanted, starts);
    for (const k of ["ran", "of", "failed"]) { sum[k] += got.mine[k]; sum.rest[k] += got.rest[k]; }
    sum.skipped += got.skipped;
    sum.other += got.other;
    sum.broken = sum.broken || got.broken;
    sum.broke ??= got.broke;
    sum.error ??= got.error;
    if (got.why !== undefined) why(got.why);
    for (const end of got.failures) sum.shown.push(headOf(readable(path.relative(copy, end.file) + ":" + end.line + " " + end.name, true), 300) + "\n" + headOf(readable(end.error, false).split(copy + "/").join(""), MAX_MESSAGE));
  };
  // The tests of the lines that changed, and, where code outside every test changed, the others of that file.
  const split = (all) => {
    const mine = [];
    const rest = [];
    for (const file of new Set(all.map((t) => t.file))) {
      const here = all.filter((t) => t.file === file);
      const { touched, outside } = touchedTests(file, lines.get(file) ?? null, here.map((t) => t.line));
      mine.push(...here.filter((t) => touched.has(t.line)).map((t) => ({ ...t, part: "mine" })));
      if (outside) rest.push(...here.filter((t) => !touched.has(t.line)).map((t) => ({ ...t, part: "rest" })));
    }
    return { mine, rest };
  };

  const browser = new Map();
  const unit = new Map();
  const put = (map, at, file) => map.set(at, [...(map.get(at) ?? []), file]);
  const packageOf = (full) => upward(copy, path.dirname(full), (d) => existsSync(path.join(d, "package.json")));
  const asUnit = (full) => {
    const home = upward(copy, path.dirname(full), (d) => VITEST_CONFIGS.some((c) => existsSync(path.join(d, c)))) ?? packageOf(full);
    if (home === undefined || binAbove(copy, home, "vitest") === undefined) return false;
    put(unit, home, full);
    return true;
  };
  for (const file of files) {
    const full = path.join(copy, file);
    if (!existsSync(full)) continue;
    const config = upward(copy, path.dirname(full), (d) => PLAYWRIGHT_CONFIGS.some((c) => existsSync(path.join(d, c))));
    if (config !== undefined && binAbove(copy, config, "playwright") !== undefined) put(browser, config, full);
    else if (!asUnit(full)) { sum.of += 1; why("no_runner"); }
  }

  for (const [at, here] of browser) {
    const bin = binAbove(copy, at, "playwright");
    const names = (list) => list.map((f) => literal(path.relative(at, f)));
    const listed = await runner(at, bin, ["test", ...names(here), "--list"], PLAYWRIGHT_REPORTER, Math.min(60000, left()), place);
    const all = listed.entries.filter((e) => e.t === "test" && here.includes(e.file));
    // A file beside a browser configuration that it does not take in may be a unit test.
    for (const file of here.filter((f) => !all.some((t) => t.file === f))) {
      if (/(^|\/)e2e\//.test(path.relative(copy, file)) || !asUnit(file)) { sum.of += 1; why("could_not_start"); }
    }
    if (all.length === 0) continue;
    // One size: the project named for a desktop, else the first. A test only another project runs is named as not run.
    const project = (all.find((t) => /desktop/i.test(t.project)) ?? all[0]).project;
    const same = (t) => t.file + ":" + t.line + ":" + t.name;
    const chosen = all.filter((t) => t.project === project);
    const known = new Set(chosen.map(same));
    const elsewhere = [...new Map(all.filter((t) => !known.has(same(t))).map((t) => [same(t), { ...t, other: true }])).values()];
    const { mine, rest } = split([...chosen, ...elsewhere]);
    const wanted = [...mine, ...rest];
    const runnable = wanted.filter((t) => !t.other && !t.skip);
    const prepare = prepareOf(at);
    if (prepare !== undefined && runnable.length > 0) {
      const built = await run({ cmd: "bash", args: ["-c", prepare], dir: at }, Math.max(1000, left()));
      if (built.state !== "passed") { why("could_not_start"); sum.of += mine.length; sum.rest.of += rest.length; continue; }
    }
    const starts = [];
    const begin = async (selection, keep) => {
      const room = left() - keep;
      // The project's own workers and parallel settings stand. Its own global limit ends the run cleanly before we would.
      starts.push(await runner(at, bin, ["test", ...new Set(selection), ...(project === "" ? [] : ["--project=" + project]), "--retries=0", "--global-timeout=" + Math.max(1000, room - 5000)], PLAYWRIGHT_REPORTER, room, place));
    };
    const at_lines = (tests) => tests.map((t) => literal(path.relative(at, t.file)) + ":" + t.line);
    // Only a project that runs its tests independently has them picked one by one. In any other, and where a file may make its tests serial, the whole files
    // run, in their own order, so that no test misses what an earlier one set up.
    const ordered = chosen[0]?.full !== true || [...PLAYWRIGHT_CONFIGS.map((c) => path.join(at, c)).filter((f) => existsSync(f)), ...new Set(runnable.map((t) => t.file))].some((f) => mayBeSerial(f));
    if (runnable.length > 0 && !ordered) {
      for (const group of [runnable.filter((t) => t.part === "mine"), runnable.filter((t) => t.part === "rest")]) {
        if (group.length === 0) continue;
        // Something is kept back for the ones a hanging test never let start: they are started again on their own.
        await begin(at_lines(group), group.length > 1 ? Math.min(40000, Math.floor(left() / 3)) : 0);
        const begun = new Set(starts.at(-1).entries.filter((e) => e.t === "begin").map((e) => e.id));
        const never = group.filter((t) => !begun.has(t.id));
        if (never.length > 0 && never.length < group.length) await begin(at_lines(never), 0);
      }
    } else if (runnable.length > 0) {
      await begin(names([...new Set(runnable.map((t) => t.file))]), 0);
    }
    add(wanted, starts);
  }

  for (const [at, here] of unit) {
    const start = await runner(at, binAbove(copy, at, "vitest"), ["run", ...here.map((f) => path.relative(at, f)), "--retry=0", "--maxWorkers=1", "--minWorkers=1", "--coverage.enabled=false"], VITEST_REPORTER, left(), place);
    const all = start.entries.filter((e) => e.t === "test" && here.includes(e.file));
    for (const file of here) if (!all.some((t) => t.file === file)) { sum.of += 1; why("could_not_start"); }
    const { mine, rest } = split(all);
    add([...mine, ...rest], [start]);
  }
  return { ...sum, shown: sum.shown.slice(0, MAX_SHOWN) };
}
`;
