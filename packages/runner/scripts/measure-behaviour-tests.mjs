// Measures the two runs of behaviour-runs.mjs on Vercel: one sandbox per case, each a merged change of a public repository, with time per phase and the
// result per test. It starts real sandboxes and so costs money; the person who pays runs it, from the repository root:
//
//   node packages/runner/scripts/measure-behaviour-tests.mjs [--case <number>] [--repo <https clone address>]
//
// Sign-in is the SDK's own: VERCEL_OIDC_TOKEN, or VERCEL_TOKEN with VERCEL_TEAM_ID and VERCEL_PROJECT_ID. No other value goes into a sandbox.
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { judgeRun } from "./behaviour-runs.mjs";

export const DEFAULT_REPO = "https://github.com/fulcrumaxe/fulcrumaxe-cloud.git";
const WORK = "/vercel/sandbox/repo";
const TOOL = "/vercel/sandbox/fx-behaviour";
const SANDBOX_MS = 20 * 60_000;
/** Open while the code and its packages are fetched; closed (`deny-all`) before any test runs. */
export const FETCH_POLICY = Object.freeze({ allow: ["github.com", "codeload.github.com", "registry.npmjs.org"] });

/** Merged changes; `expect` is what should come out, so a surprise stands out. Every merge is one commit, so its parent is the base. */
export const CASES = Object.freeze([
  { kind: "real: an app test, no database", commit: "666c45c1f", file: "apps/web/lib/gateReask.test.ts", name: "a label that holds the merge coming off names its pull request, and one being set is marked so; another label wakes nothing", expect: "shows_it" },
  { kind: "real: a screen's unit test, an existing module edited", commit: "e43a58d1d", file: "apps/workspace/test/wallpaper-gen.test.mjs", name: "has the exact new sentences, alongside the unchanged failure sentence", expect: "shows_it" },
  { kind: "a test of a module the change adds", commit: "a02588792", file: "apps/workspace/test/pipeline-priority.test.mjs", name: "shows the given priority", expect: "fails_only_for_a_missing_file" },
  { kind: "real: a test beside a Postgres setup", commit: "e8f22bac3", file: "packages/pipeline/test/verifyWrites.test.ts", name: "passes over a count for a journey the answer does not have", expect: "cannot_run (the package's test setup starts Postgres)" },
  { kind: "passes without the change", commit: "8e7eda100", file: "apps/workspace/test/pipeline-priority.test.mjs", name: "shows the given priority", expect: "passes_without" },
  { kind: "browser test", commit: "a02588792", file: "apps/workspace/e2e/pipeline-priority.spec.ts", name: "Triaged, Discussing and Spec ready offer the choice; every other column, Done included, offers none", expect: "cannot_run (browser_test)" },
  { kind: "needs a database", commit: "666c45c1f", file: "packages/worker/test/labelHold.pg.test.ts", name: "many checks finishing on a held pull request do not run the gate each time: one look once the answer is a few minutes old; the label coming off is immediate", expect: "cannot_run (no database in the sandbox)" },
]);

function credentials(env) {
  return env.VERCEL_TOKEN && env.VERCEL_TEAM_ID && env.VERCEL_PROJECT_ID ? { token: env.VERCEL_TOKEN, teamId: env.VERCEL_TEAM_ID, projectId: env.VERCEL_PROJECT_ID } : {};
}

async function step(sandbox, cmd, args, cwd) {
  const done = await sandbox.runCommand({ cmd, args, ...(cwd && { cwd }), env: { CI: "true" } });
  if (done.exitCode !== 0) {
    const said = String(await done.stderr()).replace(/[\p{Cc}\p{Cf}]+/gu, " ").slice(-400);
    throw new Error(`${cmd} ${args[0]} ended with ${done.exitCode}: ${said}`);
  }
  return done;
}

// One request from inside, after the network was closed: 10 is "reached it", 11 is "could not".
const REACH = `fetch("https://registry.npmjs.org/", { signal: AbortSignal.timeout(10000) }).then(() => process.exit(10), () => process.exit(11));`;

/** The service's answer for a sandbox that is not running any more. */
const alreadyStopped = (err) => err?.response?.status === 410 || /already[ _]stopped|sandbox_stopped/i.test(`${err?.json?.error?.code ?? ""} ${err?.message ?? err}`);

/** One case in its own sandbox.`Sandbox` is the SDK's class (a fake in the tests). The sandbox is stopped whatever happens. */
export async function measureCase({ Sandbox, entry, repo, script, env = process.env, now = Date.now, signals = process }) {
  const seconds = {};
  const timed = async (phase, work) => {
    const from = now();
    try {
      return await work();
    } finally {
      seconds[phase] = Math.round((now() - from) / 100) / 10;
    }
  };
  // Decided before anything is created: the app does not run browser tests yet, so there is nothing to pay for.
  if (/(^|\/)e2e\//.test(entry.file)) return { entry, seconds, verdict: "cannot_run (browser_test)", skipped: true };
  let sandbox;
  let stopping;
  let networkClosed;
  let interrupted = false;
  // Ctrl-C stops the sandbox first: left alone it would run, and be paid for, until its time is over. A second Ctrl-C ends the script at once.
  const onSignal = () => {
    interrupted = true;
    // The clean-up below waits for this stop, and then stops once more.
    stopping ??= sandbox?.stop();
    stopping?.catch(() => undefined);
  };
  const SIGNALS = ["SIGINT", "SIGTERM"];
  for (const name of SIGNALS) signals.once(name, onSignal);
  let measured;
  try {
    // Not persistent: the SDK's default keeps a stopped sandbox stored on the account.
    sandbox = await timed("create", () => Sandbox.create({ ...credentials(env), persistent: false, runtime: "node24", resources: { vcpus: 2 }, timeout: SANDBOX_MS, networkPolicy: FETCH_POLICY }));
    if (interrupted) throw new Error("interrupted");
    const base = await timed("clone", async () => {
      await step(sandbox, "git", ["clone", "--quiet", "--no-checkout", repo, WORK]);
      await step(sandbox, "git", ["checkout", "--quiet", "--detach", entry.commit], WORK);
      return String(await (await step(sandbox, "git", ["rev-parse", `${entry.commit}^`], WORK)).stdout()).trim();
    });
    await timed("install", () => step(sandbox, "pnpm", ["install", "--frozen-lockfile", "--config.manage-package-manager-versions=false", "--config.pm-on-fail=ignore"], WORK));
    // No network from here on: the tests are the repository's own code.
    await sandbox.updateNetworkPolicy("deny-all");
    // Seen from inside, not taken on the service's word. Any other answer than "could not reach it" is a network not known to be closed.
    networkClosed = (await sandbox.runCommand({ cmd: "node", args: ["-e", REACH] })).exitCode === 11;
    if (!networkClosed) throw new Error("the network is not known to be closed: nothing was run");
    const result = await timed("runs", async () => {
      await step(sandbox, "mkdir", ["-p", TOOL]);
      await sandbox.writeFiles([
        { path: `${TOOL}/behaviour-runs.mjs`, content: Buffer.from(script) },
        { path: `${TOOL}/input.json`, content: Buffer.from(JSON.stringify({ workdir: WORK, base, tests: [{ file: entry.file, name: entry.name }] })) },
      ]);
      await step(sandbox, "node", [`${TOOL}/behaviour-runs.mjs`, `${TOOL}/input.json`, `${TOOL}/output.json`]);
      return JSON.parse((await sandbox.readFileToBuffer({ path: `${TOOL}/output.json` })).toString("utf8"));
    });
    const test = result.tests[0];
    // These changes are merged, so their checks were green.
    const judged = judgeRun(test, true);
    measured = { entry, seconds, test, putBack: result.putBack, restored: result.restored, verdict: judged.why ? `${judged.verdict} (${judged.why})` : judged.verdict };
  } catch (err) {
    measured = { entry, seconds, error: String(err?.message ?? err).slice(0, 600) };
  } finally {
    try {
      await (stopping ?? sandbox?.stop());
    } catch (err) {
      if (measured) measured.stopError = String(err?.message ?? err);
    }
    // After Ctrl-C the step that was under way may have had the SDK start the stopped sandbox again, so it is stopped once more.
    if (interrupted && stopping !== undefined) {
      try {
        await sandbox.stop();
        delete measured?.stopError;
      } catch (err) {
        if (alreadyStopped(err)) delete measured?.stopError;
        else if (measured) measured.stopError = String(err?.message ?? err);
      }
    }
    if (measured && networkClosed !== undefined) measured.networkClosed = networkClosed;
    for (const name of SIGNALS) signals.removeListener(name, onSignal);
    if (interrupted) {
      if (measured?.stopError) console.error(`sandbox NOT stopped: ${shown(measured.stopError)}`);
      signals.exit(130);
    }
  }
  return measured;
}

/** What came out of the sandbox, as one short line: the repository's code wrote it. */
const shown = (value) => String(value).replace(/[\p{Cc}\p{Cf}]+/gu, " ").slice(0, 300);
const run = (state, exit, seconds) => {
  const more = [Number.isInteger(exit) ? `exit ${exit}` : "", Number.isFinite(seconds) ? `${seconds} s` : ""].filter(Boolean).join(", ");
  return `${shown(state ?? "not run")}${more ? ` (${more})` : ""}`;
};

export function report(results) {
  const lines = [];
  for (const [i, r] of results.entries()) {
    lines.push(`${i + 1}. ${r.entry.kind}: ${r.entry.commit} ${r.entry.file}`);
    if (r.skipped) {
      lines.push(`   test: ${r.entry.name}`, `   result: ${r.verdict}; no sandbox was made; expected ${r.entry.expect}`);
      continue;
    }
    if (r.networkClosed !== undefined) lines.push(`   network closed: ${r.networkClosed ? "yes" : "no"}`);
    lines.push(`   time (s): ${Object.entries(r.seconds).map(([phase, s]) => `${phase} ${s}`).join(", ")}; total ${Math.round(Object.values(r.seconds).reduce((a, b) => a + b, 0) * 10) / 10}`);
    if (r.stopError) lines.push(`   SANDBOX NOT STOPPED, look at the account: ${shown(r.stopError)}`);
    if (r.error) lines.push(`   did not finish: ${shown(r.error)}`);
    else {
      lines.push(`   test: ${r.entry.name}`);
      lines.push(`   result: ${shown(r.verdict)}; with the change ${run(r.test.head, r.test.headExit, r.test.headSeconds)}, without it ${run(r.test.base, r.test.baseExit, r.test.baseSeconds)}; expected ${r.entry.expect}${r.restored ? "" : "; CHECKOUT NOT RESTORED"}`);
      const back = Array.isArray(r.putBack) ? r.putBack : [];
      lines.push(`   files put back for the run without the change: ${back.length === 0 ? "none" : `${back.length}: ${back.slice(0, 20).map(shown).join(", ")}${back.length > 20 ? ", ..." : ""}`}`);
      if (r.test.note) lines.push(`   note: ${shown(r.test.note)}`);
    }
  }
  return lines.join("\n");
}

async function main(argv) {
  const value = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  const only = value("--case");
  const chosen = only === undefined ? CASES : [CASES[Number(only) - 1]];
  if (chosen.some((c) => c === undefined)) throw new Error(`--case takes a number from 1 to ${CASES.length}`);
  const script = readFileSync(fileURLToPath(new URL("./behaviour-runs.mjs", import.meta.url)), "utf8");
  // Loaded here so that nothing that imports this file touches the SDK.
  const { Sandbox } = await import("@vercel/sandbox");
  const results = [];
  for (const entry of chosen) {
    results.push(await measureCase({ Sandbox, entry, repo: value("--repo") ?? DEFAULT_REPO, script }));
    console.log(report(results));
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
