// Run with: node --test scripts/ci/ci-workflow.test.mjs
//
// Reads .github/workflows/ci.yml and scripts/check.sh and pins how the scope decision (scripts/ci/affected.mjs)
// is wired in. The behaviour on a real runner is shown by the pull request's own CI run; these tests keep the
// wiring from drifting between runs.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");
const ci = readFileSync(path.join(repoRoot, ".github/workflows/ci.yml"), "utf8");
const noComments = (s) => s.replace(/^\s*#.*$/gm, "");
const rerunScript = readFileSync(path.join(here, "rerun-ci-full.sh"), "utf8");

// The required `check` is a summary job: the work is in `check-static` (everything but the vitest suite) and the
// four `check-tests (<n>/4)` shards. `checkJob` is check-static, which holds every step the single job used to have.
const checkJob = ci.slice(ci.indexOf("\n  check-static:"), ci.indexOf("\n  check-tests:"));
const checkTestsJob = ci.slice(ci.indexOf("\n  check-tests:"), ci.indexOf("\n  check:"));
const checkRequiredJob = ci.slice(ci.indexOf("\n  check:"), ci.indexOf("\n  workspace-e2e:"));
// The key `workspace-e2e` is the SHARD job (check name `workspace-e2e-shard (<project> <n>/3)`); the required names
// `workspace-e2e (<project>)` come from the summary job `workspace-e2e-required` that follows it.
const e2eJob = ci.slice(ci.indexOf("\n  workspace-e2e:"), ci.indexOf("\n  workspace-e2e-required:"));
const e2eRequiredJob = ci.slice(ci.indexOf("\n  workspace-e2e-required:"), ci.indexOf("\n  e2e-runner:"));
const runnerE2eJob = ci.slice(ci.indexOf("\n  e2e-runner:"));

/** Step blocks of a job, in order: [{ name, text }] (text without comment lines). */
function stepsOf(job) {
  const parts = job.split(/\n(?=      - (?:name|uses):)/).slice(1);
  return parts.map((raw) => {
    const text = noComments(raw);
    return { raw, text, name: (/^ {6}- name: (.*)$/m.exec(text) ?? [, text.split("\n")[0]])[1] };
  });
}
const checkSteps = stepsOf(checkJob);
const checkTestsSteps = stepsOf(checkTestsJob);
const e2eSteps = stepsOf(e2eJob);
const runnerE2eSteps = stepsOf(runnerE2eJob);
const stepNamed = (steps, name) => {
  const s = steps.find((x) => x.name === name);
  assert.ok(s, `no step "${name}"`);
  return s;
};
// Ubicloud runners register as self-hosted, so the hosted setup keys off CI_RUNS_ON too. `self-hosted` itself
// names the owner's machine (which already has Nix), so it does not count.
const GUARD = "${{ github.event.repository.private && (vars.CI_RUNS_ON || 'self-hosted') || 'ubuntu-latest' }}";
const EPHEMERAL = "(runner.environment == 'github-hosted' || (vars.CI_RUNS_ON != '' && vars.CI_RUNS_ON != 'self-hosted'))";
const PRIVATE_PUSH = "github.event_name == 'push' && github.event.repository.private";
const OVERLAY_OFF = `env.CI_PAIRED_COPY != 'true' && env.CI_SCOPE_OVERLAY != 'true' && !(${PRIVATE_PUSH}) && env.CI_SAME_TREE != 'true'`;
const ifOf = (step) => (/^ {8}if: (.*)$/m.exec(step.text) ?? [, null])[1];

// ---- the file is valid YAML --------------------------------------------------
// A workflow GitHub cannot parse fails every run at once ("workflow file issue"), including the push run on
// main. Two layers: a dependency-free check for the mistake that actually happened (a plain scalar with a
// ": " inside), and a real parse with PyYAML, which the dev shell provides (a parse error or a missing parser fails).
test("no plain scalar value contains a colon and a space (the shape GitHub rejects as a workflow file issue)", () => {
  const lines = noComments(ci).split("\n");
  lines.forEach((line, i) => {
    const m = /^\s*(?:- )?[A-Za-z_-]+:\s+(\S.*)$/.exec(line);
    if (!m) return;
    const value = m[1];
    if (/^["'|>\[{]/.test(value) || value.startsWith("${{")) return;
    assert.ok(!/: |:$/.test(value.replace(/\$\{\{.*?\}\}/g, "")), `line ${i + 1} is an unquoted scalar with ": " in it: ${line.trim()}`);
  });
});

test("the workflow parses as YAML and has its seven jobs", () => {
  const py = spawnSync("python3", ["-c", "import sys, json, yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1]))))", path.join(repoRoot, ".github/workflows/ci.yml")], { encoding: "utf8" });
  assert.equal(py.status, 0, `ci.yml does not parse as YAML (or PyYAML is missing from the dev shell): ${py.stderr}`);
  const doc = JSON.parse(py.stdout);
  assert.deepEqual(Object.keys(doc.jobs), ["pr-gates", "check-static", "check-tests", "check", "workspace-e2e", "workspace-e2e-required", "e2e-runner"]);
  assert.deepEqual(doc.jobs["check-tests"].strategy.matrix.shard, [1, 2, 3, 4]);
  assert.deepEqual(doc.jobs["workspace-e2e"].strategy.matrix.project, ["desktop", "phone", "tablet"]);
  assert.deepEqual(doc.jobs["workspace-e2e"].strategy.matrix.shard, [1, 2, 3]);
  assert.deepEqual(doc.jobs["workspace-e2e-required"].strategy.matrix.project, ["desktop", "phone", "tablet"]);
  const pr = (doc.on ?? doc.true).pull_request; // YAML 1.1 reads the key `on` as the boolean true
  assert.deepEqual(pr.types, ["opened", "synchronize", "reopened"]);
});

// ---- triggers -------------------------------------------------------------
test("ci.yml: pull_request runs on opened, synchronize and reopened, and NOT on labeled", () => {
  const on = ci.slice(ci.indexOf("\non:"), ci.indexOf("\nconcurrency:"));
  const m = /pull_request:\s*\n\s+types: \[([^\]]*)\]/.exec(noComments(on));
  assert.ok(m, "pull_request has an explicit types list");
  const types = m[1].split(",").map((s) => s.trim());
  for (const t of ["opened", "synchronize", "reopened"]) assert.ok(types.includes(t), `${t} is missing`);
  // GitHub cannot filter `labeled` by label name: any label event would join CI's concurrency group, cancel the
  // real run and take runner time. Nor does the file's own `types` list (or any other trigger) say it.
  assert.ok(!types.includes("labeled"), "ci.yml must not listen to labeled");
  assert.doesNotMatch(noComments(on), /labeled|unlabeled/, "no label trigger of any kind in ci.yml");
  assert.match(on, /push:\s*\n\s+branches: \[main\]/);
  // The merge queue trigger: inert until a ruleset turns the queue on.
  assert.match(noComments(on), /merge_group:\s*\n\s+types: \[checks_requested\]/);
});

// ---- the ci:full label: its own small workflow ----------------------------------------------
const labelYml = readFileSync(path.join(repoRoot, ".github/workflows/ci-full-label.yml"), "utf8");
const labelDoc = (() => {
  const py = spawnSync("python3", ["-c", "import sys, json, yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1]))))", path.join(repoRoot, ".github/workflows/ci-full-label.yml")], { encoding: "utf8" });
  assert.equal(py.status, 0, `ci-full-label.yml does not parse as YAML: ${py.stderr}`);
  return JSON.parse(py.stdout);
})();
const ciDoc = (() => {
  const py = spawnSync("python3", ["-c", "import sys, json, yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1]))))", path.join(repoRoot, ".github/workflows/ci.yml")], { encoding: "utf8" });
  assert.equal(py.status, 0, py.stderr);
  return JSON.parse(py.stdout);
})();

test("label workflow: triggers only on pull_request labeled", () => {
  const on = labelDoc.on ?? labelDoc.true;
  assert.deepEqual(Object.keys(on), ["pull_request"]);
  assert.deepEqual(on.pull_request.types, ["labeled"]);
});

test("label workflow: its one job runs only for exactly the ci:full label, and not for a fork (and stands down with CI_DISABLED)", () => {
  const jobs = Object.entries(labelDoc.jobs);
  assert.equal(jobs.length, 1);
  const [name, job] = jobs[0];
  // never a name the merge wrapper reads
  assert.ok(!["check", "workspace-e2e"].includes(name) && !job.name, `job name ${name}`);
  assert.equal(job.if, "vars.CI_DISABLED != 'true' && github.event.label.name == 'ci:full' && github.event.pull_request.head.repo.full_name == github.repository");
  // the gate is on the label NAME, an equality, not a contains() or a regex that a lookalike could pass
  assert.doesNotMatch(job.if, /contains|startsWith|endsWith|\|\|/);
  assert.equal(job["runs-on"], GUARD);
});

test("label workflow: minimal permissions, and the label name is never spliced into shell", () => {
  assert.deepEqual(labelDoc.permissions, { contents: "read" });
  assert.deepEqual(Object.values(labelDoc.jobs)[0].permissions, { contents: "read", actions: "write", "pull-requests": "read" });
  const text = noComments(labelYml);
  for (const run of text.split("\n").filter((l) => /^\s+run:/.test(l))) assert.doesNotMatch(run, /\$\{\{/, run);
  // the only secret-like input is the job's own token, and it is not read from `secrets.`
  assert.doesNotMatch(text, /secrets\./);
});

test("label workflow: its concurrency group never matches CI's, and never joins another label's", () => {
  const ciGroup = ciDoc.concurrency.group;
  const lbGroup = labelDoc.concurrency.group;
  assert.equal(ciGroup, "ci-${{ github.workflow }}-${{ github.head_ref || github.ref }}");
  assert.notEqual(lbGroup, ciGroup);
  assert.ok(lbGroup.startsWith("ci-full-label-"), lbGroup);
  assert.doesNotMatch(lbGroup, /github\.workflow|head_ref|github\.ref/, "the group must not be derived from the branch");
  // Render both groups for an ordinary PR event: they differ for every branch name and label.
  const render = (g, ctx) => g.replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_, expr) => expr.split("||").map((s) => ctx[s.trim()]).find(Boolean) ?? "");
  for (const branch of ["ci-affected-only", "ci-full-label", "ci", "x"]) {
    const ctx = { "github.workflow": "CI", "github.head_ref": branch, "github.ref": `refs/pull/7/merge`, "github.event.pull_request.number": "7", "github.event.label.name": "ci:full" };
    assert.notEqual(render(ciGroup, ctx), render(lbGroup, ctx), branch);
  }
  // ci:full has a group of its own, so another label cannot replace its waiting run
  assert.match(lbGroup, /github\.event\.label\.name/);
  assert.equal(labelDoc.concurrency["cancel-in-progress"], false);
});

// ---- pr-gates on a body or title edit: its own small workflow ------------------------------------
const editedDoc = (() => {
  const py = spawnSync("python3", ["-c", "import sys, json, yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1]))))", path.join(repoRoot, ".github/workflows/pr-gates-edited.yml")], { encoding: "utf8" });
  assert.equal(py.status, 0, `pr-gates-edited.yml does not parse as YAML: ${py.stderr}`);
  return JSON.parse(py.stdout);
})();

test("pr-gates-edited: triggers only on pull_request edited, and ci.yml still does not listen to edited", () => {
  const on = editedDoc.on ?? editedDoc.true;
  assert.deepEqual(Object.keys(on), ["pull_request"]);
  assert.deepEqual(on.pull_request.types, ["edited"]);
  const ciOn = ciDoc.on ?? ciDoc.true;
  assert.deepEqual(ciOn.pull_request.types, ["opened", "synchronize", "reopened"]);
});

test("pr-gates-edited: one job named pr-gates, same guard as ci.yml plus a body-or-title-changed condition, same permissions", () => {
  assert.deepEqual(Object.keys(editedDoc.jobs), ["pr-gates"]);
  const job = editedDoc.jobs["pr-gates"];
  const ciJob = ciDoc.jobs["pr-gates"];
  assert.equal(job.if, `${ciJob.if} && (github.event.changes.body || github.event.changes.title)`);
  assert.equal(job["runs-on"], ciJob["runs-on"]);
  assert.equal(job["timeout-minutes"], ciJob["timeout-minutes"]);
  assert.deepEqual(job.permissions, { contents: "read", "pull-requests": "read" });
  assert.deepEqual(editedDoc.permissions, { contents: "read" });
});

test("pr-gates-edited: runs for a changed body or title only, never on private, never with CI_DISABLED", () => {
  const cond = editedDoc.jobs["pr-gates"].if;
  const ctx = (extra) => ({ "github.event_name": "pull_request", "github.event.repository.private": false, "vars.CI_DISABLED": "", ...extra });
  assert.equal(Boolean(evalExpr(cond, ctx({ "github.event.changes.body": "old" }))), true);
  assert.equal(Boolean(evalExpr(cond, ctx({ "github.event.changes.title": "old" }))), true);
  assert.equal(Boolean(evalExpr(cond, ctx({}))), false, "a base-branch-only edit carries neither");
  assert.equal(Boolean(evalExpr(cond, ctx({ "github.event.changes.body": "old", "github.event.repository.private": true }))), false);
  assert.equal(Boolean(evalExpr(cond, ctx({ "github.event.changes.body": "old", "vars.CI_DISABLED": "true" }))), false);
});

test("pr-gates-edited: its steps are byte-for-byte the steps of ci.yml's pr-gates job", () => {
  assert.deepEqual(editedDoc.jobs["pr-gates"].steps, ciDoc.jobs["pr-gates"].steps);
});

test("pr-gates-edited: its concurrency group is per pull request and can never be CI's group", () => {
  const g = editedDoc.concurrency.group;
  assert.equal(g, "pr-gates-edited-${{ github.event.pull_request.number }}");
  assert.notEqual(g, ciDoc.concurrency.group);
  assert.doesNotMatch(g, /github\.workflow|head_ref|github\.ref/);
});

test("label workflow: the step re-runs CI through the script, pinned to this repository, with the head SHA as data", () => {
  const job = Object.values(labelDoc.jobs)[0];
  const step = job.steps.find((s) => s.name === "Re-run CI at full scope");
  assert.ok(step);
  assert.match(step.run, /scripts\/ci\/rerun-ci-full\.sh$/);
  assert.equal(step.env.GH_TOKEN, "${{ github.token }}");
  assert.equal(step.env.HEAD_SHA, "${{ github.event.pull_request.head.sha }}");
  assert.equal(step.env.PR_NUMBER, "${{ github.event.pull_request.number }}");
  assert.equal(job.steps[0].with["persist-credentials"], false);
  // the script pins the repository from GITHUB_REPOSITORY on every gh call, and the workflow it re-runs is CI's file
  const code = noComments(rerunScript);
  assert.ok(code.includes("--workflow ci.yml"));
  assert.equal((code.match(/\bgh \w+/g) ?? []).length, 5, "gh calls: pr view, list, cancel, rerun, rerun retry");
  assert.equal((code.match(/--repo "\$GITHUB_REPOSITORY"/g) ?? []).length, 5, "each one pinned");
});

// ---- the script, run for real against a fake gh that enforces what GitHub does -----------------------
const SHA = "a".repeat(40);

/**
 * Runs scripts/ci/rerun-ci-full.sh with a `gh` first on PATH. The fake keeps one run whose status changes as
 * the script acts on it, refuses `rerun` of a run that is not completed (as GitHub does), and logs every call.
 * `runs`: the statuses `gh run list` shows on successive calls (the last one repeats); null = no run.
 */
function runRerun({ runs, env = {}, head = SHA, rerunFailures = 0 }) {
  const dir = mkdtempSync(path.join(tmpdir(), "fix511_rerun-"));
  try {
    const calls = path.join(dir, "calls.log");
    const state = path.join(dir, "state");
    writeFileSync(state, "0");
    writeFileSync(path.join(dir, "rerunfail"), String(rerunFailures));
    writeFileSync(path.join(dir, "runs.json"), JSON.stringify(runs));
    writeFileSync(
      path.join(dir, "gh"),
      [
        "#!/usr/bin/env bash",
        `echo "$*" >> '${calls}'`,
        `n=$(cat '${state}')`,
        'case "$1 $2" in',
        '  "pr view")',
        ...(head === null ? ['    echo "HTTP 502" >&2; exit 1'] : [`    echo '${head}'`]),
        "    ;;",
        '  "run list")',
        `    echo $((n + 1)) > '${state}'`,
        `    node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); const s = r[Math.min(Number(process.argv[2]), r.length - 1)]; console.log(s === null ? "" : "4242 " + s)' '${path.join(dir, "runs.json")}' "$n"`,
        "    ;;",
        '  "run rerun")',
        `    f='${path.join(dir, "rerunfail")}'; left=$(cat "$f")`,
        '    if [ "$left" -gt 0 ]; then echo $((left - 1)) > "$f"; echo "HTTP 500" >&2; exit 1; fi',
        `    last=$(node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(r[Math.min(Number(process.argv[2]) - 1, r.length - 1)])' '${path.join(dir, "runs.json")}' "$n")`,
        '    if [ "$last" != completed ]; then echo "run 4242 cannot be rerun: it is still $last" >&2; exit 1; fi',
        "    ;;",
        '  "run cancel") ;;',
        '  *) echo "unexpected gh call: $*" >&2; exit 99 ;;',
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const r = spawnSync("bash", [path.join(here, "rerun-ci-full.sh")], {
      encoding: "utf8",
      env: { PATH: `${dir}:${process.env.PATH}`, GH_TOKEN: "t", GITHUB_REPOSITORY: "acme/widgets", HEAD_SHA: SHA, PR_NUMBER: "7", CI_FULL_RETRY_SECONDS: "0", CI_FULL_POLL_SECONDS: "0", CI_FULL_FIND_SECONDS: "0", CI_FULL_WAIT_SECONDS: "0", ...env },
    });
    const log = (() => {
      try {
        return readFileSync(calls, "utf8").trim().split("\n").filter(Boolean);
      } catch {
        return [];
      }
    })();
    return { status: r.status, out: r.stdout, err: r.stderr, log, verbs: log.map((l) => l.split(" ").slice(0, 2).join(" ")).filter((v) => v !== "run list" && v !== "pr view") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("rerun script: a completed run is re-run (same run id), against this repository and CI's workflow file", () => {
  const r = runRerun({ runs: ["completed"] });
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.verbs, ["run rerun"]);
  assert.ok(r.log.includes("run rerun 4242 --repo acme/widgets"));
  const list = r.log.find((l) => l.startsWith("run list"));
  assert.match(list, /--repo acme\/widgets/);
  assert.match(list, /--workflow ci\.yml/);
  assert.match(list, new RegExp(`--commit ${SHA}`));
  assert.match(list, /--event pull_request/);
});

test("rerun script: a queued run is left alone (it reads the label itself when it starts), not cancelled", () => {
  for (const status of ["queued", "waiting", "pending", "requested"]) {
    const r = runRerun({ runs: [status] });
    assert.equal(r.status, 0, `${status}: ${r.err}`);
    assert.deepEqual(r.verbs, [], status);
  }
});

test("rerun script: an in-progress run is cancelled, awaited until completed, then re-run", () => {
  const r = runRerun({ runs: ["in_progress", "in_progress", "completed"], env: { CI_FULL_WAIT_SECONDS: "10", CI_FULL_POLL_SECONDS: "1" } });
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.verbs, ["run cancel", "run rerun"]);
});

test("rerun script: a run that never finishes cancelling fails loudly and is not re-run", () => {
  const r = runRerun({ runs: ["in_progress"], env: { CI_FULL_WAIT_SECONDS: "0" } });
  assert.notEqual(r.status, 0);
  assert.match(r.err, /did not finish cancelling/);
  assert.deepEqual(r.verbs, ["run cancel"]);
});

test("rerun script: with no run for the head it fails loudly instead of doing nothing", () => {
  const r = runRerun({ runs: [null] });
  assert.notEqual(r.status, 0);
  assert.match(r.err, /no CI run found/);
  assert.deepEqual(r.verbs, []);
});

test("rerun script: if the PR head has moved on since the label event, no run is cancelled or re-run", () => {
  for (const runs of [["completed"], ["in_progress", "completed"], ["queued"]]) {
    const r = runRerun({ runs, head: "b".repeat(40) });
    assert.equal(r.status, 0, r.err);
    assert.deepEqual(r.log.map((l) => l.split(" ").slice(0, 2).join(" ")), ["pr view"], runs.join());
    assert.equal(r.log.filter((l) => l.startsWith("run ")).length, 0, "not even a run list");
    assert.match(r.out, /moved on/);
  }
});

test("rerun script: if the current head cannot be read, no run is touched and the job does not fail", () => {
  const r = runRerun({ runs: ["in_progress", "completed"], head: null });
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.log.map((l) => l.split(" ").slice(0, 2).join(" ")), ["pr view"]);
  assert.match(r.err, /could not read the current head/);
});

test("rerun script: the head check asks the PR in this repository", () => {
  const r = runRerun({ runs: ["completed"] });
  assert.equal(r.log[0], "pr view 7 --repo acme/widgets --json headRefOid --jq .headRefOid");
});

test("rerun script: a failed re-run is retried once; a second failure fails the job loudly", () => {
  const once = runRerun({ runs: ["completed"], rerunFailures: 1 });
  assert.equal(once.status, 0, once.err);
  assert.equal(once.verbs.filter((v) => v === "run rerun").length, 2);
  const twice = runRerun({ runs: ["in_progress", "completed"], rerunFailures: 2, env: { CI_FULL_WAIT_SECONDS: "10", CI_FULL_POLL_SECONDS: "1" } });
  assert.notEqual(twice.status, 0);
  assert.match(twice.err, /failed twice/);
  assert.equal(twice.verbs.filter((v) => v === "run rerun").length, 2, "exactly one retry");
});

test("rerun script: a missing token, repository or a malformed SHA is refused before any gh call", () => {
  for (const env of [{ GH_TOKEN: "" }, { GITHUB_REPOSITORY: "" }, { GITHUB_REPOSITORY: "a b/c" }, { HEAD_SHA: "main" }, { HEAD_SHA: `${SHA};x` }, { PR_NUMBER: "" }, { PR_NUMBER: "7/x" }]) {
    const r = runRerun({ runs: ["completed"], env });
    assert.notEqual(r.status, 0, JSON.stringify(env));
    assert.deepEqual(r.log, [], JSON.stringify(env));
  }
});

test("ci.yml: the token stays read-only (top level contents read; jobs add at most pull-requests read; nothing that writes)", () => {
  assert.deepEqual(ciDoc.permissions, { contents: "read" });
  for (const [name, job] of Object.entries(ciDoc.jobs)) {
    // the summary job only reads `needs`, so it gets no token scopes at all
    assert.deepEqual(job.permissions, ["workspace-e2e-required", "check"].includes(name) ? {} : { contents: "read", "pull-requests": "read" }, name);
  }
});

test("label workflow: no plain scalar value contains a colon and a space", () => {
  noComments(labelYml).split("\n").forEach((line, i) => {
    const m = /^\s*(?:- )?[A-Za-z_-]+:\s+(\S.*)$/.exec(line);
    if (!m) return;
    const value = m[1];
    if (/^["'|>\[{]/.test(value) || value.startsWith("${{")) return;
    assert.ok(!/: |:$/.test(value.replace(/\$\{\{.*?\}\}/g, "").replace(/'[^']*'/g, "")), `line ${i + 1}: ${line.trim()}`);
  });
});

// ---- the scope steps read the label from the API, not the payload ----------------------------------
test("ci.yml: no step passes the event payload's labels to the classifier", () => {
  assert.doesNotMatch(noComments(ci), /pull_request\.labels/, "the payload label list is stale on a re-run");
  assert.doesNotMatch(noComments(ci), /CI_PR_LABELS|--labels "/);
});

// ---- the check job -----------------------------------------------------------
const CLASSIFIER = /node scripts\/ci\/affected\.mjs --base HEAD\^1 --head HEAD --force-full "\$CI_FORCE_FULL" --labels-api --github/;
// The two scope steps take the range and the event from the environment (D#848 R3): a pull request gets
// HEAD^1..HEAD exactly as before, a merge queue group gets its base_sha..head_sha.
const SCOPE_CMD = /node scripts\/ci\/affected\.mjs --base "\$CI_SCOPE_BASE" --head "\$CI_SCOPE_HEAD" --force-full "\$CI_FORCE_FULL" --labels-api --github( --e2e-step)? --event "\$CI_EVENT_NAME"/;
const SCOPE_BASE_EXPR = "${{ github.event_name == 'merge_group' && github.event.merge_group.base_sha || 'HEAD^1' }}";
const SCOPE_HEAD_EXPR = "${{ github.event_name == 'merge_group' && github.event.merge_group.head_sha || 'HEAD' }}";

// The label is read from the API with a read-only token, as data in the environment; the event payload's
// label list is never used (a re-run replays it stale).
function assertReadsLabelsFromApi(text) {
  assert.match(text, /CI_PR_NUMBER: \$\{\{ github\.event\.pull_request\.number \}\}/);
  assert.match(text, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.doesNotMatch(text, /pull_request\.labels|CI_PR_LABELS/);
}

test("check job: the scope step runs on pull requests and merge groups, on HEAD^1..HEAD or the group's range, with both kill-switch inputs", () => {
  const s = stepNamed(checkSteps, "CI scope");
  assert.equal(ifOf(s), "github.event_name == 'pull_request' || github.event_name == 'merge_group'");
  assert.match(s.text, SCOPE_CMD);
  assert.ok(s.text.includes(`CI_SCOPE_BASE: ${SCOPE_BASE_EXPR}`));
  assert.ok(s.text.includes(`CI_SCOPE_HEAD: ${SCOPE_HEAD_EXPR}`));
  assert.ok(s.text.includes("CI_EVENT_NAME: ${{ github.event_name }}"));
  assert.match(s.text, /CI_FORCE_FULL: \$\{\{ vars\.CI_FORCE_FULL \}\}/);
  assertReadsLabelsFromApi(s.text);
  // the labels reach the script as data: never spliced into the shell text
  assert.doesNotMatch(s.text.split("run:")[1], /\$\{\{/);
  assert.match(checkJob, /fetch-depth: 2/);
});

test("check job: the classifier runs before the checks and after the unconditional safety steps", () => {
  const idx = (n) => checkSteps.findIndex((s) => s.name === n);
  assert.ok(idx("Secret scan of the change") < idx("CI scope"));
  assert.ok(idx("Migration compatibility lint") < idx("CI scope"));
  assert.ok(idx("CI scope") < idx("Run checks"));
});

test("check job: the secret scan, the migration lint and its tests have no if:", () => {
  for (const name of ["Secret scan of the change", "Migration compatibility lint", "Migration lint and secret scan tests"]) {
    assert.equal(ifOf(stepNamed(checkSteps, name)), null, `${name} has an if:`);
    assert.doesNotMatch(stepNamed(checkSteps, name).text, /continue-on-error/);
  }
});

test("check job: the scope tests run in the same step as the migration lint tests", () => {
  const run = stepNamed(checkSteps, "Migration lint and secret scan tests").text;
  for (const f of ["check-migration-compat.test.mjs", "affected.test.mjs", "ci-workflow.test.mjs"]) assert.ok(run.includes(f), f);
});

test("push to main: the classifier is not consulted and check.sh runs with no affected list", () => {
  assert.equal(runs(stepNamed(checkSteps, "CI scope"), ctxFor("push", false)), false, "a push never reaches the classifier");
  assert.equal(runs(stepNamed(checkSteps, "CI scope"), ctxFor("push", true)), false);
  const push = stepNamed(checkSteps, "CI scope (push to main)");
  assert.equal(ifOf(push), "github.event_name != 'pull_request' && !github.event.repository.private");
  assert.match(push.text, /CI scope: full \(push to main\)/);
  assert.doesNotMatch(push.text, /affected\.mjs/);
  const run = stepNamed(checkSteps, "Run checks");
  assert.match(run.text, /if \[ "\$GITHUB_EVENT_NAME" != pull_request \]; then unset FX_CHECK_AFFECTED; fi\n\s+nix develop \.#ci --command bash scripts\/check\.sh/);
  assert.doesNotMatch(run.text.split("env:")[1]?.split("run:")[0] ?? "", /FX_CHECK_AFFECTED/, "not set from the step's own env");
  // The checks run on every event but an overlay-only pull request on the private repository (see "overlay-only" below).
  assert.equal(ifOf(run), OVERLAY_OFF, "the checks run unless the classifier answered overlay");
  // the only mention of the classifier in the job is the pull-request step
  assert.equal(checkSteps.filter((s) => /affected\.mjs/.test(s.text.replace(/node --test.*/g, ""))).length, 1);
});

test("check job: the Node 22 runner-protocol step runs on push and when the package is affected", () => {
  const s = stepNamed(checkSteps, "Runner protocol tests on Node 22");
  assert.equal(ifOf(s), `(github.event_name != 'pull_request' || env.CI_SCOPE_RUNNER_PROTOCOL != 'false') && !(${PRIVATE_PUSH}) && env.CI_SAME_TREE != 'true'`);
});

test("check job: nothing is narrowed outside Run checks and the Node 22 step", () => {
  const guarded = checkSteps.filter((s) => ifOf(s) !== null).map((s) => s.name).sort();
  assert.deepEqual(guarded, [
    "CI scope",
    "CI scope (push to main)",
    "CI scope (push to private main)",
    "Install Nix (hosted)",
    "Allow Chromium's user-namespace sandbox (hosted)",
    "Nix store cache (hosted)",
    "Overlay checks",
    "Paired copy",
    "Rollup",
    "Run checks",
    "Runner protocol tests on Node 22",
    "Same tree",
    "pnpm store cache (hosted)",
  ].sort());
});

// ---- the e2e job -----------------------------------------------------------
test("e2e job: the job-level if (pull requests only, any head repo, CI_DISABLED stands it down) and the matrix", () => {
  const head = e2eJob.slice(0, e2eJob.indexOf("\n    steps:"));
  assert.match(head, /\n    name: workspace-e2e-shard \(\$\{\{ matrix\.project \}\} \$\{\{ matrix\.shard \}\}\/3\)\n/);
  assert.match(head, /\n    if: vars\.CI_DISABLED != 'true' && \(github\.event_name == 'pull_request' \|\| github\.event_name == 'merge_group'\)\n/);
  assert.match(head, /\n        project: \[desktop, phone, tablet\]\n/);
  assert.match(head, /\n        shard: \[1, 2, 3\](\n|$)/);
  assert.match(head, /\n      fail-fast: false\n/);
});

test("e2e job: the run step passes the project and shard `n/3` to playwright, so the three shards together cover every spec once", () => {
  const run = stepNamed(e2eSteps, "Run workspace e2e (${{ matrix.project }})").text;
  assert.match(run, /E2E_SHARD: \$\{\{ matrix\.shard \}\}/);
  assert.match(run, /pnpm --filter workspace e2e --project="\$E2E_PROJECT" --shard="\$E2E_SHARD\/3"/);
});

test("e2e summary job: reports the required names `workspace-e2e (desktop|phone|tablet)`, waits on every shard, and fails unless they all succeeded", () => {
  const head = noComments(e2eRequiredJob.slice(0, e2eRequiredJob.indexOf("\n    steps:")));
  assert.match(head, /\n    name: workspace-e2e \(\$\{\{ matrix\.project \}\}\)\n/);
  assert.match(head, /\n        project: \[desktop, phone, tablet\](\n|$)/);
  assert.match(head, /\n    needs: workspace-e2e\n/);
  assert.match(head, /\n    timeout-minutes: 5\n/);
  const doc = ciDoc.jobs["workspace-e2e-required"];
  // same job-level condition as the shards, plus always() so a failed, cancelled or skipped shard still reports
  assert.equal(doc.if, ciDoc.jobs["workspace-e2e"].if.replace("&& (", "&& always() && ("));
  assert.ok(doc.if.startsWith("vars.CI_DISABLED != 'true'"));
  assert.doesNotMatch(doc.if, /CI_SCOPE|overlay/i, "no scope in the job-level if: a scope skip is a success of every shard");
  const steps = stepsOf(e2eRequiredJob);
  assert.equal(steps.length, 1);
  assert.doesNotMatch(steps[0].text, /\n {8}if:/, "the check step is unconditional");
  assert.match(steps[0].text, /SHARDS_RESULT: \$\{\{ needs\.workspace-e2e\.result \}\}/);
  assert.match(steps[0].text, /\[ "\$SHARDS_RESULT" = success \]/);
  // skipped, cancelled and failure all fail the check; only success passes it
  const passes = (result) => spawnSync("bash", ["-c", '[ "$SHARDS_RESULT" = success ]'], { env: { SHARDS_RESULT: result } }).status === 0;
  assert.deepEqual(["success", "failure", "cancelled", "skipped"].map(passes), [true, false, false, false]);
});

test("e2e job: the skip is not a job-level if", () => {
  const head = noComments(e2eJob.slice(0, e2eJob.indexOf("\n    steps:")));
  const jobIfs = head.split("\n").filter((l) => /^ {4}if:/.test(l));
  assert.equal(jobIfs.length, 1);
  assert.doesNotMatch(jobIfs[0], /CI_SCOPE|affected|e2e/i, "the job-level if must not depend on the scope");
  assert.doesNotMatch(head, /\n {4}needs:/, "the job must not wait on another job: a skipped dependency skips it by name");
});

test("e2e job: the first step after checkout (and the hosted-only Nix install) runs the classifier and prints the skip line", () => {
  assert.match(e2eSteps[0].text, /actions\/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7\.0\.1/);
  assert.match(e2eSteps[0].text, /fetch-depth: 2/);
  const rest = e2eSteps.slice(1);
  const first = rest.find((s) => !/\(hosted\)$/.test(s.name));
  assert.equal(first.name, "E2E scope (${{ matrix.project }})");
  assert.match(first.text, SCOPE_CMD);
  assert.match(first.text, /--e2e-step/);
  assert.ok(first.text.includes(`CI_SCOPE_BASE: ${SCOPE_BASE_EXPR}`));
  assert.ok(first.text.includes(`CI_SCOPE_HEAD: ${SCOPE_HEAD_EXPR}`));
  assert.ok(first.text.includes("CI_EVENT_NAME: ${{ github.event_name }}"));
  assert.match(first.text, /CI_FORCE_FULL: \$\{\{ vars\.CI_FORCE_FULL \}\}/);
  assertReadsLabelsFromApi(first.text);
  assert.equal(ifOf(first), null, "the scope step itself always runs");
  // only the Nix install (needed to run the step on a hosted runner) may come before it
  const before = rest.slice(0, rest.indexOf(first));
  assert.deepEqual(before.map((s) => s.name), ["Install Nix (hosted)"]);
  assert.equal(ifOf(before[0]), EPHEMERAL);
});

test("e2e job: every step after the scope step is guarded on the scope answer", () => {
  const at = e2eSteps.findIndex((s) => s.name === "E2E scope (${{ matrix.project }})");
  const later = e2eSteps.slice(at + 1).filter((s) => s.name !== "Paired copy" && !s.name.startsWith("Same tree") && !s.name.startsWith("Rollup"));
  assert.ok(later.length >= 4);
  for (const s of later) {
    assert.match(ifOf(s) ?? "", /env\.CI_SCOPE_E2E == 'true'/, `${s.name} is not guarded`);
  }
  assert.match(ifOf(stepNamed(e2eSteps, "Run workspace e2e (${{ matrix.project }})")), /^env\.CI_SCOPE_E2E == 'true'$/);
  assert.match(ifOf(stepNamed(e2eSteps, "Pick free e2e ports (${{ matrix.project }})")), /^env\.CI_SCOPE_E2E == 'true'$/);
  // Only the Nix store cache may be continue-on-error: a cache problem must never fail CI.
  for (const s of e2eSteps.filter((x) => !isNixCache(x))) assert.doesNotMatch(s.text, /continue-on-error/, s.name);
});


// ---- the runner end-to-end job (D#6 R4d-6) -------------------------------------
test("e2e-runner job: runs on every pull request and push (only CI_DISABLED stands it down), never narrowed by the scope classifier, and waits on no other job", () => {
  const job = ciDoc.jobs["e2e-runner"];
  assert.equal(job.if, "vars.CI_DISABLED != 'true'");
  assert.equal(job["runs-on"], GUARD);
  assert.deepEqual(job.permissions, { contents: "read", "pull-requests": "read" });
  assert.equal(job.needs, undefined);
  // 30 minutes everywhere but a merge queue run with rollups switched on (vars.ROLLUP_ENABLED), which adds the wait (see the rollup test).
  assert.equal(job["timeout-minutes"], "${{ github.event_name == 'merge_group' && vars.ROLLUP_ENABLED == 'true' && 115 || 30 }}");
  const text = noComments(runnerE2eJob);
  // The one narrowing: an overlay-only pull request on the private repository (no product code changed).
  // Nothing else of the classifier's answer is read, so a package change never skips the test.
  assert.deepEqual([...new Set(text.match(/CI_SCOPE_[A-Z0-9_]+/g))], ["CI_SCOPE_OVERLAY"], "only the overlay answer is read");
  assert.doesNotMatch(text, /secrets\./);
});

test("e2e-runner job: no model call and no secret: the workflow forbids model calls, and the one run step is the package script under the ci shell", () => {
  assert.equal(ciDoc.env.FX_FORBID_MODEL_CALLS, "1");
  const steps = runnerE2eSteps;
  assert.equal(steps[0].text.includes("actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1"), true);
  assert.match(steps[0].text, /persist-credentials: false/);
  const run = stepNamed(steps, "Run the end-to-end runner test");
  assert.equal(ifOf(run), OVERLAY_OFF, "the test step runs unless the classifier answered overlay");
  assert.doesNotMatch(run.text, /continue-on-error/);
  assert.match(run.text, /\n {8}run: nix develop \.#ci --command bash -euo pipefail -c 'pnpm install --frozen-lockfile && pnpm test:e2e-runner'\n?$/);
  assert.equal(steps[steps.length - 1].name, run.name, "nothing runs after the test, so its result is the job's");
});

test("e2e-runner job: the hosted setup is the check job's: gated on an ephemeral runner, each step with a short timeout, only the Nix store cache may fail softly", () => {
  const hosted = installers(runnerE2eSteps);
  assert.deepEqual(hosted.map((s) => s.name), ["Install Nix (hosted)", "Nix store cache (hosted)", "pnpm store cache (hosted)"]);
  assert.equal(ifOf(hosted[0]), EPHEMERAL);
  assert.equal(ifOf(hosted[2]), EPHEMERAL);
  assert.match(ifOf(hosted[1]), /^runner\.environment == 'github-hosted' && !startsWith\(vars\.CI_RUNS_ON, 'ubicloud'\)$/);
  for (const s of hosted) {
    const t = Number((/^ {8}timeout-minutes: (\d+)$/m.exec(s.text) ?? [])[1]);
    assert.ok(Number.isInteger(t) && t > 0 && t <= 10, `${s.name}: timeout-minutes ${t}`);
    assert.equal(/continue-on-error/.test(s.text), isNixCache(s), s.name);
  }
  // the same steps, word for word, as the check job's (same pinned actions)
  for (const name of ["Install Nix (hosted)", "Nix store cache (hosted)", "pnpm store cache (hosted)"]) {
    assert.equal(stepNamed(runnerE2eSteps, name).text.trim(), stepNamed(checkSteps, name).text.trim(), name);
  }
});

test("e2e-runner job: the ordinary vitest run leaves the end-to-end test out, and the package script, with its own config, is the only way in", () => {
  const config = readFileSync(path.join(repoRoot, "packages/worker/vitest.config.ts"), "utf8");
  assert.match(config, /\n {4}exclude: \[\.\.\.configDefaults\.exclude, "test\/e2e\/\*\*"\],\n/);
  const e2eConfig = readFileSync(path.join(repoRoot, "packages/worker/vitest.e2e.config.ts"), "utf8");
  assert.match(e2eConfig, /include: \["test\/e2e\/\*\*\/\*\.test\.ts"\]/);
  assert.match(e2eConfig, /setupFiles: \["\.\.\/test-guard\/src\/setup\.ts"/, "the model-call guard stays wired in");
  const workerPkg = JSON.parse(readFileSync(path.join(repoRoot, "packages/worker/package.json"), "utf8"));
  assert.match(workerPkg.scripts["test:e2e-runner"], /FX_FORBID_MODEL_CALLS=1 vitest run --config vitest\.e2e\.config\.ts$/);
  assert.match(workerPkg.scripts["test:e2e-runner"], /-u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN/);
  const rootPkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  assert.equal(rootPkg.scripts["test:e2e-runner"], "pnpm --filter @fx/worker run test:e2e-runner");
});

// ---- hosted setup gating (GitHub-hosted and Ubicloud) ---------------------------
/** Evaluate a step's `if:` for the hosted-gate subset: env.CI_SCOPE_E2E, runner.environment, vars.CI_RUNS_ON. */
function evalIf(expr, { runnerEnv, runsOn, scope = "true" }) {
  if (expr === null) return true;
  const js = expr
    .replace(/!startsWith\(vars\.CI_RUNS_ON, 'ubicloud'\)/g, () => String(!runsOn.startsWith("ubicloud")))
    .replace(/runner\.environment/g, JSON.stringify(runnerEnv))
    .replace(/vars\.CI_RUNS_ON/g, JSON.stringify(runsOn))
    .replace(/env\.CI_SCOPE_E2E/g, JSON.stringify(scope));
  assert.match(js, /^[\s"'a-z0-9_=!&|()-]*$/i, `unexpected syntax in if: ${expr}`);
  return Function(`return (${js.replace(/ == /g, " === ").replace(/ != /g, " !== ")})`)();
}
const installers = (steps) => steps.filter((s) => /\(hosted\)$/.test(s.name));
const isNixCache = (s) => s.name === "Nix store cache (hosted)";
const gated = (steps) => installers(steps).filter((s) => /runner\.environment/.test(ifOf(s) ?? ""));

test("hosted setup: with CI_RUNS_ON unset, the owner's machine runs no installer", () => {
  for (const steps of [checkSteps, e2eSteps]) {
    assert.ok(gated(steps).length >= 3);
    for (const s of installers(steps)) {
      assert.equal(evalIf(ifOf(s), { runnerEnv: "self-hosted", runsOn: "" }), false, s.name);
    }
  }
});

test("hosted setup: with CI_RUNS_ON set (Ubicloud, self-hosted environment) Nix installs and the Nix store cache does not run", () => {
  for (const runsOn of ["ubicloud-standard-2", "ubuntu-latest"]) {
    for (const steps of [checkSteps, e2eSteps]) {
      for (const s of installers(steps)) {
        // magic-nix-cache hangs against Ubicloud's replacement cache service: it must not run there.
        const want = !isNixCache(s);
        assert.equal(evalIf(ifOf(s), { runnerEnv: "self-hosted", runsOn }), want, `${s.name} on ${runsOn}`);
      }
    }
  }
});

test("Nix store cache: Ubicloud reporting github-hosted still skips it; unset runs it; it is continue-on-error", () => {
  for (const steps of [checkSteps, e2eSteps]) {
    const cache = installers(steps).find(isNixCache);
    assert.equal(evalIf(ifOf(cache), { runnerEnv: "github-hosted", runsOn: "ubicloud-standard-2" }), false);
    assert.equal(evalIf(ifOf(cache), { runnerEnv: "github-hosted", runsOn: "" }), true);
    assert.equal(evalIf(ifOf(cache), { runnerEnv: "self-hosted", runsOn: "" }), false);
    assert.match(cache.text, /^ {8}continue-on-error: true$/m);
  }
});

test("hosted setup: CI_RUNS_ON=self-hosted names the owner's machine, so no installer runs there either", () => {
  for (const steps of [checkSteps, e2eSteps]) {
    for (const s of installers(steps)) {
      assert.equal(evalIf(ifOf(s), { runnerEnv: "self-hosted", runsOn: "self-hosted" }), false, s.name);
    }
  }
});

test("hosted setup: a GitHub-hosted runner still runs the installers, and e2e ones stay scope-guarded", () => {
  for (const steps of [checkSteps, e2eSteps]) {
    for (const s of installers(steps)) {
      assert.equal(evalIf(ifOf(s), { runnerEnv: "github-hosted", runsOn: "" }), true, s.name);
    }
  }
  for (const s of installers(e2eSteps).filter((x) => x.name !== "Install Nix (hosted)")) {
    assert.equal(evalIf(ifOf(s), { runnerEnv: "self-hosted", runsOn: "ubicloud-standard-2", scope: "false" }), false, s.name);
  }
});

test("hosted setup: every hosted step has a timeout-minutes, so a hang cannot burn the budget", () => {
  for (const steps of [checkSteps, e2eSteps]) {
    assert.ok(installers(steps).length >= 4);
    for (const s of installers(steps)) {
      const t = Number((/^ {8}timeout-minutes: (\d+)$/m.exec(s.text) ?? [])[1]);
      assert.ok(Number.isInteger(t) && t > 0 && t <= 10, `${s.name}: timeout-minutes ${t}`);
    }
  }
  assert.ok(installers(checkSteps).some(isNixCache) && installers(e2eSteps).some(isNixCache));
});

// ---- scripts/check.sh --------------------------------------------------------
const TODAY = [
  "pnpm install",
  "declared cross-package imports",
  "pnpm lint",
  "pnpm typecheck",
  "scripts/check-globalsetup-env.sh",
  "scripts/check-agent-run-columns.sh",
  "pnpm test",
  "fx-vmhelper go vet and go test",
  "sitekit-checks browser tier",
  "packages/db neon-shape migrations",
  "packages/db migration order",
  "pnpm --filter web build",
  "apps/web next-server trace check",
  "apps/web baked build-path check",
  "pnpm test:guard",
];

function checkSh(env) {
  const clean = { ...process.env };
  for (const k of ["FX_CHECK_AFFECTED", "FX_CHECK_DRY_RUN", "FX_BROWSER_TIER", "GITHUB_EVENT_NAME", "FX_VITEST_MAX_WORKERS", "RUNNER_ENVIRONMENT"]) delete clean[k];
  delete clean.FX_CHECK_LINT_PATHS;
  const r = spawnSync("bash", ["scripts/check.sh"], { cwd: repoRoot, encoding: "utf8", env: { ...clean, FX_CHECK_DRY_RUN: "1", PLAYWRIGHT_BROWSERS_PATH: "/x", ...env } });
  const lines = r.stdout.split("\n");
  return { status: r.status, out: r.stdout, err: r.stderr, headers: lines.filter((l) => l.startsWith("==> ") && !l.startsWith("==> vitest workers:")), lines };
}
const headerNames = (r) => r.headers.map((h) => h.slice(4).replace(/ -- skipped.*$/, "").replace(/ \(affected [a-z]+\)$/, ""));

test("check.sh with nothing set prints every step header it printed before, in order", () => {
  const r = checkSh({});
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.headers, TODAY.map((h) => `==> ${h}`));
  assert.ok(r.lines.includes("(dry run) pnpm lint"));
  assert.ok(r.lines.includes("(dry run) pnpm typecheck"));
  assert.ok(r.lines.some((l) => /^\(dry run\) env -u ANTHROPIC_API_KEY .* pnpm test$/.test(l)));
  assert.doesNotMatch(r.out, /affected mode/);
});

const testLine = (r) => r.lines.find((l) => /^\(dry run\) env -u ANTHROPIC_API_KEY .* pnpm test( |$)/.test(l));

test("check.sh caps vitest workers at 3 on a self-hosted runner with no override", () => {
  const r = checkSh({ RUNNER_ENVIRONMENT: "self-hosted" });
  assert.equal(r.status, 0, r.err);
  assert.ok(r.lines.includes("==> vitest workers: 3 (FX_VITEST_MAX_WORKERS or self-hosted default)"));
  assert.match(testLine(r), / pnpm test --minWorkers=3 --maxWorkers=3$/);
});

test("FX_VITEST_MAX_WORKERS overrides the self-hosted default, and applies off-runner too", () => {
  const a = checkSh({ RUNNER_ENVIRONMENT: "self-hosted", FX_VITEST_MAX_WORKERS: "2" });
  assert.match(testLine(a), / pnpm test --minWorkers=2 --maxWorkers=2$/);
  const b = checkSh({ FX_VITEST_MAX_WORKERS: "1" });
  assert.match(testLine(b), / pnpm test --minWorkers=1 --maxWorkers=1$/);
  const c = checkSh({ FX_VITEST_MAX_WORKERS: "abc" });
  assert.notEqual(c.status, 0);
});

test("FX_VITEST_MAX_WORKERS validator: only a positive integer without a leading zero, at most 1024", () => {
  for (const v of ["3", "12", "1", "1024"]) {
    const r = checkSh({ FX_VITEST_MAX_WORKERS: v });
    assert.equal(r.status, 0, `${v}: ${r.err}`);
    assert.match(testLine(r), new RegExp(` pnpm test --minWorkers=${v} --maxWorkers=${v}$`));
  }
  for (const v of ["0", "00", "03", "-1", "-3", "abc", "3x", " 3", "3 ", "1.5", "1025", "99999"]) {
    const r = checkSh({ FX_VITEST_MAX_WORKERS: v });
    assert.notEqual(r.status, 0, `'${v}' must be refused`);
    assert.match(r.err, /^FAILED FX_VITEST_MAX_WORKERS must be a positive integer, got '/m, v);
    assert.ok(!r.out.includes("pnpm test"), `'${v}' must stop before any test step`);
  }
  // Non-ASCII digits must be refused too, under a UTF-8 locale, where a bash [0-9] range can match them.
  const wide = "\uFF11\uFF12"; // full-width 12
  for (const v of ["\u00B2", "\u00B9\u00B2", "\u0663", wide, "1\u0662", "\u0661"]) {
    const r = checkSh({ FX_VITEST_MAX_WORKERS: v, LC_ALL: "C.UTF-8", LANG: "C.UTF-8" });
    assert.notEqual(r.status, 0, `'${v}' must be refused under a UTF-8 locale`);
    assert.match(r.err, /^FAILED FX_VITEST_MAX_WORKERS must be a positive integer, got '/m, v);
    assert.ok(!r.out.includes("pnpm test"), `'${v}' must stop before any test step`);
  }
  // An empty value counts as unset: no cap off a self-hosted runner.
  const e = checkSh({ FX_VITEST_MAX_WORKERS: "" });
  assert.equal(e.status, 0, e.err);
  assert.ok(!e.out.includes("--maxWorkers"));
});

test("a bad FX_VITEST_MAX_WORKERS is refused before any step runs (not after install, lint and typecheck)", () => {
  const r = checkSh({ FX_VITEST_MAX_WORKERS: "03" });
  assert.notEqual(r.status, 0);
  assert.equal(r.headers.length, 0, `no step header may print first: ${r.headers.join(", ")}`);
  assert.ok(!r.out.includes("pnpm install"));
});

test("a bad FX_VITEST_MAX_WORKERS stops a self-hosted run too, instead of falling back to 3", () => {
  const r = checkSh({ RUNNER_ENVIRONMENT: "self-hosted", FX_VITEST_MAX_WORKERS: "03" });
  assert.notEqual(r.status, 0);
  assert.ok(!r.out.includes("pnpm test"));
});

test("hosted runners and local runs pass no worker flag unless the variable is set", () => {
  for (const env of [{}, { RUNNER_ENVIRONMENT: "github-hosted" }]) {
    const r = checkSh(env);
    assert.equal(r.status, 0, r.err);
    assert.ok(!r.out.includes("vitest workers"));
    assert.ok(!r.out.includes("--maxWorkers"));
  }
});

test("the worker cap reaches the affected-mode vitest run too", () => {
  const r = checkSh({ FX_CHECK_AFFECTED: "packages/api", RUNNER_ENVIRONMENT: "self-hosted" });
  assert.match(r.out, /vitest run --minWorkers=3 --maxWorkers=3 --project NAMES/);
});

test("an empty FX_CHECK_AFFECTED is a full run: a variable that failed to populate must widen", () => {
  const r = checkSh({ FX_CHECK_AFFECTED: "" });
  assert.deepEqual(r.headers, TODAY.map((h) => `==> ${h}`));
});

test("check.sh in affected mode narrows lint, typecheck and tests to the listed packages", () => {
  const r = checkSh({ FX_CHECK_AFFECTED: "packages/env-spec,packages/env-build" });
  assert.equal(r.status, 0, r.err);
  assert.ok(r.lines.includes("(dry run) pnpm exec eslint packages/env-spec packages/env-build"));
  assert.ok(r.lines.includes("(dry run) pnpm --filter ./packages/env-spec --filter ./packages/env-build --if-present run typecheck"));
  assert.ok(r.headers.includes("==> pnpm lint (affected packages)"));
  assert.ok(r.headers.includes("==> pnpm typecheck (affected packages)"));
  assert.ok(r.headers.includes("==> pnpm test (affected projects)"));
  // every step is still accounted for, run or visibly skipped
  assert.deepEqual(headerNames(r), TODAY);
  assert.equal(r.headers.length, TODAY.length);
});

test("check.sh in affected mode runs the web build only when apps/web is affected", () => {
  const without = checkSh({ FX_CHECK_AFFECTED: "packages/env-spec" });
  for (const h of ["pnpm --filter web build", "apps/web next-server trace check", "apps/web baked build-path check"]) {
    assert.ok(without.headers.includes(`==> ${h} -- skipped, apps/web not affected`), h);
  }
  assert.ok(!without.out.includes("(dry run) pnpm --filter web build"));
  const withWeb = checkSh({ FX_CHECK_AFFECTED: "packages/env-spec,apps/web" });
  for (const h of ["pnpm --filter web build", "apps/web next-server trace check", "apps/web baked build-path check"]) {
    assert.ok(withWeb.headers.includes(`==> ${h}`), h);
  }
});

test("check.sh in affected mode runs the browser tier only when sitekit-checks is affected, the neon-shape test only for db", () => {
  const without = checkSh({ FX_CHECK_AFFECTED: "packages/env-spec" });
  assert.match(without.out, /SKIPPED browser tier: packages\/sitekit-checks is not affected/);
  assert.ok(!without.out.includes("test:browser"));
  assert.ok(without.headers.includes("==> packages/db neon-shape migrations -- skipped, packages/db not affected"));
  const withBoth = checkSh({ FX_CHECK_AFFECTED: "packages/sitekit-checks,packages/db" });
  assert.ok(withBoth.out.includes("(dry run) pnpm --filter @fx/sitekit-checks test:browser"));
  assert.ok(withBoth.headers.includes("==> packages/db neon-shape migrations"));
});

test("check.sh runs go vet and go test for fx-vmhelper when packages/fx-runner is affected, and says so when it is not", () => {
  const cmd = "(dry run) env GOTOOLCHAIN=local bash -c cd packages/fx-runner/vmhelper && go vet ./... && go test -count=1 ./...";
  assert.ok(checkSh({}).lines.includes(cmd), "full mode runs it");
  const hit = checkSh({ FX_CHECK_AFFECTED: "packages/fx-runner" });
  assert.ok(hit.lines.includes(cmd));
  assert.ok(hit.headers.includes("==> fx-vmhelper go vet and go test"));
  const miss = checkSh({ FX_CHECK_AFFECTED: "packages/env-spec" });
  assert.ok(miss.headers.includes("==> fx-vmhelper go vet and go test -- skipped, packages/fx-runner not affected"));
  assert.ok(!miss.out.includes("go vet ./..."));
  assert.ok(checkSh({ FX_CHECK_AFFECTED: "none" }).headers.includes("==> fx-vmhelper go vet and go test -- skipped, packages/fx-runner not affected"));
});

test("flake.nix puts go in sharedPackages, so the default and the ci shell both get it, and flake.lock still has one nixpkgs input", () => {
  const flake = readFileSync(path.join(repoRoot, "flake.nix"), "utf8");
  const shared = /sharedPackages = with pkgs; \[([\s\S]*?)\n      \];/.exec(flake);
  assert.ok(shared, "sharedPackages block");
  assert.match(shared[1], /\n {8}go\s/);
  assert.match(flake, /ci = pkgs\.mkShell \{[\s\S]*?packages = sharedPackages/);
  assert.match(flake, /default = pkgs\.mkShell \{\s*packages = sharedPackages/);
  const lock = JSON.parse(readFileSync(path.join(repoRoot, "flake.lock"), "utf8"));
  assert.deepEqual(Object.keys(lock.nodes).sort(), ["nixpkgs", "root"]);
});

test("check.sh in affected mode still runs the cheap guards, always", () => {
  for (const affected of ["packages/env-spec", "none"]) {
    const r = checkSh({ FX_CHECK_AFFECTED: affected });
    for (const h of ["pnpm install", "declared cross-package imports", "scripts/check-globalsetup-env.sh", "packages/db migration order", "pnpm test:guard"]) {
      assert.ok(r.headers.includes(`==> ${h}`), `${h} (${affected})`);
    }
    assert.ok(r.out.includes("(dry run) bash packages/db/scripts/check-migration-order.sh"));
    assert.ok(r.out.includes("(dry run) pnpm test:guard"));
  }
});

test("check.sh with `none` runs no lint, typecheck or tests and says so", () => {
  const r = checkSh({ FX_CHECK_AFFECTED: "none" });
  assert.equal(r.status, 0, r.err);
  for (const h of ["pnpm lint", "pnpm typecheck", "pnpm test"]) assert.ok(r.headers.includes(`==> ${h} -- skipped, no affected package`), h);
  assert.ok(!r.out.includes("eslint"));
});

test("check.sh refuses the browser-tier skip on pull_request, in both modes", () => {
  for (const affected of [undefined, "packages/env-spec"]) {
    const r = checkSh({ FX_BROWSER_TIER: "skip", GITHUB_EVENT_NAME: "pull_request", ...(affected ? { FX_CHECK_AFFECTED: affected } : {}) });
    assert.equal(r.status, 1, `${affected}`);
    assert.match(r.err, /FX_BROWSER_TIER=skip is not allowed on pull_request runs/);
  }
});

// ---- the shapes the content rules of the classifier rely on ------------------
// scripts/ci/affected.mjs reads ci.yml by content (ciWorkflowEffect): an edit confined to the node-test step's
// run line is exempt, an edit confined to the check job is not an e2e trigger. Both depend on the file keeping
// this shape, and both fail safe (full run, e2e on) when it does not, so a drift costs CI time, not coverage.
// This test makes the drift visible instead.
test("the classifier's content rules still find what they look for in ci.yml", async () => {
  const { ciWorkflowEffect, loadTriggers } = await import("./affected.mjs");
  const cw = loadTriggers().ci_workflow;
  assert.equal(cw.file, ".github/workflows/ci.yml");
  const step = checkSteps.filter((s) => s.name === cw.test_step);
  assert.equal(step.length, 1, `exactly one step named "${cw.test_step}"`);
  assert.match(step[0].text, /\n {8}run: nix develop .#ci --command node --test( [A-Za-z0-9_./-]+\.test\.mjs)+\s*$/);
  assert.deepEqual(cw.unit_job.split(","), ["check-static", "check-tests", "check"]);
  for (const name of cw.unit_job.split(",")) assert.match(ci, new RegExp(`\\n  ${name}:\\n`));
  assert.match(ci, /\n {2}workspace-e2e:\n/);
  // the e2e shard job does not read anything the check job produces
  assert.doesNotMatch(noComments(e2eJob), /needs:/);
  // required checks: the e2e job still reports under its real names, because it never skips at job level (above)
  // end to end, on a scratch repository holding this very file
  const dir = mkdtempSync(path.join(tmpdir(), "d507c-ci-"));
  try {
    const run = (...args) => spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" });
    run("init", "-q", "-b", "main");
    run("config", "commit.gpgsign", "false");
    const put = (text) => {
      const f = path.join(dir, ".github/workflows/ci.yml");
      spawnSync("mkdir", ["-p", path.dirname(f)]);
      writeFileSync(f, text);
      run("add", "-A");
      run("commit", "-q", "-m", "c");
      return run("rev-parse", "HEAD").stdout.trim();
    };
    const base = put(ci);
    const head = put(ci.replace(/^( {8}run: nix develop .#ci --command node --test .*)$/m, "$1 scripts/ci/new.test.mjs"));
    assert.deepEqual(ciWorkflowEffect(dir, base, head, cw), { exempt: true, e2e: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- standalone CI tests are linted in an affected run -----------------------
test("check.sh: FX_CHECK_LINT_PATHS adds paths to the affected lint, and alone it turns the lint on", () => {
  const withPkg = checkSh({ FX_CHECK_AFFECTED: "packages/env-spec", FX_CHECK_LINT_PATHS: "scripts/ci" });
  assert.equal(withPkg.status, 0, withPkg.err);
  assert.ok(withPkg.lines.includes("(dry run) pnpm exec eslint packages/env-spec scripts/ci"), withPkg.out);
  const alone = checkSh({ FX_CHECK_AFFECTED: "none", FX_CHECK_LINT_PATHS: "scripts/ci" });
  assert.equal(alone.status, 0, alone.err);
  assert.ok(alone.lines.includes("(dry run) pnpm exec eslint scripts/ci"), alone.out);
  // unset: unchanged
  assert.ok(checkSh({ FX_CHECK_AFFECTED: "packages/env-spec" }).lines.includes("(dry run) pnpm exec eslint packages/env-spec"));
  assert.ok(checkSh({ FX_CHECK_AFFECTED: "none" }).out.includes("pnpm lint -- skipped, no affected package"));
});

test("the classifier asks for scripts/ci to be linted exactly when a standalone test changed, and the environment file carries it", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "d507c-lint-"));
  const envFile = path.join(tmpdir(), `d507c-env-${process.pid}`);
  try {
    const vcs = (...a) => spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" });
    vcs("init", "-q", "-b", "main");
    mkdirSync(path.join(dir, "packages/a"), { recursive: true });
    writeFileSync(path.join(dir, "pnpm-workspace.yaml"), 'packages:\n  - "packages/*"\n');
    writeFileSync(path.join(dir, "packages/a/package.json"), '{"name":"a"}\n');
    vcs("add", "-A");
    vcs("commit", "-q", "-m", "base");
    const base = vcs("rev-parse", "HEAD").stdout.trim();
    mkdirSync(path.join(dir, "scripts/ci"), { recursive: true });
    writeFileSync(path.join(dir, "scripts/ci/new.test.mjs"), "// x\n");
    vcs("add", "-A");
    vcs("commit", "-q", "-m", "c");
    const head = vcs("rev-parse", "HEAD").stdout.trim();
    writeFileSync(envFile, "");
    // the scratch workspace has one package, so the real extra edges and repo-wide scans (which name real packages) are dropped
    const triggers = path.join(dir, "..", `d507c-triggers-${process.pid}.json`);
    writeFileSync(triggers, JSON.stringify({ ...JSON.parse(readFileSync(path.join(here, "full-run-triggers.json"), "utf8")), extra_edges: [], repo_wide_scans: [] }));
    const r = spawnSync(process.execPath, [path.join(here, "affected.mjs"), "--repo", dir, "--base", base, "--head", head, "--triggers", triggers, "--github"], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_ENV: envFile },
    });
    const out = JSON.parse(r.stdout);
    assert.equal(out.mode, "affected");
    assert.deepEqual(out.lint, ["scripts/ci"]);
    const env = readFileSync(envFile, "utf8");
    assert.match(env, /^FX_CHECK_AFFECTED=none$/m);
    assert.match(env, /^FX_CHECK_LINT_PATHS=scripts\/ci$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(envFile, { force: true });
    rmSync(path.join(dir, "..", `d507c-triggers-${process.pid}.json`), { force: true });
  }
});

test("eslint does not lint archive/** (archived material is not maintained)", async () => {
  // Read as text: this step runs before `pnpm install`, so no npm package can be imported here.
  const config = readFileSync(path.join(repoRoot, "eslint.config.mjs"), "utf8");
  const ignores = /\n {4}ignores: \[([\s\S]*?)\n {4}\],/.exec(config)?.[1] ?? "";
  const entries = ignores.split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
  assert.match(entries, /^\s*"archive\/\*\*",\s*$/m, "archive/** must be in the global ignores array");
  assert.doesNotMatch(entries, /"!archive/);
});

test("every nix develop in the workflow enters the lean ci shell (D#507)", () => {
  const uses = noComments(ci).match(/nix develop[^\n]*/g) ?? [];
  assert.ok(uses.length >= 7, `expected the workflow's nix develop calls, found ${uses.length}`);
  for (const u of uses) assert.match(u, /^nix develop \.#ci --command /, u);
});

test("flake: the ci shell shares its packages with default and has only python3 plus pyyaml, actionlint, dash, shellcheck and curl (no pythonEnv, anthropic, fastapi, sqlite or duckdb)", () => {
  const flake = readFileSync(path.join(repoRoot, "flake.nix"), "utf8");
  const ciShell = /\bci = pkgs\.mkShell \{([\s\S]*?)\n      \};/.exec(flake)?.[1];
  assert.ok(ciShell, "no ci shell in flake.nix");
  assert.match(ciShell, /packages = sharedPackages \+\+ \[ \(pkgs\.python312\.withPackages \(ps: \[ ps\.pyyaml \]\)\) pkgs\.actionlint pkgs\.dash pkgs\.shellcheck pkgs\.curl pkgs\.gawk pkgs\.diffutils pkgs\.perl pkgs\.socat \];/);
  assert.doesNotMatch(ciShell.replace(/^\s*#.*$/gm, ""), /pythonEnv|python312Override|anthropic|fastapi|sqlite|duckdb/);
  const defaultShell = /\bdefault = pkgs\.mkShell \{([\s\S]*?)\n        shellHook/.exec(flake)?.[1] ?? "";
  assert.match(defaultShell, /sharedPackages \+\+/);
  assert.match(defaultShell, /pythonEnv/);
});

test("flake: PLAYWRIGHT_BROWSERS_PATH is a real mkShell attribute in both shells, so nix print-dev-env lists it, and is not exported from shellHook", () => {
  const flake = readFileSync(path.join(repoRoot, "flake.nix"), "utf8");
  const code = flake.replace(/^\s*#.*$/gm, "");
  const attrs = code.match(/^\s+PLAYWRIGHT_BROWSERS_PATH = "\$\{playwrightBrowsers\}";$/gm) ?? [];
  assert.equal(attrs.length, 2, "one attribute in the ci shell and one in the default shell");
  assert.doesNotMatch(code, /export PLAYWRIGHT_BROWSERS_PATH/);
});

// =================================================================================================
// D#536 P6: CI on a public repository.
//
// A public repository gets free GitHub-hosted runners, and must never reach the owner's self-hosted one: not
// through CI_RUNS_ON, not from a fork pull request, not through a second workflow. These tests read every file
// in .github/workflows, evaluate the `runs-on` and `if:` expressions with GitHub's own `&&` / `||` / `==`
// semantics (not a string match), and run the two public-plane gate scripts on fixture inputs.
// No npm packages: this file runs before `pnpm install`. Python with PyYAML (the dev shell has it) parses YAML.
// =================================================================================================
import { copyFileSync, existsSync, readdirSync } from "node:fs";

function parseYamlText(text) {
  const py = spawnSync("python3", ["-c", "import sys, json, yaml; print(json.dumps(yaml.safe_load(sys.stdin.read())))"], { input: text, encoding: "utf8" });
  assert.equal(py.status, 0, `YAML did not parse (or PyYAML is missing from the dev shell): ${py.stderr}`);
  return JSON.parse(py.stdout);
}
const triggersOf = (doc) => doc.on ?? doc.true; // YAML 1.1 reads the key `on` as the boolean true
const WORKFLOW_DIR = path.join(repoRoot, ".github/workflows");
// The one private overlay workflow that has its own, stricter-by-name rules (see the "live-e2e exception" section at the end of
// this file). Keyed by the exact path. It is held out of `workflows` so the general tests below keep their assertions untouched;
// the same checks run on it, with the exception, in that section. On the public plane the file does not exist and nothing changes.
const LIVE_E2E_PATH = ".github/workflows/live-e2e.yml";
const workflows = readdirSync(WORKFLOW_DIR)
  .filter((f) => /\.ya?ml$/.test(f))
  .filter((f) => path.posix.join(".github/workflows", f) !== LIVE_E2E_PATH)
  .sort()
  .map((file) => {
    const text = readFileSync(path.join(WORKFLOW_DIR, file), "utf8");
    return { file, text, doc: parseYamlText(text) };
  });
const jobsOf = (doc) => Object.entries(doc.jobs ?? {});

// ---- an evaluator for the subset of GitHub expressions these workflows use ----------------------------------
// Values: string, boolean, null. `a && b` is a when a is falsy, else b; `a || b` is a when a is truthy, else b
// (so `false && x` is `false`, and `'' || 'y'` is `'y'`). Falsy: false, null, '', 0, NaN. `==` / `!=` compare
// strings case-insensitively and coerce mixed types to numbers, as GitHub does. Anything else (a function
// call, a matrix context, an unknown context name) throws, so an expression this file does not understand
// can never be taken for a safe one.
function evalExpr(src, ctx) {
  const toks = [];
  const re = /\s*(?:('(?:[^']|'')*')|(&&|\|\||==|!=|[(),!])|([A-Za-z_][A-Za-z0-9_.-]*))/y;
  let pos = 0;
  while (pos < src.length && src.slice(pos).trim() !== "") {
    re.lastIndex = pos;
    const m = re.exec(src);
    if (!m) throw new Error(`unsupported expression syntax at "${src.slice(pos)}" in: ${src}`);
    pos = re.lastIndex;
    if (m[1] !== undefined) toks.push({ t: "val", v: m[1].slice(1, -1).replace(/''/g, "'") });
    else if (m[2] !== undefined) toks.push({ t: "op", v: m[2] });
    else if (m[3] === "true" || m[3] === "false") toks.push({ t: "val", v: m[3] === "true" });
    else if (m[3] === "null") toks.push({ t: "val", v: null });
    else toks.push({ t: "ctx", v: m[3] });
  }
  let i = 0;
  const peek = () => toks[i];
  const take = () => toks[i++];
  const truthy = (v) => !(v === false || v === null || v === "" || v === 0 || Number.isNaN(v));
  const num = (v) => (v === null ? 0 : typeof v === "boolean" ? Number(v) : v === "" ? 0 : Number(v));
  const eq = (a, b) => {
    if (typeof a === typeof b) return typeof a === "string" ? a.toLowerCase() === b.toLowerCase() : a === b;
    return num(a) === num(b);
  };
  function primary() {
    const t = take();
    if (!t) throw new Error(`unexpected end of expression: ${src}`);
    if (t.t === "val") return t.v;
    if (t.t === "ctx") {
      // always() is true whenever the job's `if` is evaluated at all; it is the only function supported.
      if (t.v === "always" && peek()?.v === "(" && toks[i + 1]?.v === ")") {
        i += 2;
        return true;
      }
      // startsWith(a, b) / endsWith(a, b): GitHub compares case-insensitively and answers false for a non-string.
      if ((t.v === "startsWith" || t.v === "endsWith") && peek()?.v === "(") {
        take();
        const a = or();
        if (take()?.v !== ",") throw new Error(`missing , in: ${src}`);
        const b = or();
        if (take()?.v !== ")") throw new Error(`missing ) in: ${src}`);
        if (typeof a !== "string" || typeof b !== "string") return false;
        return t.v === "startsWith" ? a.toLowerCase().startsWith(b.toLowerCase()) : a.toLowerCase().endsWith(b.toLowerCase());
      }
      // github.event.schedule is the cron string of a scheduled run, and empty on every other event.
      if (t.v === "github.event.schedule" && !(t.v in ctx)) return "";
      // A repository variable that is not set reads as the empty string.
      if (t.v.startsWith("vars.") && !(t.v in ctx)) return "";
      // Payload fields, dispatch inputs and upstream job outputs that this run does not carry read as null.
      if (/^(github\.event\.deployment_status\.|github\.event\.changes\.|inputs\.|needs\.)/.test(t.v) && !(t.v in ctx)) return null;
      if (!(t.v in ctx)) throw new Error(`unsupported context "${t.v}" in: ${src}`);
      return ctx[t.v];
    }
    if (t.v === "(") {
      const v = or();
      if (take()?.v !== ")") throw new Error(`missing ) in: ${src}`);
      return v;
    }
    if (t.v === "!") return !truthy(primary());
    throw new Error(`unexpected "${t.v}" in: ${src}`);
  }
  function equality() {
    let l = primary();
    while (peek()?.t === "op" && (peek().v === "==" || peek().v === "!=")) {
      const op = take().v;
      const r = primary();
      l = op === "==" ? eq(l, r) : !eq(l, r);
    }
    return l;
  }
  function and() {
    let l = equality();
    while (peek()?.t === "op" && peek().v === "&&") {
      take();
      const r = equality();
      l = truthy(l) ? r : l;
    }
    return l;
  }
  function or() {
    let l = and();
    while (peek()?.t === "op" && peek().v === "||") {
      take();
      const r = and();
      l = truthy(l) ? l : r;
    }
    return l;
  }
  const v = or();
  if (i !== toks.length) throw new Error(`trailing tokens in: ${src}`);
  return v;
}
const unwrap = (s) => (/^\$\{\{\s*([\s\S]*?)\s*\}\}$/.exec(String(s).trim()) ?? [, null])[1];

// ---- the runner guard ------------------------------------------------------------------------------------
const HOSTED_LABEL = /^(ubuntu|macos|windows)-[A-Za-z0-9._-]+$/;
/** null when this `runs-on` value is allowed in a public repository's workflow, else the reason it is not. */
function judgeRunsOn(value) {
  if (typeof value !== "string") return `runs-on is not a plain string (${JSON.stringify(value)}): a list, mapping or group could name a self-hosted runner`;
  if (value === GUARD) return null;
  if (HOSTED_LABEL.test(value)) return null;
  return `runs-on ${JSON.stringify(value)} is neither the guarded expression nor a literal ubuntu-*, macos-* or windows-* label`;
}
/**
 * The literal runs-on values a job can have: its own, or, for exactly `${{ matrix.runner }}`, the `runner` of every entry in the
 * matrix's `include` list (a release matrix of four hosted platforms). A missing or non-literal entry stays an unreadable value, so
 * `judgeRunsOn` rejects it; any other matrix expression is still rejected as before.
 */
function runsOnValues(job) {
  if (unwrap(job["runs-on"]) !== "matrix.runner") return [job["runs-on"]];
  // Only a matrix made of `include` and nothing else: another axis (`runner: [self-hosted]`) or an `exclude` could add or hide runners.
  const matrix = job.strategy?.matrix;
  const include = matrix?.include;
  const onlyInclude = matrix !== null && typeof matrix === "object" && Object.keys(matrix).length === 1 && Array.isArray(include) && include.length > 0;
  return onlyInclude ? include.map((entry) => entry?.runner) : [job["runs-on"]];
}
/** What a job's runs-on resolves to for a repository with this `private` flag and CI_RUNS_ON value. */
function resolveRunsOn(value, { isPrivate, ciRunsOn }) {
  const expr = unwrap(value);
  if (expr === null) return value; // a literal label
  return evalExpr(expr, { "github.event.repository.private": isPrivate, "vars.CI_RUNS_ON": ciRunsOn });
}
const CI_RUNS_ON_VALUES = ["", "self-hosted", "[self-hosted, linux]", "self-hosted-2", "ubicloud-standard-2", "ubuntu-latest", "macos-latest", "my-own-runner"];

test("runner guard: every job of every workflow runs-on exactly the guarded expression or a literal ubuntu/macos/windows label", () => {
  assert.ok(workflows.length >= 2);
  let jobs = 0;
  for (const { file, doc } of workflows) {
    for (const [name, job] of jobsOf(doc)) {
      jobs += 1;
      for (const value of runsOnValues(job)) assert.equal(judgeRunsOn(value), null, `${file}: job ${name}`);
    }
  }
  assert.ok(jobs >= 4, "ci.yml has pr-gates, check and workspace-e2e; ci-full-label.yml has one");
});

test("runner guard: fixture workflows with a self-hosted-capable runs-on are rejected", () => {
  const fixtures = {
    "self-hosted": "self-hosted",
    "the old default expression": "${{ vars.CI_RUNS_ON || 'self-hosted' }}",
    "a label list": "[self-hosted, linux]",
    "the variable alone": "${{ vars.CI_RUNS_ON }}",
    "a matrix value": "${{ matrix.os }}",
    "fromJSON": "${{ fromJSON('[\"self-hosted\"]') }}",
    "a differently gated expression": "${{ github.event.repository.private && vars.CI_RUNS_ON || 'ubuntu-latest' }}",
    "the guard with the wrong fallback": "${{ github.event.repository.private && (vars.CI_RUNS_ON || 'self-hosted') || 'self-hosted' }}",
    "the guard without the private test": "${{ vars.CI_RUNS_ON || 'ubuntu-latest' }}",
    "a runner group": "{ group: owners-machine }",
  };
  for (const [what, runsOn] of Object.entries(fixtures)) {
    const doc = parseYamlText(`on: pull_request\njobs:\n  j:\n    runs-on: ${runsOn}\n    steps:\n      - run: echo\n`);
    assert.notEqual(judgeRunsOn(doc.jobs.j["runs-on"]), null, `${what} must be rejected`);
  }
  // A matrix job also names its runner outside the `runs-on:` line, which is why the value above is a plain string.
  const matrixDoc = parseYamlText("on: pull_request\njobs:\n  j:\n    strategy:\n      matrix:\n        os: [self-hosted]\n    runs-on: ${{ matrix.os }}\n    steps:\n      - run: echo\n");
  assert.notEqual(judgeRunsOn(matrixDoc.jobs.j["runs-on"]), null);
  // The one allowed matrix form is `${{ matrix.runner }}` over an include list of literal hosted labels, and one bad entry fails it.
  const matrixRunner = (runners) => parseYamlText(`on: workflow_dispatch\njobs:\n  j:\n    strategy:\n      matrix:\n        include:\n${runners.map((r) => `          - { runner: ${r} }\n`).join("")}    runs-on: \${{ matrix.runner }}\n    steps:\n      - run: echo\n`).jobs.j;
  assert.deepEqual(runsOnValues(matrixRunner(["ubuntu-latest", "macos-15"])).map(judgeRunsOn), [null, null]);
  assert.notEqual(runsOnValues(matrixRunner(["ubuntu-latest", "self-hosted"])).map(judgeRunsOn).find((reason) => reason !== null), undefined);
  // A second axis next to `include`, or an `exclude`, is refused: the axis can name a self-hosted runner.
  for (const extra of ["        runner: [self-hosted]\n", "        exclude:\n          - { runner: ubuntu-latest }\n", "        os: [self-hosted]\n"]) {
    const doc = parseYamlText(`on: workflow_dispatch\njobs:\n  j:\n    strategy:\n      matrix:\n${extra}        include:\n          - { runner: ubuntu-latest }\n    runs-on: \${{ matrix.runner }}\n    steps:\n      - run: echo\n`);
    assert.notEqual(runsOnValues(doc.jobs.j).map(judgeRunsOn).find((reason) => reason !== null), undefined, extra);
  }
  assert.notEqual(judgeRunsOn(runsOnValues(parseYamlText("on: workflow_dispatch\njobs:\n  j:\n    strategy:\n      matrix:\n        include:\n          - { platform: x }\n    runs-on: ${{ matrix.runner }}\n    steps:\n      - run: echo\n").jobs.j)[0]), null);
  for (const ok of [GUARD, "ubuntu-latest", "ubuntu-24.04", "macos-14", "macos-latest", "windows-2022"]) {
    assert.equal(judgeRunsOn(ok), null, ok);
  }
});

test("runner guard: the evaluator has GitHub's semantics (false && x is false, '' || y is y), and rejects what it cannot read", () => {
  assert.equal(evalExpr("a && b || 'z'", { a: false, b: "x" }), "z");
  assert.equal(evalExpr("a && b || 'z'", { a: true, b: "x" }), "x");
  assert.equal(evalExpr("a && b || 'z'", { a: true, b: "" }), "z");
  assert.equal(evalExpr("a && (b || 'y') || 'z'", { a: true, b: "" }), "y");
  assert.equal(evalExpr("v != 'true'", { v: "TRUE" }), false, "string comparison is case-insensitive");
  assert.equal(evalExpr("v != 'true'", { v: "" }), true);
  assert.equal(evalExpr("p == false", { p: false }), true);
  assert.throws(() => evalExpr("fromJSON(x)", { x: 1 }));
  assert.throws(() => evalExpr("matrix.os", {}));
});

test("runner guard: with repository.private == false every job resolves to a GitHub-hosted label, for every CI_RUNS_ON value", () => {
  let checked = 0;
  for (const { file, doc } of workflows) {
    for (const [name, job] of jobsOf(doc)) {
      for (const ciRunsOn of CI_RUNS_ON_VALUES) {
        for (const value of runsOnValues(job)) {
          const got = resolveRunsOn(value, { isPrivate: false, ciRunsOn });
          assert.match(String(got), HOSTED_LABEL, `${file}: ${name} with CI_RUNS_ON=${JSON.stringify(ciRunsOn)} resolved to ${JSON.stringify(got)}`);
          checked += 1;
        }
      }
    }
  }
  assert.ok(checked >= 4 * CI_RUNS_ON_VALUES.length);
  // The case the Spec names.
  assert.equal(evalExpr(unwrap(GUARD), { "github.event.repository.private": false, "vars.CI_RUNS_ON": "self-hosted" }), "ubuntu-latest");
  // A fork PR runs in the base repository's context, so a public repo's fork PR resolves the same way.
  assert.equal(evalExpr(unwrap(GUARD), { "github.event.repository.private": false, "vars.CI_RUNS_ON": "" }), "ubuntu-latest");
});

test("runner guard: a private repo keeps the self-hosted default and honours CI_RUNS_ON; the check has teeth", () => {
  const old = unwrap("${{ vars.CI_RUNS_ON || 'self-hosted' }}");
  assert.equal(evalExpr(old, { "vars.CI_RUNS_ON": "" }), "self-hosted", "the unguarded expression would reach the self-hosted runner");
  const guard = unwrap(GUARD);
  const priv = (v) => evalExpr(guard, { "github.event.repository.private": true, "vars.CI_RUNS_ON": v });
  assert.equal(priv(""), "self-hosted", "unset on a private repo: no hosted minutes by accident");
  assert.equal(priv("self-hosted"), "self-hosted");
  assert.equal(priv("ubicloud-standard-4"), "ubicloud-standard-4");
  assert.equal(priv("ubuntu-latest"), "ubuntu-latest");
});

// ---- the fork-PR model: what a workflow may be triggered by, read, and splice into a shell -------------------
const UNTRUSTED_IN_RUN = /\$\{\{[^}]*\b(github\.event\.pull_request\.(title|body|head\.ref|head\.label)|github\.head_ref|github\.event\.head_commit\.message|github\.event\.(issue|comment)\.(title|body))\b[^}]*\}\}/;
/** Every `run:` block in a workflow document that splices an attacker-chosen string into the shell. */
function untrustedInRun(doc) {
  const hits = [];
  for (const [name, job] of jobsOf(doc)) {
    for (const [i, step] of (job.steps ?? []).entries()) {
      if (typeof step.run === "string" && UNTRUSTED_IN_RUN.test(step.run)) hits.push(`${name} step ${i + 1}`);
    }
  }
  return hits;
}

/**
 * Every secret a workflow reads, by (file, job): this list is exhaustive. Naming a GitHub environment does not gate a secret by itself
 * (an unknown environment name is created on first use, unprotected), so a job may read a secret only if it is listed here with exactly
 * its environment and exactly these secrets: the two signing jobs of D#6 R6-5, whose environments the owner restricts to protected main.
 */
const RELEASE_PUBLISHERS = { "runner-release.yml": ["draft", "sign"], "microvm-image-release.yml": ["draft", "sign"], "tuf-timestamp.yml": ["refresh"] };
const SECRET_ALLOWLIST = {
  "runner-release.yml": { sign: { environment: "release", secrets: ["TUF_ONLINE_KEY", "TUF_TARGETS_KEY"] } },
  "microvm-image-release.yml": { sign: { environment: "release", secrets: ["TUF_ONLINE_KEY", "TUF_TARGETS_KEY"] } },
  "tuf-timestamp.yml": { refresh: { environment: "tuf-timestamp", secrets: ["TUF_ONLINE_KEY"] } },
  // The production migration login (a private-plane workflow dispatched by hand). Not a signing job, but the same shape: one job,
  // one protected environment, one secret. The file is not shipped to the public plane, so this entry only has teeth in the private tree.
  "migrate-production.yml": { migrate: { environment: "production-migrate", secrets: ["FX_MIGRATOR_DATABASE_URL"] } },
};
/** The text of every `${{ }}` expression under a node, and of every `if:` value (which needs no braces). Plain words in names and comments do not count. */
function expressionTexts(node, key = "", out = []) {
  if (typeof node === "string") {
    for (const m of node.matchAll(/\$\{\{([\s\S]*?)\}\}/g)) out.push(m[1]);
    if (key === "if") out.push(node);
  } else if (Array.isArray(node)) for (const v of node) expressionTexts(v, key, out);
  else if (node !== null && typeof node === "object") for (const [k, v] of Object.entries(node)) expressionTexts(v, k, out);
  return out;
}
/** The secrets a node reads by name, and whether it reads them any other way (`toJSON(secrets)`, `secrets['X']`, `secrets[...]`, `secrets` alone). */
function secretUse(node) {
  const texts = expressionTexts(node);
  const names = texts.flatMap((t) => [...t.matchAll(/\bsecrets\.([A-Za-z_][\w-]*)/g)].map((m) => m[1]));
  const dynamic = texts.some((t) => /\bsecrets\b(?!\.[A-Za-z_])/.test(t));
  return { names, dynamic, used: names.length > 0 || dynamic };
}
function secretViolations(file, doc) {
  const out = [];
  const { jobs, ...rest } = doc;
  if (secretUse(rest).used) out.push("top level");
  for (const [name, job] of Object.entries(jobs ?? {})) {
    const use = secretUse(job);
    if (!use.used) continue;
    const allowed = SECRET_ALLOWLIST[file]?.[name];
    if (allowed === undefined) {
      out.push(`${name} is not an allowed secret reader`);
      continue;
    }
    if (job.environment !== allowed.environment) out.push(`${name} must run in environment ${allowed.environment}`);
    if (use.dynamic) out.push(`${name} reads secrets by a dynamic name`);
    for (const n of new Set(use.names)) if (!allowed.secrets.includes(n)) out.push(`${name} reads ${n}`);
    if (runsOnValues(job).some((value) => /^macos-/.test(String(value)))) out.push(`${name} runs on macOS`);
  }
  return out;
}

test("workflows: no pull_request_target or workflow_run trigger, secrets only in the two allowlisted signing jobs, top-level permissions contents read only", () => {
  for (const { file, text, doc } of workflows) {
    const on = triggersOf(doc);
    const keys = typeof on === "string" ? [on] : Array.isArray(on) ? on : Object.keys(on);
    for (const k of keys) assert.ok(!["pull_request_target", "workflow_run"].includes(k), `${file} has a ${k} trigger`);
    assert.deepEqual(secretViolations(file, doc), [], `${file} reads a secret where it may not`);
    assert.doesNotMatch(noComments(text), /secrets\.GITHUB_TOKEN/, `${file} reads the token as a secret`);
    assert.deepEqual(doc.permissions, { contents: "read" }, `${file}: top-level permissions`);
  }
  const fixture = ({ on = "workflow_dispatch", job = "sign", environment = "release", expr = "secrets.TUF_ONLINE_KEY", runsOn = "ubuntu-latest", top = "" } = {}) =>
    parseYamlText(`on: ${on}\n${top}jobs:\n  ${job}:\n    runs-on: ${runsOn}\n${environment === null ? "" : `    environment: ${environment}\n`}    steps:\n      - run: echo \${{ ${expr} }}\n`);
  const rr = "runner-release.yml";
  assert.deepEqual(secretViolations(rr, fixture()), []);
  // teeth: an unlisted file, with a push trigger and any environment name
  assert.deepEqual(secretViolations("evil.yml", fixture({ on: "push", environment: "anything", expr: "secrets.TUF_TARGETS_KEY" })), ["sign is not an allowed secret reader"]);
  assert.deepEqual(secretViolations(rr, fixture({ job: "build" })), ["build is not an allowed secret reader"]);
  // the right job with the wrong secret, without its environment, in the wrong environment, or on macOS
  assert.deepEqual(secretViolations(rr, fixture({ expr: "secrets.OTHER_KEY" })), ["sign reads OTHER_KEY"]);
  assert.deepEqual(secretViolations(rr, fixture({ environment: null })), ["sign must run in environment release"]);
  assert.deepEqual(secretViolations(rr, fixture({ environment: "tuf-timestamp" })), ["sign must run in environment release"]);
  assert.deepEqual(secretViolations(rr, fixture({ runsOn: "macos-15" })), ["sign runs on macOS"]);
  assert.deepEqual(secretViolations("tuf-timestamp.yml", fixture({ job: "refresh", environment: "tuf-timestamp", expr: "secrets.TUF_TARGETS_KEY" })), ["refresh reads TUF_TARGETS_KEY"]);
  // every other way of reading a secret is seen
  assert.deepEqual(secretViolations(rr, fixture({ expr: "toJSON(secrets)" })), ["sign reads secrets by a dynamic name"]);
  assert.deepEqual(secretViolations(rr, fixture({ expr: "secrets['TUF_TARGETS_KEY']" })), ["sign reads secrets by a dynamic name"]);
  assert.deepEqual(secretViolations("ci.yml", fixture({ job: "check", environment: null, expr: "toJSON(secrets)" })), ["check is not an allowed secret reader"]);
  assert.deepEqual(secretViolations(rr, fixture({ top: "env:\n  K: \${{ secrets.TUF_ONLINE_KEY }}\n" })), ["top level"]);
  // a plain word "secrets" in a name is not a read
  assert.deepEqual(secretViolations("ci.yml", parseYamlText("on: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - name: no secrets here\n        run: echo secrets\n")), []);
});

test("workflows: the production migration secret is readable by exactly one job of exactly one file, in exactly its environment", () => {
  const mp = "migrate-production.yml";
  const fixture = ({ job = "migrate", environment = "production-migrate", expr = "secrets.FX_MIGRATOR_DATABASE_URL", on = "workflow_dispatch" } = {}) =>
    parseYamlText(`on: ${on}\njobs:\n  ${job}:\n    runs-on: ubuntu-latest\n${environment === null ? "" : `    environment: ${environment}\n`}    steps:\n      - run: echo \${{ ${expr} }}\n`);
  assert.deepEqual(secretViolations(mp, fixture()), []);
  // a second workflow reading that secret, or another job of the same file, fails
  assert.deepEqual(secretViolations("other.yml", fixture()), ["migrate is not an allowed secret reader"]);
  assert.deepEqual(secretViolations("ci.yml", fixture({ job: "check" })), ["check is not an allowed secret reader"]);
  assert.deepEqual(secretViolations(mp, fixture({ job: "build" })), ["build is not an allowed secret reader"]);
  // the migration file reading any other secret, in the wrong environment, or by a dynamic name fails
  assert.deepEqual(secretViolations(mp, fixture({ expr: "secrets.TUF_ONLINE_KEY" })), ["migrate reads TUF_ONLINE_KEY"]);
  assert.deepEqual(secretViolations(mp, fixture({ environment: null })), ["migrate must run in environment production-migrate"]);
  assert.deepEqual(secretViolations(mp, fixture({ environment: "release" })), ["migrate must run in environment production-migrate"]);
  assert.deepEqual(secretViolations(mp, fixture({ expr: "toJSON(secrets)" })), ["migrate reads secrets by a dynamic name"]);
  // no other file's job gained a secret by this entry; the entry names exactly one job with exactly one secret
  assert.deepEqual(Object.keys(SECRET_ALLOWLIST[mp]), ["migrate"]);
  assert.deepEqual(SECRET_ALLOWLIST[mp].migrate.secrets, ["FX_MIGRATOR_DATABASE_URL"]);
  assert.equal(Object.entries(SECRET_ALLOWLIST).filter(([, jobs]) => Object.values(jobs).some((j) => j.secrets.includes("FX_MIGRATOR_DATABASE_URL"))).length, 1);
  // when the private file is present it is manual-only and every general rule above also applies to it
  for (const { file, doc } of workflows.filter((w) => w.file === mp)) {
    const on = triggersOf(doc);
    assert.deepEqual(typeof on === "string" ? [on] : Array.isArray(on) ? on : Object.keys(on), ["workflow_dispatch"], `${file} must be manual-only`);
  }
});

/**
 * Violations of the production migration job's gate: a step written in the workflow file must prove the sha is on main before the sha is
 * checked out or any step sees the secret, and nothing may let the job carry on when that step fails or skip it.
 */
function migrationOrderViolations(doc) {
  const out = [];
  const job = doc.jobs?.migrate ?? {};
  const steps = job.steps ?? [];
  const isCheckout = (st) => String(st.uses ?? "").startsWith("actions/checkout@");
  const SHA_EXPR = "${{ inputs.sha }}";
  const shaCheckout = steps.findIndex((st) => isCheckout(st) && /inputs\.sha/.test(String(st.with?.ref ?? "")));
  const ancestry = steps.findIndex((st) => typeof st.run === "string" && /\bgit\b[^\n]*\bfetch origin main/.test(st.run) && /git merge-base --is-ancestor "\$SHA" origin\/main/.test(st.run) && /refs\/heads\/main/.test(st.run));
  if (ancestry < 0) out.push("no ancestry step");
  if (shaCheckout < 0) out.push("no sha checkout");
  if (ancestry >= 0 && shaCheckout >= 0 && ancestry > shaCheckout) out.push("ancestry step is after the sha checkout");
  const first = steps.findIndex(isCheckout);
  if (first < 0 || first > ancestry || first === shaCheckout || String(steps[first].with?.ref) !== "${{ github.sha }}") out.push("the first checkout is not github.sha before the ancestry step");
  steps.forEach((st, i) => {
    if (i < ancestry && /inputs\.sha/.test(String(st.with?.ref ?? ""))) out.push(`step ${i} checks out inputs.sha before the ancestry check`);
    if (i < ancestry && /\bscripts\//.test(String(st.run ?? ""))) out.push(`step ${i} runs a script before the ancestry check`);
    if (isCheckout(st) && st.with?.["persist-credentials"] !== false) out.push(`checkout step ${i} does not set persist-credentials: false`);
    if (st["continue-on-error"] !== undefined) out.push(`step ${i} sets continue-on-error`);
    if (ancestry >= 0 && i >= ancestry && st.if !== undefined) out.push(`step ${i} has an if: at or after the ancestry step`);
  });
  if (job["continue-on-error"] !== undefined) out.push("the job sets continue-on-error");
  if (ancestry >= 0) {
    const st = steps[ancestry];
    if (st.env?.SHA !== SHA_EXPR) out.push("the ancestry step's SHA is not exactly inputs.sha");
    const last = steps[steps.length - 1];
    if (last?.env?.SHA !== SHA_EXPR) out.push("the final step's SHA is not exactly inputs.sha");
    if (!/^\s*set -e/m.test(st.run)) out.push("the ancestry step does not run under set -e");
    // the merge-base command must end its line, or be followed only by a refusal that exits 1
    const line = st.run.split("\n").find((l) => /git merge-base --is-ancestor/.test(l)) ?? "";
    const tail = line.slice(line.indexOf("origin/main") + "origin/main".length);
    if (!(tail.trim() === "" || /^\s*\|\|\s*\{[^}]*\bexit 1;?\s*\}\s*$/.test(tail)) || /\|\|\s*(true|:)/.test(tail)) out.push("the merge-base result is not a refusal");
  }
  if (secretUse({ env: job.env }).used || secretUse({ env: doc.env }).used) out.push("the secret is in job-level or workflow-level env");
  const secretSteps = steps.map((st, i) => (secretUse(st).used ? i : -1)).filter((i) => i >= 0);
  if (secretSteps.length !== 1 || secretSteps[0] !== steps.length - 1) out.push("the secret must appear only in the final step");
  if (ancestry >= 0 && secretSteps.some((i) => i < ancestry)) out.push("the secret appears before the ancestry check");
  return out;
}

test("workflows: the production migration proves the sha is on main from the workflow file before checking it out, and only the last step has the secret", () => {
  const mp = workflows.find((w) => w.file === "migrate-production.yml");
  if (mp) {
    assert.deepEqual(migrationOrderViolations(mp.doc), []);
    const steps = mp.doc.jobs.migrate.steps;
    assert.ok(steps.some((st) => typeof st.run === "string" && /\[\[ "\$SHA" =~/.test(st.run)), "input validation is kept");
    for (const st of steps.filter((x) => String(x.uses ?? "").startsWith("actions/"))) assert.match(st.uses, /@[0-9a-f]{40}\b/, "actions stay pinned to a sha");
  }
  // The same checks bite on broken copies. Each fixture is a good copy with one edit.
  const good = {
    jobHead: "",
    wfEnv: "",
    co1: "          persist-credentials: false\n",
    co2: "          persist-credentials: false\n",
    ancExtra: "",
    ancEnvSha: "${{ inputs.sha }}",
    ancRun: '          set -euo pipefail\n          [ "$REF" = "refs/heads/main" ]\n          git fetch origin main\n          git merge-base --is-ancestor "$SHA" origin/main || { echo refuse >&2; exit 1; }\n',
    laterExtra: "",
    finalSha: "${{ inputs.sha }}",
    secretEnv: "          S: ${{ secrets.FX_MIGRATOR_DATABASE_URL }}\n",
  };
  const make = (o = {}) => {
    const f = { ...good, ...o };
    return parseYamlText(
      `on: workflow_dispatch\n${f.wfEnv}jobs:\n  migrate:\n${f.jobHead}    runs-on: ubuntu-latest\n    steps:\n` +
        `      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n        with:\n          ref: \${{ github.sha }}\n${f.co1}` +
        `      - name: anc\n${f.ancExtra}        env:\n          SHA: ${f.ancEnvSha}\n        run: |\n${f.ancRun}` +
        `      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n        with:\n          ref: \${{ inputs.sha }}\n${f.co2}${f.laterExtra}` +
        `      - name: migrate\n        env:\n${f.secretEnv}          SHA: ${f.finalSha}\n        run: echo\n`,
    );
  };
  assert.deepEqual(migrationOrderViolations(make()), []);
  const bad = (name, over, expected) => assert.ok(migrationOrderViolations(make(over)).some((v) => expected.test(v)), `${name}: ${migrationOrderViolations(make(over)).join("; ")}`);
  bad("continue-on-error on the ancestry step", { ancExtra: "        continue-on-error: true\n" }, /sets continue-on-error/);
  bad("continue-on-error on the job", { jobHead: "    continue-on-error: true\n" }, /job sets continue-on-error/);
  bad("an if on the ancestry step", { ancExtra: "        if: always()\n" }, /if: at or after/);
  bad("an if on a later step", { laterExtra: "      - name: later\n        if: always()\n        run: echo\n" }, /if: at or after/);
  bad("|| true after merge-base", { ancRun: good.ancRun.replace("|| { echo refuse >&2; exit 1; }", "|| true") }, /not a refusal/);
  bad("a refusal that does not exit 1", { ancRun: good.ancRun.replace("exit 1;", "exit 0;") }, /not a refusal/);
  bad("the ancestry SHA is github.sha", { ancEnvSha: "${{ github.sha }}" }, /ancestry step's SHA/);
  bad("the final SHA differs", { finalSha: "${{ github.sha }}" }, /final step's SHA/);
  bad("the secret in job-level env", { jobHead: "    env:\n      S: ${{ secrets.FX_MIGRATOR_DATABASE_URL }}\n" }, /job-level or workflow-level env/);
  bad("the secret in workflow-level env", { wfEnv: "env:\n  S: ${{ secrets.FX_MIGRATOR_DATABASE_URL }}\n" }, /job-level or workflow-level env/);
  bad("the first checkout persists credentials", { co1: "" }, /checkout step 0 does not set persist-credentials/);
  bad("the second checkout persists credentials", { co2: "" }, /checkout step 2 does not set persist-credentials/);
  bad("the ancestry step has no set -e", { ancRun: good.ancRun.replace("          set -euo pipefail\n", "") }, /set -e/);
});

test("workflows: no job asks for more than read except the label job's actions write and the release publishers' contents write, and no secrets are declared for a reusable call", () => {
  for (const { file, doc } of workflows) {
    for (const [name, job] of jobsOf(doc)) {
      for (const [scope, level] of Object.entries(job.permissions ?? {})) {
        if (level === "read") continue;
        // The release workflows publish a release and the update metadata: `contents: write`, in exactly these jobs (D#6 R6-5).
        const publisher = scope === "contents" && level === "write" && (RELEASE_PUBLISHERS[file] ?? []).includes(name);
        assert.ok(publisher || (file === "ci-full-label.yml" && scope === "actions" && level === "write"), `${file}: ${name} asks for ${scope}: ${level}`);
      }
      assert.equal(job.secrets, undefined, `${file}: ${name} passes secrets`);
      assert.equal(job.uses, undefined, `${file}: ${name} calls a reusable workflow`);
    }
  }
});

test("workflows: every checkout sets persist-credentials: false", () => {
  let checkouts = 0;
  for (const { file, doc } of workflows) {
    for (const [name, job] of jobsOf(doc)) {
      for (const step of job.steps ?? []) {
        if (!String(step.uses ?? "").startsWith("actions/checkout@")) continue;
        checkouts += 1;
        assert.equal(step.with?.["persist-credentials"], false, `${file}: ${name} checkout persists credentials`);
      }
    }
  }
  assert.ok(checkouts >= 4);
});

test("workflows: the pull request's title, body and branch name never appear inside a run block", () => {
  for (const { file, doc } of workflows) assert.deepEqual(untrustedInRun(doc), [], file);
  const bad = parseYamlText("on: pull_request\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo \"${{ github.event.pull_request.title }}\"\n      - run: git fetch origin ${{ github.head_ref }}\n      - run: echo ${{ github.event.pull_request.body }}\n      - run: echo ${{ github.event.pull_request.head.ref }}\n");
  assert.equal(untrustedInRun(bad).length, 4);
  const good = parseYamlText("on: pull_request\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - env:\n          TITLE: ${{ github.event.pull_request.title }}\n        run: echo \"$TITLE\"\n");
  assert.deepEqual(untrustedInRun(good), []);
});

test("fork PRs: check, workspace-e2e and pr-gates have no same-repository condition; ci-full-label keeps it", () => {
  const ctx = (over = {}) => ({
    "github.event_name": "pull_request",
    "github.event.repository.private": false,
    "github.event.label.name": "ci:full",
    "github.event.pull_request.head.repo.full_name": "someone/fork",
    "github.repository": "org/repo",
    "vars.CI_DISABLED": "false",
    ...over,
  });
  for (const name of ["check", "workspace-e2e", "pr-gates"]) {
    const job = ciDoc.jobs[name];
    assert.doesNotMatch(job.if, /head\.repo|github\.repository/, `${name} has a same-repository condition`);
    assert.equal(evalExpr(job.if, ctx()), true, `${name} skipped for a fork PR`);
    assert.equal(evalExpr(job.if, ctx({ "github.event.pull_request.head.repo.full_name": "org/repo" })), true, name);
  }
  const labelJob = Object.values(labelDoc.jobs)[0];
  assert.match(labelJob.if, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  assert.equal(evalExpr(labelJob.if, ctx()), false, "the label job must not run for a fork PR");
  assert.equal(evalExpr(labelJob.if, ctx({ "github.event.pull_request.head.repo.full_name": "org/repo" })), true);
});

// ---- CI_DISABLED -------------------------------------------------------------------------------------------
test("CI_DISABLED: with the variable set to true every job of every workflow is skipped, whatever the event", () => {
  const events = [
    { "github.event_name": "pull_request", "github.event.repository.private": false },
    { "github.event_name": "pull_request", "github.event.repository.private": true },
    { "github.event_name": "push", "github.event.repository.private": false },
    { "github.event_name": "push", "github.event.repository.private": true },
  ];
  const base = { "github.event.label.name": "ci:full", "github.event.pull_request.head.repo.full_name": "org/repo", "github.repository": "org/repo", "github.ref": "refs/heads/main" };
  let jobs = 0;
  for (const { file, doc } of workflows) {
    for (const [name, job] of jobsOf(doc)) {
      jobs += 1;
      assert.equal(typeof job.if, "string", `${file}: ${name} has no job-level if`);
      assert.ok(job.if.startsWith("vars.CI_DISABLED != 'true'"), `${file}: ${name} does not start with the kill switch`);
      for (const ev of events) {
        assert.equal(Boolean(evalExpr(job.if, { ...base, ...ev, "vars.CI_DISABLED": "true" })), false, `${file}: ${name} ran with CI_DISABLED=true`);
      }
    }
  }
  assert.ok(jobs >= 4);
});

test("CI_DISABLED: unset, empty or anything but true leaves CI on (public pull request: check, e2e, pr-gates and the label job run)", () => {
  const ctx = (v) => ({
    "github.event_name": "pull_request",
    "github.event.repository.private": false,
    "github.event.label.name": "ci:full",
    "github.event.pull_request.head.repo.full_name": "org/repo",
    "github.repository": "org/repo",
    "github.ref": "refs/heads/main",
    "github.event.changes.body": "the previous body",
    "vars.CI_DISABLED": v,
  });
  // The release jobs (D#6 R6-5) also require the public code-plane repository and main; they are shown to run there.
  const RELEASE_REPO = "fulcrumaxe/fulcrumaxe-cloud";
  for (const v of ["", "false", "TRUE-ish", "1", "yes"]) {
    for (const { file, doc } of workflows) {
      const here = RELEASE_PUBLISHERS[file] === undefined ? ctx(v) : { ...ctx(v), "github.repository": RELEASE_REPO };
      for (const [, job] of jobsOf(doc)) assert.equal(Boolean(evalExpr(job.if, here)), true, JSON.stringify(v));
    }
  }
  for (const file of Object.keys(RELEASE_PUBLISHERS)) {
    const { doc } = workflows.find((w) => w.file === file);
    for (const [name, job] of jobsOf(doc)) {
      const base = { ...ctx(""), "github.repository": RELEASE_REPO };
      assert.equal(Boolean(evalExpr(job.if, { ...base, "github.ref": "refs/heads/some-branch" })), false, `${file}: ${name} ran from a branch`);
      assert.equal(Boolean(evalExpr(job.if, { ...base, "github.repository": "someone/fork" })), false, `${file}: ${name} ran in another repository`);
    }
  }
});

// ---- pr-gates ----------------------------------------------------------------------------------------------
const prGates = ciDoc.jobs["pr-gates"];

test("pr-gates: public pull requests only, no secrets, read-only token, body and base ref never spliced into the shell", () => {
  assert.equal(prGates.if, "vars.CI_DISABLED != 'true' && github.event_name == 'pull_request' && github.event.repository.private == false");
  const ctx = (event, isPrivate) => ({ "github.event_name": event, "github.event.repository.private": isPrivate, "vars.CI_DISABLED": "false" });
  assert.equal(evalExpr(prGates.if, ctx("pull_request", false)), true);
  assert.equal(evalExpr(prGates.if, ctx("pull_request", true)), false, "the overlay paths are the point of the private repo");
  assert.equal(evalExpr(prGates.if, ctx("push", false)), false);
  const text = JSON.stringify(prGates);
  assert.doesNotMatch(text, /secrets\./);
  const runs = prGates.steps.filter((s) => s.run);
  assert.equal(runs.length, 2);
  for (const s of runs) assert.doesNotMatch(s.run, /\$\{\{/, "an expression inside a run block");
  const link = prGates.steps.find((s) => s.name === "PR link policy");
  assert.match(link.run, /gh api "repos\/\$\{GITHUB_REPOSITORY\}\/pulls\/\$\{PR_NUMBER\}" --jq '\.body \/\/ ""' > "\$body_file"/);
  assert.match(link.run, /\.pull_request\.body/, "event payload is the fallback");
  assert.match(link.run, /GITHUB_EVENT_PATH/);
  assert.match(link.run, /PR body source: current body/);
  assert.match(link.run, /PR body source: event payload/);
  assert.match(link.run, /PR_AUTHOR_LOGIN="\$\(jq -r '\.pull_request\.user\.login/);
  assert.match(link.run, /PR_HEAD_REF="\$\(jq -r '\.pull_request\.head\.ref/);
  assert.match(link.run, /PR_BODY_FILE="\$body_file" bash scripts\/ci\/pr-link-policy\.sh/);
  assert.deepEqual(link.env, { GH_TOKEN: "${{ github.token }}", PR_NUMBER: "${{ github.event.pull_request.number }}", PR_BASE_SHA: "${{ github.event.pull_request.base.sha }}" }, "only the token, PR number and base commit sit in env:, never the body (the runner prints that block into the log)");
  assert.deepEqual(prGates.permissions, { contents: "read", "pull-requests": "read" });
  const deny = prGates.steps.find((s) => s.name === "Publish denylist");
  assert.deepEqual(deny.env, { BASE_REF: "${{ github.event.pull_request.base.ref }}" });
  assert.equal(deny.run, 'bash scripts/ci/publish-denylist.sh "origin/${BASE_REF}"');
  const checkout = prGates.steps[0];
  assert.equal(checkout.with["fetch-depth"], 0, "the denylist diffs against the merge base");
});

const fixtureTmp = [];
const mkTmp = () => {
  const d = mkdtempSync(path.join(tmpdir(), "ex536p6_"));
  fixtureTmp.push(d);
  return d;
};
process.on("exit", () => {
  for (const d of fixtureTmp) rmSync(d, { recursive: true, force: true });
});

function runLinkPolicy(body, extra = {}) {
  const dir = mkTmp();
  const file = path.join(dir, "body.txt");
  writeFileSync(file, body);
  return spawnSync("bash", [path.join(repoRoot, "scripts/ci/pr-link-policy.sh")], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: dir, PR_BODY_FILE: file, PR_LINK_POLICY_CODE_REPO: "example-org/public-plane", PR_LINK_POLICY_CODE_OWNER: "example-org", PR_LINK_POLICY_ALLOW_REPOS: "", ...extra },
  });
}

const RUN_UUID = "123e4567-e89b-42d3-a456-426614174000";
const appPr = { PR_AUTHOR_LOGIN: "fulcrumaxe-staging[bot]", PR_AUTHOR_TYPE: "Bot", PR_HEAD_REF: `fx/p-${RUN_UUID}` };
const runBody = `Prepared by a run.\n\nRun: ${RUN_UUID}\n`;

test("pr-gates fixture: a Run line passes only for the paired App on an fx/p-<uuid> branch", () => {
  assert.equal(runLinkPolicy(runBody, appPr).status, 0);
  assert.equal(runLinkPolicy(runBody, { ...appPr, PR_AUTHOR_LOGIN: "app/fulcrumaxe-staging" }).status, 0);
  // App PR with no Run line and no D# fails.
  assert.equal(runLinkPolicy("Prepared by a run.\n", appPr).status, 1);
  // Human PR with a Run line fails, even on an fx/p- branch.
  const human = { PR_AUTHOR_LOGIN: "someone", PR_AUTHOR_TYPE: "User", PR_HEAD_REF: `fx/p-${RUN_UUID}` };
  assert.equal(runLinkPolicy(runBody, human).status, 1);
  assert.equal(runLinkPolicy(runBody, { ...appPr, PR_AUTHOR_LOGIN: "other-app[bot]" }).status, 1);
  assert.equal(runLinkPolicy(runBody, { ...appPr, PR_AUTHOR_TYPE: "User" }).status, 1);
  // No author variables at all (local run): old behaviour.
  assert.equal(runLinkPolicy(runBody).status, 1);
  // Wrong branch shapes fail.
  for (const ref of ["main", `feature/p-${RUN_UUID}`, `fx/p-${RUN_UUID}-x`, "fx/p-not-a-uuid"]) {
    assert.equal(runLinkPolicy(runBody, { ...appPr, PR_HEAD_REF: ref }).status, 1, ref);
  }
  // Malformed uuids in the Run line fail (too short, not version 4, not a uuid).
  for (const bad of ["123e4567-e89b-42d3-a456-42661417400", "123e4567-e89b-12d3-a456-426614174000", "xyz"]) {
    assert.equal(runLinkPolicy(`Run: ${bad}\n`, appPr).status, 1, bad);
  }
  // Every other rule still applies to an App PR.
  assert.equal(runLinkPolicy(`${runBody}\nSee https://github.com/example-org/private-plane/discussions/1\n`, appPr).status, 1);
});

test("pr-gates fixture: a body with Refs D#123 passes the link policy", () => {
  const r = runLinkPolicy("Adds the thing.\n\nRefs D#123\n");
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test("pr-gates fixture: a body linking the private repo's Discussion fails the link policy, and so does one with no D# reference", () => {
  // The private plane is a fictional repo: any repo other than the code repo (example-org/public-plane) is foreign.
  const link = runLinkPolicy("Refs D#123\n\nSee https://github.com/example-org/private-plane/discussions/1\n");
  assert.equal(link.status, 1, link.stdout + link.stderr);
  const pub = runLinkPolicy("Refs D#123\n\nSee https://github.com/example-org/public-plane/pull/1\n");
  assert.equal(pub.status, 0, pub.stdout + pub.stderr);
  const none = runLinkPolicy("Adds the thing.\n");
  assert.equal(none.status, 1, none.stdout + none.stderr);
});

/**
 * Run publish-denylist.sh on a fixture repository where a branch adds `added` on top of main. The script is a
 * copy next to a one-line overlay list, so the result does not depend on whether this tree has the private
 * publish-denylist.local (the public tree does not).
 */
function runDenylist(added) {
  const dir = mkTmp();
  const tool = path.join(dir, "tool");
  mkdirSync(tool);
  copyFileSync(path.join(repoRoot, "scripts/ci/publish-denylist.sh"), path.join(tool, "publish-denylist.sh"));
  writeFileSync(path.join(tool, "publish-denylist.local"), "docs/ops/\tops-material\n");
  const repo = path.join(dir, "repo");
  mkdirSync(repo);
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd: repo, env, encoding: "utf8" });
    assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  };
  git("init", "-q", "-b", "main");
  writeFileSync(path.join(repo, "README.md"), "base\n");
  git("add", "README.md");
  git("commit", "-q", "-m", "base");
  git("switch", "-q", "-c", "pr");
  for (const f of added) {
    mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    writeFileSync(path.join(repo, f), "x\n");
    git("add", f);
  }
  git("commit", "-q", "-m", "change");
  return spawnSync("bash", [path.join(tool, "publish-denylist.sh"), "main"], { cwd: repo, env, encoding: "utf8" });
}

test("pr-gates fixture: a diff adding a product file passes the denylist", () => {
  const r = runDenylist(["apps/web/page.tsx"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test("pr-gates fixture: a diff adding .autonomous-team/x fails the denylist and names the path", () => {
  const r = runDenylist(["apps/web/page.tsx", ".autonomous-team/x"]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /\.autonomous-team\/x/);
});

test("pr-gates fixture: a diff adding docs/ops/x.md fails the denylist and names the path", () => {
  const r = runDenylist(["docs/ops/x.md"]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /docs\/ops\/x\.md/);
});

// ---- a skipped required check is not a pass ---------------------------------------------------------------
// The merge wrapper's CI gate is scripts/lib/ci-status-check.sh. GitHub's branch protection counts a skipped
// required check as passing; the wrapper must not. That script is private-plane tooling (it is not in the
// public tree), so this block runs only where it exists.
const statusLib = path.join(repoRoot, "scripts/lib/ci-status-check.sh");
// What the last gate run printed, so a red assertion says why instead of just "fail".
let lastStatusDetail = "";
// The gate shells out to python3. Whatever PATH a nested `bash -c` ends up with on a given runner, python3 must
// be reachable: the directory is taken from the interpreter this process itself can run, and put first inside
// the script, so the control case does not depend on the runner's own PATH (on the CI runner the nested bash
// saw the service PATH, which has no python3, and the gate failed closed with "unrecognized evaluator response").
const pythonDir = (() => {
  const py = spawnSync("python3", ["-c", "import sys, os; print(os.path.dirname(sys.executable))"], { encoding: "utf8" });
  return py.status === 0 ? py.stdout.trim() : "";
})();
// Where the base branch has no protection the gate also asks whether the pull request edits a workflow. The stub
// answers that for a one-file change that does not, and refuses every other call, so nothing reaches GitHub.
function statusGhStub() {
  const dir = mkTmp();
  writeFileSync(path.join(dir, "gh"), `#!/usr/bin/env bash\ncase "$*" in\n  *"/pulls/1/files"*) echo "1 0 0" ;;\n  *"--json changedFiles"*) echo 1 ;;\n  *) exit 1 ;;\nesac\n`, { mode: 0o755 });
  return dir;
}
function runStatusGate(runs, { disabled = false } = {}) {
  const env = {
    STUB_DIR: statusGhStub(),
    PATH: process.env.PATH,
    HOME: process.env.HOME ?? "/nonexistent",
    LIB: statusLib,
    PY_DIR: pythonDir,
    CI_STATUS_TEST_MODE: "1",
    CI_KILL_SWITCH_OVERRIDE: disabled ? "true" : "HTTP_404",
    CI_STATUS_HEAD_SHA_1: "abc1234",
    CI_STATUS_OVERRIDE_1: JSON.stringify(runs),
  };
  const r = spawnSync("bash", ["-c", '[ -z "$PY_DIR" ] || PATH="$PY_DIR:$PATH"; PATH="$STUB_DIR:$PATH"; source "$LIB"; CI_REQUIRED_CHECKS=("check" "pr-gates"); check_ci_status 1 example/example >"$GATE_OUT" 2>&1; rc=$?; echo "rc=$rc state=$CI_STATUS_STATE"; echo "reason=$CI_STATUS_FAIL_REASON"; echo "bash=$BASH python3=$(command -v python3) PATH=$PATH"; sed "s/^/gate-output: /" "$GATE_OUT"'], { env: { ...env, GATE_OUT: path.join(tmpdir(), `ci-status-gate-${process.pid}.out`) }, encoding: "utf8" });
  lastStatusDetail = r.stdout + r.stderr;
  const m = /rc=(\d+) state=(\S*)/.exec(r.stdout);
  assert.ok(m, `no result line: ${r.stdout} ${r.stderr}`);
  return { rc: Number(m[1]), state: m[2] };
}
const run = (name, conclusion) => ({ name, status: "completed", conclusion, app: { slug: "github-actions" } });
const skipUnlessGate = { skip: existsSync(statusLib) ? false : "scripts/lib/ci-status-check.sh is private-plane tooling and is not in this tree" };

test("merge gate: every required check green is a pass (the control)", skipUnlessGate, () => {
  const got = runStatusGate([run("check", "success"), run("pr-gates", "success")]);
  assert.deepEqual(got, { rc: 0, state: "pass" }, lastStatusDetail);
});

test("merge gate: a required check that concluded skipped is not a pass", skipUnlessGate, () => {
  // `check` is the one name this repository's config requires (ci.required_checks); the gate reads the set from there.
  const one = runStatusGate([run("check", "skipped"), run("pr-gates", "success")]);
  assert.notEqual(one.rc, 0);
  assert.notEqual(one.state, "pass");
  const all = runStatusGate([run("check", "skipped"), run("pr-gates", "skipped")]);
  assert.notEqual(all.rc, 0);
  assert.notEqual(all.state, "pass");
});

test("merge gate: a required check that concluded neutral is not a pass", skipUnlessGate, () => {
  const r = runStatusGate([run("check", "neutral"), run("pr-gates", "success")]);
  assert.notEqual(r.rc, 0);
  assert.notEqual(r.state, "pass");
});

test("merge gate: CI_DISABLED=true is a stand-down (exit 2), not a green result", skipUnlessGate, () => {
  const r = runStatusGate([], { disabled: true });
  assert.equal(r.rc, 2);
  assert.notEqual(r.state, "pass");
});

// ---- macOS -------------------------------------------------------------------------------------------------
// GitHub-hosted macOS is free on a public repository and costs minutes at a 10x rate on a private one, so a
// workflow that runs on macOS is manual only: it can only be started by hand (workflow_dispatch), never by a
// pull request or a push, and it reads no secret.
/** Names of jobs that run on macOS in a workflow that something other than a manual dispatch can start. */
function macosViolations(doc) {
  const on = triggersOf(doc);
  const keys = typeof on === "string" ? [on] : Array.isArray(on) ? on : Object.keys(on);
  const manualOnly = keys.length === 1 && keys[0] === "workflow_dispatch";
  const out = [];
  for (const [name, job] of jobsOf(doc)) {
    const onMacos = runsOnValues(job).some((value) => typeof value === "string" && /^macos-/.test(value));
    // The macOS job itself reads no secret; a signing job on Linux in the same manual workflow may (secretViolations checks it).
    if (onMacos && (!manualOnly || secretUse(job).used)) out.push(name);
  }
  return out;
}

test("macOS: any workflow with a macos-* job is workflow_dispatch only and reads no secret", () => {
  for (const { file, doc } of workflows) assert.deepEqual(macosViolations(doc), [], file);
  const auto = "on:\n  pull_request:\njobs:\n  mac:\n    runs-on: macos-latest\n    steps:\n      - run: echo\n";
  assert.deepEqual(macosViolations(parseYamlText(auto)), ["mac"]);
  const manual = "on:\n  workflow_dispatch:\njobs:\n  mac:\n    runs-on: macos-latest\n    steps:\n      - run: echo\n";
  assert.deepEqual(macosViolations(parseYamlText(manual)), []);
  const both = "on:\n  workflow_dispatch:\n  push:\njobs:\n  mac:\n    runs-on: macos-14\n    steps:\n      - run: echo\n";
  assert.deepEqual(macosViolations(parseYamlText(both)), ["mac"]);
  const secret = "on:\n  workflow_dispatch:\njobs:\n  mac:\n    runs-on: macos-14\n    steps:\n      - run: echo ${{ secrets.X }}\n";
  assert.deepEqual(macosViolations(parseYamlText(secret)), ["mac"]);
});

// ---- the runner guard and the hosted setup, composed ---------------------------------------------------------
// For each (repository privacy, CI_RUNS_ON): which runner the job gets, how that runner reports itself, and so
// whether the Nix installers and the Nix store cache run. Ubicloud reports either environment (seen both ways),
// so it is checked both ways.
test("runner guard and hosted setup compose: installers run on hosted and Ubicloud runners, nowhere on the owner's machine, the Nix cache never on Ubicloud", () => {
  const cases = [
    // [private, CI_RUNS_ON, runner, environments the runner may report, installers, nix cache]
    [false, "", "ubuntu-latest", ["github-hosted"], true, true],
    [false, "self-hosted", "ubuntu-latest", ["github-hosted"], true, true],
    [false, "ubicloud-standard-4", "ubuntu-latest", ["github-hosted"], true, false],
    [true, "", "self-hosted", ["self-hosted"], false, false],
    [true, "self-hosted", "self-hosted", ["self-hosted"], false, false],
    [true, "ubuntu-latest", "ubuntu-latest", ["github-hosted"], true, true],
    [true, "ubicloud-standard-4", "ubicloud-standard-4", ["self-hosted", "github-hosted"], true, false],
  ];
  for (const [isPrivate, ciRunsOn, runner, envs, wantInstallers, wantCache] of cases) {
    const label = `private=${isPrivate} CI_RUNS_ON=${JSON.stringify(ciRunsOn)}`;
    for (const job of [ciDoc.jobs.check, ciDoc.jobs["workspace-e2e"], Object.values(labelDoc.jobs)[0]]) {
      assert.equal(resolveRunsOn(job["runs-on"], { isPrivate, ciRunsOn }), runner, label);
    }
    for (const runnerEnv of envs) {
      for (const steps of [checkSteps, e2eSteps]) {
        for (const s of installers(steps)) {
          const want = isNixCache(s) ? wantCache : wantInstallers;
          assert.equal(evalIf(ifOf(s), { runnerEnv, runsOn: ciRunsOn }), want, `${s.name}: ${label}, runner reports ${runnerEnv}`);
        }
      }
    }
  }
});

// ---- the macOS VM spike workflow (D#587 B-0-mac) --------------------------------------------------------------
// A hand-started measurement on free hosted macOS runners. It may only be started by hand, holds no secret and no
// write permission, never runs on the private plane, and checks every download against a sha256 in its script.
const spike = workflows.find((w) => w.file === "macos-vm-spike.yml");

test("macos spike: workflow_dispatch is the only trigger, and any input is a choice that is never spliced into a run", () => {
  assert.ok(spike, "macos-vm-spike.yml is missing");
  const on = triggersOf(spike.doc);
  assert.deepEqual(Object.keys(on), ["workflow_dispatch"]);
  const inputs = on.workflow_dispatch?.inputs ?? {};
  for (const [name, input] of Object.entries(inputs)) assert.equal(input.type, "choice", `input ${name} must be a choice`);
  for (const [, job] of jobsOf(spike.doc)) {
    for (const step of job.steps ?? []) {
      if (typeof step.run === "string") assert.doesNotMatch(step.run, /\$\{\{\s*(inputs|github\.event\.inputs)\./, "an input is spliced into a run block");
    }
  }
});

test("macos spike: read-only, no secrets, literal macOS runners, a timeout of 45 minutes or less, public repositories only", () => {
  assert.deepEqual(spike.doc.permissions, { contents: "read" });
  assert.doesNotMatch(noComments(spike.text), /secrets\./);
  const jobs = jobsOf(spike.doc);
  assert.ok(jobs.length >= 1);
  for (const [name, job] of jobs) {
    assert.equal(job.permissions, undefined, `${name} asks for its own permissions`);
    assert.match(job["runs-on"], /^macos-[A-Za-z0-9._-]+$/, `${name} runs-on is not a literal macos label`);
    assert.ok(job["timeout-minutes"] <= 45, `${name} timeout`);
    assert.ok(job.if.startsWith("vars.CI_DISABLED != 'true'"), `${name} kill switch`);
    const ctx = (isPrivate) => ({ "vars.CI_DISABLED": "", "github.event.repository.private": isPrivate });
    assert.equal(Boolean(evalExpr(job.if, ctx(false))), true, `${name} must run on the public plane`);
    assert.equal(Boolean(evalExpr(job.if, ctx(true))), false, `${name} must not run on the private plane`);
    for (const step of job.steps ?? []) {
      const uses = String(step.uses ?? "");
      if (uses) assert.match(uses, /^actions\/[a-z-]+@v\d+$|@[0-9a-f]{40}( |$)/, `${name}: ${uses} is neither a GitHub action at a major tag nor a full sha`);
    }
  }
});

test("macos spike: the script is bash-valid, lives on a public path, and checks every download against a sha256", () => {
  const script = path.join(repoRoot, "scripts/spike/macos-vm-spike.sh");
  const syntax = spawnSync("bash", ["-n", script], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);
  const src = readFileSync(script, "utf8");
  assert.ok((src.match(/\bfetch "\$/g) ?? []).length >= 3, "vfkit, kernel and initrd are all fetched");
  assert.ok((src.match(/SHA256="[0-9a-f]{64}"/g) ?? []).length >= 3, "pinned sha256 values");
  assert.doesNotMatch(src, /curl [^\n]*\|\s*(ba)?sh/, "piping a download into a shell");
  // The overlay list is private and absent on the public plane; public CI runs publish-denylist.sh itself.
  const denyFile = path.join(here, "publish-denylist.local");
  if (existsSync(denyFile)) assert.doesNotMatch(readFileSync(denyFile, "utf8"), /^scripts\/spike\//m, "the spike script must stay on a public path");
});

// ---- the WSL2 proof workflow (D#587 B-9c) ---------------------------------------------------------------------
// A hand-started proof on a free hosted Windows runner. Dispatch only, no input, no secret, a read-only token, every action at a full sha,
// public repositories only, and nothing from the event spliced into a run block.
const wslProof = workflows.find((w) => w.file === "wsl2-proof.yml");
/** What is wrong with a would-be WSL2 proof workflow, as a list of short findings (empty when it is as the proof needs it). */
function wslProofViolations({ doc, text }) {
  const out = [];
  const on = triggersOf(doc);
  const keys = typeof on === "string" ? [on] : Array.isArray(on) ? on : Object.keys(on ?? {});
  if (keys.length !== 1 || keys[0] !== "workflow_dispatch") out.push(`triggers are ${keys.join(",")}`);
  if (typeof on === "object" && !Array.isArray(on) && on.workflow_dispatch?.inputs !== undefined) out.push("takes an input");
  if (JSON.stringify(doc.permissions) !== JSON.stringify({ contents: "read" })) out.push("top-level permissions are not contents: read");
  if (/secrets\./.test(noComments(text))) out.push("reads a secret");
  for (const [name, job] of jobsOf(doc)) {
    if (job.permissions !== undefined) out.push(`${name} asks for its own permissions`);
    if (job["runs-on"] !== "windows-2022") out.push(`${name} does not run on windows-2022`);
    if (!String(job.if ?? "").startsWith("vars.CI_DISABLED != 'true'")) out.push(`${name} has no kill switch`);
    else {
      const ctx = (isPrivate) => ({ "vars.CI_DISABLED": "", "github.event.repository.private": isPrivate });
      if (!evalExpr(job.if, ctx(false))) out.push(`${name} does not run on the public plane`);
      if (evalExpr(job.if, ctx(true))) out.push(`${name} runs on the private plane`);
    }
    for (const step of job.steps ?? []) {
      if (step.uses !== undefined && !/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/.test(String(step.uses))) out.push(`${name}: ${step.uses} is not at a full sha`);
      if (typeof step.run === "string" && /\$\{\{/.test(step.run)) out.push(`${name}: a run block holds an expression`);
    }
  }
  return out;
}

test("wsl2 proof: dispatch only, no input, no secret, read-only, windows-2022, public only, every action at a full sha, nothing spliced into a run", () => {
  assert.ok(wslProof, "wsl2-proof.yml is missing");
  assert.deepEqual(wslProofViolations(wslProof), []);
  const setup = jobsOf(wslProof.doc).flatMap(([, job]) => job.steps ?? []).find((s) => String(s.uses ?? "").startsWith("Vampire/setup-wsl@"));
  assert.ok(setup, "the workflow installs WSL with setup-wsl");
  assert.equal(setup.uses, "Vampire/setup-wsl@4c48163d9f981914dd8caa0fc335fe19cca5bff4");
  assert.equal(setup.with["wsl-version"], 2);
  assert.match(setup.with["wsl-conf"], /\[interop\]\s+enabled=false\s+appendWindowsPath=false/);
  for (const w of workflows) if (w.file !== "wsl2-proof.yml") assert.doesNotMatch(noComments(w.text), /setup-wsl|wsl2-proof/, `${w.file} refers to the proof`);
});

test("wsl2 proof: the clone trusts only the exact checkout, on the upload-pack command line, and writes no git config", () => {
  const steps = jobsOf(wslProof.doc).flatMap(([, job]) => job.steps ?? []);
  const copy = steps.find((s) => String(s.name ?? "").startsWith("Copy the checkout"));
  assert.ok(copy, "the copy step exists");
  const run = noComments(copy.run);
  assert.match(run, /git clone -u "git -c safe\.directory=\$src\/\.git -c safe\.directory=\$src upload-pack" /);
  assert.match(run, /"file:\/\/\$src"/);
  assert.doesNotMatch(run, /GIT_CONFIG/, "the trust is not carried by GIT_CONFIG_COUNT or any GIT_CONFIG variable (git scrubs them for upload-pack)");
  assert.doesNotMatch(run, /safe\.directory=\\?['"]?\*/, "no wildcard trust");
  assert.doesNotMatch(run, /git config|--global|--system/, "no git config command");
  assert.equal((run.match(/safe\.directory=/g) ?? []).length, 2, "exactly the two spellings of this checkout");
  const back = steps.find((s) => String(s.name ?? "").startsWith("Bring the results back"));
  assert.ok(back, "the copy-back step exists");
  assert.equal(back.if, "always()");
  assert.match(noComments(back.run), /exit 0\s*$/, "a failed copy-back is logged and does not fail the step");
});

test("wsl2 proof: the check has teeth (a push trigger, an input, a secret, a tag pin, a wrong runner or an expression in a run each turn it red)", () => {
  const base = "name: x\non:\n  workflow_dispatch:\npermissions:\n  contents: read\njobs:\n  j:\n    if: vars.CI_DISABLED != 'true' && github.event.repository.private == false\n    runs-on: windows-2022\n    steps:\n      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n      - run: echo hi\n";
  const check = (text) => wslProofViolations({ doc: parseYamlText(text), text });
  assert.deepEqual(check(base), []);
  assert.deepEqual(check(base.replace("  workflow_dispatch:\n", "  workflow_dispatch:\n  push:\n")), ["triggers are workflow_dispatch,push"]);
  assert.deepEqual(check(base.replace("  workflow_dispatch:\n", "  workflow_dispatch:\n    inputs:\n      a:\n        type: string\n")), ["takes an input"]);
  assert.deepEqual(check(base.replace("echo hi", "echo ${{ secrets.X }}")), ["reads a secret", "j: a run block holds an expression"]);
  assert.deepEqual(check(base.replace("@3d3c42e5aac5ba805825da76410c181273ba90b1", "@v4")), ["j: actions/checkout@v4 is not at a full sha"]);
  assert.deepEqual(check(base.replace("windows-2022", "windows-latest")), ["j does not run on windows-2022"]);
  assert.deepEqual(check(base.replace(" && github.event.repository.private == false", "")), ["j runs on the private plane"]);
  assert.deepEqual(check(base.replace("contents: read", "contents: write")), ["top-level permissions are not contents: read"]);
  assert.deepEqual(check(base.replace("echo hi", "echo ${{ github.event.inputs.a }}")), ["j: a run block holds an expression"]);
});

test("wsl2 proof: the script exists on a public path and is bash-valid", () => {
  const script = path.join(repoRoot, "packages/fx-runner/scripts/wsl2-proof.sh");
  const syntax = spawnSync("bash", ["-n", script], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);
  assert.match(readFileSync(script, "utf8"), /wslGate\.real\.test\.ts/);
  const denyFile = path.join(here, "publish-denylist.local");
  if (existsSync(denyFile)) assert.doesNotMatch(readFileSync(denyFile, "utf8"), /^packages\/fx-runner\/scripts\//m, "the proof script must stay on a public path");
});

test("workflows: no job-level env value reads the runner context (it is not available there; step-level env and run lines may)", () => {
  for (const w of workflows) {
    for (const [name, job] of jobsOf(w.doc)) {
      for (const [key, value] of Object.entries(job.env ?? {})) {
        assert.doesNotMatch(String(value), /\$\{\{[^}]*\brunner\./, `${w.file}: job ${name} env ${key} reads the runner context`);
      }
    }
  }
});

// actionlint checks contexts, expressions and schema the way the hosted service does. Its shell and Python linters
// are off: they judge run-block style, where ci.yml already has findings; this test is about the files being valid.
const actionlint = spawnSync("actionlint", ["-version"], { encoding: "utf8" });
test("workflows: actionlint accepts every workflow file", {
  skip: actionlint.status === 0 ? false : "actionlint is not on PATH in this shell; the contexts check above still runs (the ci dev shell provides actionlint)",
}, () => {
  const r = spawnSync("actionlint", ["-no-color", "-shellcheck", "", "-pyflakes", "", ...workflows.map((w) => path.join(WORKFLOW_DIR, w.file))], { encoding: "utf8" });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
});

// ---- the spike's report: each step-1 verdict, from fake results.jsonl rows -------------------------------------
const reportScript = path.join(repoRoot, "scripts/spike/macos-spike-report.py");
const spikeRow = (id, value, command = "cmd", note = "") => ({ id, value, unit: "text", command, load: "1.0", note });
function reportFor(rows) {
  const dir = mkdtempSync(path.join(tmpdir(), "spike-report-"));
  try {
    writeFileSync(path.join(dir, "results.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const r = spawnSync("python3", ["-I", reportScript, dir], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("macos spike report: a guest that wrote console output is YES", () => {
  const out = reportFor([spikeRow("host.arch", "arm64"), spikeRow("result.vm_booted", "yes")]);
  assert.match(out, /\*\*YES, a guest wrote console output\.\*\*/);
  assert.doesNotMatch(out, /NOT TESTED/);
});

test("macos spike report: a boot that was tried and failed is NO, with its exact error", () => {
  const out = reportFor([spikeRow("result.vm_booted", "no"), spikeRow("vm.boot.error", "Virtualization is not available", "vfkit ...")]);
  assert.match(out, /\*\*NO, no guest console output\.\*\*/);
  assert.match(out, /Virtualization is not available/);
  assert.doesNotMatch(out, /NOT TESTED/);
});

test("macos spike report: a failed download or sha256 mismatch is NOT TESTED, never NO", () => {
  for (const [id, value] of [["download.vfkit", "failed"], ["download.vmlinuz-virt", "sha256 mismatch: got abc"]]) {
    // The script records vm_booted=not_tested; the report must say so from the download row alone as well.
    for (const booted of ["not_tested", "no"]) {
      const out = reportFor([spikeRow("result.vm_booted", booted), spikeRow(id, value, "curl -fsSL https://example.invalid/x", "expected def")]);
      assert.match(out, /\*\*NOT TESTED \(download\/checksum failed\)\.\*\*/, `${id} / ${booted}`);
      assert.doesNotMatch(out, /\*\*NO, no guest console output/);
      assert.ok(out.includes(`- ${id}: ${value}`), `${id} is listed with its value`);
    }
  }
});

test("macos spike report: not_tested without any download row is still NOT TESTED, and a directory without results says so", () => {
  assert.match(reportFor([spikeRow("result.vm_booted", "not_tested")]), /NOT TESTED \(download\/checksum failed\)/);
  const dir = mkdtempSync(path.join(tmpdir(), "spike-report-"));
  try {
    const r = spawnSync("python3", ["-I", reportScript, dir], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /No results\.jsonl in this directory/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("macos spike report: the Seatbelt section names the profile's extra write allowances", () => {
  const out = reportFor([spikeRow("result.vm_booted", "no")]);
  assert.match(out, /\/private\/tmp and \/private\/var\/folders/);
});

test("macos spike script: a failed or unverified download sets a flag, records not_tested and ends the script non-zero", () => {
  const src = readFileSync(path.join(repoRoot, "scripts/spike/macos-vm-spike.sh"), "utf8");
  const fetchFn = /\nfetch\(\) \{[\s\S]*?\n\}\n/.exec(src)?.[0] ?? "";
  assert.equal((fetchFn.match(/DOWNLOAD_FAILED=1/g) ?? []).length, 2, "both the curl failure and the mismatch set the flag");
  assert.match(src, /if \[ "\$DOWNLOAD_FAILED" = 1 \]; then VM_BOOTED=not_tested; fi\nrec result\.vm_booted/);
  assert.match(src, /\nrm -rf "\$WORK"\n[\s\S]*if \[ "\$DOWNLOAD_FAILED" = 1 \]; then[\s\S]*exit 1\nfi\nexit 0\n$/);
});

// ---- the microVM image workflow (D#587 B-1) ---------------------------------------------------------------------
// Builds the guest root disks and boots one under Firecracker on a free hosted x64 runner. Started by hand only, read-only, no secret,
// public plane only; every download is checked against infra/microvm-image/lock.json.
const microvm = workflows.find((w) => w.file === "microvm-image.yml");

test("microvm image: workflow_dispatch is the only trigger and takes no input", () => {
  assert.ok(microvm, "microvm-image.yml is missing");
  assert.deepEqual(Object.keys(triggersOf(microvm.doc)), ["workflow_dispatch"]);
  assert.equal(triggersOf(microvm.doc).workflow_dispatch?.inputs, undefined);
});

test("microvm image: read-only, no secrets, a literal hosted runner, a bounded timeout, public repositories only, GitHub's own pinned actions", () => {
  assert.deepEqual(microvm.doc.permissions, { contents: "read" });
  assert.doesNotMatch(noComments(microvm.text), /secrets\./);
  const jobs = jobsOf(microvm.doc);
  assert.ok(jobs.length >= 1);
  for (const [name, job] of jobs) {
    assert.equal(job.permissions, undefined, `${name} asks for its own permissions`);
    assert.match(job["runs-on"], /^ubuntu-24\.04$/, `${name} runs-on`);
    assert.ok(job["timeout-minutes"] <= 75, `${name} timeout`);
    const ctx = (isPrivate) => ({ "vars.CI_DISABLED": "", "github.event.repository.private": isPrivate });
    assert.equal(Boolean(evalExpr(job.if, ctx(false))), true, `${name} must run on the public plane`);
    assert.equal(Boolean(evalExpr(job.if, ctx(true))), false, `${name} must not run on the private plane`);
    for (const step of job.steps ?? []) {
      const uses = String(step.uses ?? "");
      if (uses) assert.match(uses, /^actions\/[a-z-]+@[0-9a-f]{40}( |$)|^\.\/\.github\/actions\/microvm-image$/, `${name}: ${uses} is neither a GitHub action at a full sha nor this repository's own action`);
      if (typeof step.run === "string") assert.doesNotMatch(step.run, /\$\{\{\s*(inputs|github\.event)\./, `${name}: event data in a run block`);
    }
  }
});

const composite = readFileSync(path.join(repoRoot, ".github/actions/microvm-image/action.yml"), "utf8");
const microvmRelease = workflows.find((w) => w.file === "microvm-image-release.yml");

test("microvm image: the shared build action is a composite with no secret, no event data and no download of its own", () => {
  const doc = parseYamlText(composite);
  assert.equal(doc.runs.using, "composite");
  assert.doesNotMatch(noComments(composite), /secrets\.|\$\{\{\s*(inputs|github\.event)\.|\b(curl|wget)\b/);
  for (const step of doc.runs.steps) {
    assert.equal(step.shell, "bash", `${step.name}: every composite run step names its shell`);
    assert.equal(step.uses, undefined, `${step.name}: no further action`);
  }
  // both workflows use it, and the order the build needs holds: the image is built before the disks are
  const names = doc.runs.steps.map((s) => s.name);
  assert.ok(names.indexOf("Build the template image for both architectures") < names.indexOf("Build both root disks, twice, and compare"));
  for (const w of [microvm, microvmRelease]) assert.match(w.text, /uses: \.\/\.github\/actions\/microvm-image\n/);
});

test("microvm release: dispatch only, with one boolean input that never reaches a run block, from main on the public repository", () => {
  assert.ok(microvmRelease, "microvm-image-release.yml is missing");
  assert.deepEqual(Object.keys(triggersOf(microvmRelease.doc)), ["workflow_dispatch"]);
  assert.deepEqual(Object.keys(triggersOf(microvmRelease.doc).workflow_dispatch.inputs), ["first_release"]);
  assert.equal(triggersOf(microvmRelease.doc).workflow_dispatch.inputs.first_release.type, "boolean");
  for (const [name, job] of jobsOf(microvmRelease.doc)) {
    for (const step of job.steps ?? []) if (typeof step.run === "string") assert.doesNotMatch(step.run, /\$\{\{/, `${name}: an expression inside a run block`);
    assert.equal(job.if, "vars.CI_DISABLED != 'true' && github.repository == 'fulcrumaxe/fulcrumaxe-cloud' && github.ref == 'refs/heads/main'", name);
  }
});

test("microvm release: only draft and sign write, only sign reads the two signing secrets, in the release environment, after the draft", () => {
  const jobs = Object.fromEntries(jobsOf(microvmRelease.doc));
  assert.deepEqual(Object.keys(jobs), ["build", "draft", "sign"]);
  assert.equal(jobs.build.permissions, undefined);
  assert.deepEqual(jobs.draft.permissions, { contents: "write" });
  assert.deepEqual(jobs.sign.permissions, { contents: "write" });
  assert.equal(jobs.draft.needs, "build");
  assert.equal(jobs.sign.needs, "draft");
  assert.equal(jobs.sign.environment, "release");
  assert.equal(jobs.draft.environment, undefined);
  assert.deepEqual([...new Set(secretUse(jobs.sign).names)].sort(), ["TUF_ONLINE_KEY", "TUF_TARGETS_KEY"]);
  assert.equal(secretUse(jobs.build).used || secretUse(jobs.draft).used, false);
  // the release is a draft until the signing job has checked it; it never becomes the repository's "latest" release
  assert.match(jobs.draft.steps.at(-1).run, /gh release create "\$tag" files\/"\$tag"\/\* [^\n]*--draft --latest=false/);
  assert.match(jobs.sign.steps.at(-1).run, /gh release edit "\$tag" --draft=false --latest=false\n\s*sh "\$SCRIPTS\/release-metadata\.sh" publish meta/);
});

test("every job that reads, signs and publishes the shared tuf-metadata release is in one concurrency group that does not cancel a running job (GitHub keeps one waiting job per group)", () => {
  const writers = { "runner-release.yml": "sign", "microvm-image-release.yml": "sign", "tuf-timestamp.yml": "refresh" };
  for (const [file, name] of Object.entries(writers)) {
    const job = Object.fromEntries(jobsOf(workflows.find((w) => w.file === file).doc))[name];
    assert.deepEqual(job.concurrency, { group: "tuf-metadata", "cancel-in-progress": false }, `${file}: ${name}`);
  }
  // and no other workflow job publishes that release: anything that runs release-metadata.sh publish must be listed above
  for (const { file, text } of workflows) if (/release-metadata\.sh" publish/.test(text)) assert.ok(file in writers, `${file} publishes the metadata outside the group`);
});

test("microvm release: the header and the README say how a signed image is withdrawn, and the release records what built it", () => {
  const header = microvmRelease.text.slice(0, microvmRelease.text.indexOf("\non:"));
  // once `sign` has run, deleting the draft is not an undo; the vm --drop is
  assert.match(header, /AFTER `sign` has run, deleting the release\s+# is NOT an undo/);
  assert.match(header, /release --drop <vm tag>/);
  assert.doesNotMatch(header, /queued, never cancelled/);
  assert.match(header, /at most ONE waiting\s+# job per group/);
  const readme = readFileSync(path.join(repoRoot, "infra/microvm-image/README.md"), "utf8");
  assert.match(readme, /deleting the release is \*\*not\*\* an\s+undo/);
  assert.match(readme, /tuf-release\.mjs release [^\n]*--drop <vm tag>/);
  // the template image digest and the commit go into the release notes, from a file the build job wrote
  const jobs = Object.fromEntries(jobsOf(microvmRelease.doc));
  const list = jobs.build.steps.find((st) => st.name?.startsWith("List the kernel")).run;
  assert.match(list, /template image digest: \$\{IMAGE_REF#\*@\}/);
  assert.match(list, /commit: \$GITHUB_SHA/);
  assert.match(jobs.draft.steps.at(-1).run, /--notes-file files\/build-info\.txt/);
});

test("microvm release: the sign job checks the secrets first, signs the vm manifest, checks every new file and the draft, and publishes the metadata last", () => {
  const steps = Object.fromEntries(jobsOf(microvmRelease.doc)).sign.steps.map((s) => s.name ?? s.uses);
  const at = (name) => {
    const i = steps.findIndex((n) => n.startsWith(name));
    assert.ok(i >= 0, `no step "${name}"`);
    return i;
  };
  assert.ok(at("Require the signing secrets") < at("Install dependencies"));
  assert.ok(at("Fetch the current metadata") < at("Sign the release"));
  assert.ok(at("Sign the release") < at("Check the signed metadata"));
  assert.ok(at("Check the signed metadata") < at("Require the draft"));
  assert.ok(at("Require the draft") < at("Publish the release"));
  const run = (name) => Object.fromEntries(jobsOf(microvmRelease.doc)).sign.steps[at(name)].run;
  assert.match(run("Sign the release"), /--manifest files\/vm-manifest\.json --targets-key-env TUF_TARGETS_KEY --online-key-env TUF_ONLINE_KEY/);
  assert.match(run("Check the signed metadata"), /--artifacts files/);
  assert.match(run("Check the signed metadata"), /artifacts checked: \$\(jq length files\/vm-manifest\.json\)/);
  assert.match(run("Check the signed metadata"), /! grep "not found \(not checked\):" [^\n]* \| grep -F "\$tag\/"/);
});

test("microvm image: nothing is downloaded or piped into a shell by the workflow itself, and the pin fetcher refuses a wrong sha256", () => {
  assert.doesNotMatch(noComments(microvm.text), /\b(curl|wget)\b/, "downloads go through infra/microvm-image/fetch-pin.sh");
  const script = path.join(repoRoot, "infra/microvm-image/fetch-pin.sh");
  assert.equal(spawnSync("bash", ["-n", script], { encoding: "utf8" }).status, 0);
  const dir = mkdtempSync(path.join(tmpdir(), "fetch-pin-"));
  try {
    mkdirSync(path.join(dir, "d"));
    const payload = path.join(dir, "payload");
    writeFileSync(payload, "pinned bytes");
    const sha = spawnSync("sha256sum", [payload], { encoding: "utf8" }).stdout.split(" ")[0];
    copyFileSync(script, path.join(dir, "d", "fetch-pin.sh"));
    const lock = (digest) => writeFileSync(path.join(dir, "d", "lock.json"), JSON.stringify({ a: { url: `file://${payload}`, sha256: digest } }));
    lock(sha);
    const ok = spawnSync("bash", [path.join(dir, "d", "fetch-pin.sh"), ".a", path.join(dir, "got")], { encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(readFileSync(path.join(dir, "got"), "utf8"), "pinned bytes");
    lock("0".repeat(64));
    const bad = spawnSync("bash", [path.join(dir, "d", "fetch-pin.sh"), ".a", path.join(dir, "got2")], { encoding: "utf8" });
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /sha256 mismatch/);
    assert.equal(existsSync(path.join(dir, "got2")), false, "a file that failed its check is deleted");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- overlay-only pull requests (private repository) -------------------------------------------------
const OVERLAY_LIST_EXPR = "${{ github.event_name == 'pull_request' && github.event.repository.private && 'scripts/ci/publish-denylist.local' || '' }}";

/** GitHub's `a && b || c` for the one shape used here: the list when private is true, '' otherwise. */
const overlayListFor = (isPrivate) => (isPrivate ? "scripts/ci/publish-denylist.local" : "");

test("overlay-only: the check job's scope step gets the overlay list only on a private repository", () => {
  const s = stepNamed(checkSteps, "CI scope");
  assert.ok(s.text.includes(`CI_OVERLAY_LIST: ${OVERLAY_LIST_EXPR}`));
  assert.equal(overlayListFor(false), "", "public: empty, so the classifier cannot answer overlay");
  assert.equal(overlayListFor(true), "scripts/ci/publish-denylist.local");
  // a merge queue group is a product run: the list is for pull requests only
  assert.match(OVERLAY_LIST_EXPR, /github\.event_name == 'pull_request' && github\.event\.repository\.private/);
  // the command line is the scope command; the list travels through the environment
  assert.match(s.text, SCOPE_CMD);
  assert.doesNotMatch(s.text.split("run:")[1], /overlay/i);
});

test("overlay-only: only Run checks and the Node 22 step are narrowed, and an overlay check takes Run checks' place", () => {
  assert.equal(ifOf(stepNamed(checkSteps, "Run checks")), OVERLAY_OFF);
  const o = stepNamed(checkSteps, "Overlay checks");
  assert.equal(ifOf(o), `env.CI_SCOPE_OVERLAY == 'true' || (${PRIVATE_PUSH})`);
  assert.match(o.text, /run: nix develop \.#ci --command bash scripts\/ci\/overlay-checks\.sh\s*$/);
  assert.doesNotMatch(o.text, /continue-on-error/);
  const idx = (n) => checkSteps.findIndex((x) => x.name === n);
  assert.ok(idx("CI scope") < idx("Run checks") && idx("Run checks") < idx("Overlay checks"));
  // job level: nothing skips the job, so the required check `check` concludes success
  const head = noComments(checkJob.slice(0, checkJob.indexOf("\n    steps:")));
  assert.equal(head.split("\n").filter((l) => /^ {4}if:/.test(l)).length, 1);
  assert.doesNotMatch(head, /CI_SCOPE|overlay/i);
});

test("overlay-only: a public run's environment cannot be overlay (no step sets CI_SCOPE_OVERLAY outside the classifier)", () => {
  assert.doesNotMatch(noComments(ci), /CI_SCOPE_OVERLAY[:=]/);
  assert.doesNotMatch(noComments(ci), /GITHUB_ENV.*CI_SCOPE_OVERLAY/);
});

test("overlay-only: the e2e-runner scope step is private-only, pull-request-only, reads labels from the API, and fetches HEAD^1 only there", () => {
  const s = stepNamed(runnerE2eSteps, "Overlay scope");
  assert.equal(ifOf(s), "github.event_name == 'pull_request' && github.event.repository.private");
  assert.match(s.text, CLASSIFIER);
  assert.match(s.text, /CI_OVERLAY_LIST: scripts\/ci\/publish-denylist\.local/);
  assertReadsLabelsFromApi(s.text);
  assert.equal(ifOf(s).includes("private"), true);
  assert.match(runnerE2eSteps[0].text, /fetch-depth: \$\{\{ \(github\.event\.repository\.private \|\| github\.event_name == 'merge_group'\) && 2 \|\| 1 \}\}/);
  const order = runnerE2eSteps.map((x) => x.name);
  assert.ok(order.indexOf("Overlay scope") < order.indexOf("Run the end-to-end runner test"));
});

test("overlay-only: workspace-e2e (all three legs) gets the overlay list on private pull requests only, so an overlay change skips every spec step and the job stays green", () => {
  assert.deepEqual(ciDoc.jobs["workspace-e2e"].strategy.matrix.project, ["desktop", "phone", "tablet"]);
  const s = stepNamed(e2eSteps, "E2E scope (${{ matrix.project }})");
  const expr = "${{ github.event_name == 'pull_request' && github.event.repository.private && 'scripts/ci/publish-denylist.local' || '' }}";
  assert.ok(s.text.includes(`CI_OVERLAY_LIST: ${expr}`));
  assert.match(s.text, /--e2e-step/);
  const listFor = (event, isPrivate) => (event === "pull_request" && isPrivate ? "scripts/ci/publish-denylist.local" : "");
  assert.equal(listFor("pull_request", true), "scripts/ci/publish-denylist.local");
  assert.equal(listFor("pull_request", false), "", "public: the classifier cannot answer overlay");
  assert.equal(listFor("merge_group", true), "");
  // An overlay answer sets CI_SCOPE_E2E=false (affected.mjs), and every later spec step reads only that flag.
  for (const n of ["Pick free e2e ports (${{ matrix.project }})", "Run workspace e2e (${{ matrix.project }})"]) {
    const g = stepNamed(e2eSteps, n);
    assert.equal(runs(g, { ...ctxFor("pull_request", true, "true"), "env.CI_SCOPE_E2E": "false" }), false, n);
    assert.equal(runs(g, { ...ctxFor("pull_request", true), "env.CI_SCOPE_E2E": "true" }), true, n);
  }
  // no job-level skip: the three required names keep reporting success
  assert.doesNotMatch(String(ciDoc.jobs["workspace-e2e"].if), /overlay|CI_SCOPE/i);
});

test("overlay-only: the merge gate needs `check` green, and a job-level skip would be refused, so no job is skipped for this", () => {
  // scripts/lib/ci-status-check.sh counts `skipped` as did-not-run. Every job keeps its if: free of the overlay answer.
  for (const job of Object.values(ciDoc.jobs)) assert.doesNotMatch(String(job.if ?? ""), /overlay|CI_SCOPE/i);
});

// ---- push to main on the private repository: overlay checks only --------------------------------------------
// Every case below evaluates the real `if:` of the step with GitHub's `&&` / `||` / `!` semantics.
const ctxFor = (event, isPrivate, overlay = "") => ({
  "github.event_name": event,
  "github.event.repository.private": isPrivate,
  "env.CI_SCOPE_OVERLAY": overlay,
  "env.CI_PAIRED_COPY": "",
  "env.CI_SCOPE_RUNNER_PROTOCOL": "",
  "env.CI_SAME_TREE": "",
});
const runs = (step, ctx) => Boolean(evalExpr(ifOf(step), ctx));

test("private main push: only the overlay checks run; the full suite, Node 22 step and runner e2e are skipped", () => {
  const ctx = ctxFor("push", true);
  assert.equal(runs(stepNamed(checkSteps, "Run checks"), ctx), false);
  assert.equal(runs(stepNamed(checkSteps, "Runner protocol tests on Node 22"), ctx), false);
  assert.equal(runs(stepNamed(checkSteps, "Overlay checks"), ctx), true);
  assert.equal(runs(stepNamed(runnerE2eSteps, "Run the end-to-end runner test"), ctx), false);
  assert.equal(runs(stepNamed(checkSteps, "CI scope (push to private main)"), ctx), true);
  assert.equal(runs(stepNamed(checkSteps, "CI scope (push to main)"), ctx), false);
  // the always-on steps stay unconditional, so the scan, the migration lint and the CI script tests still run
  for (const n of ["Secret scan of the change", "Migration compatibility lint", "Migration lint and secret scan tests"]) assert.equal(ifOf(stepNamed(checkSteps, n)), null, n);
  // the overlay step limits itself to overlay files on a push
  assert.match(stepNamed(checkSteps, "Overlay checks").text, /OVERLAY_CHECKS_ONLY_OVERLAY: \$\{\{ github\.event_name == 'push' && '1' \|\| '' \}\}/);
});

test("private main push: no job is skipped at job level, so `check` reports success; workspace-e2e stays pull-request only", () => {
  for (const name of ["check", "e2e-runner"]) assert.equal(Boolean(evalExpr(ciDoc.jobs[name].if, { "vars.CI_DISABLED": "false" })), true, name);
  assert.doesNotMatch(String(ciDoc.jobs.check.if), /push|private/);
  assert.match(ciDoc.jobs["workspace-e2e"].if, /github\.event_name == 'pull_request'/);
});

test("private pull request: unchanged (full checks unless the classifier answered overlay)", () => {
  const full = ctxFor("pull_request", true);
  assert.equal(runs(stepNamed(checkSteps, "Run checks"), full), true);
  assert.equal(runs(stepNamed(checkSteps, "Overlay checks"), full), false);
  assert.equal(runs(stepNamed(checkSteps, "Runner protocol tests on Node 22"), full), true);
  assert.equal(runs(stepNamed(runnerE2eSteps, "Run the end-to-end runner test"), full), true);
  const overlay = ctxFor("pull_request", true, "true");
  assert.equal(runs(stepNamed(checkSteps, "Run checks"), overlay), false);
  assert.equal(runs(stepNamed(checkSteps, "Overlay checks"), overlay), true);
  assert.equal(runs(stepNamed(runnerE2eSteps, "Run the end-to-end runner test"), overlay), false);
  assert.equal(runs(stepNamed(checkSteps, "CI scope (push to private main)"), full), false);
});

test("public repository: unchanged on push and pull request (full suite, never the overlay step)", () => {
  for (const event of ["push", "pull_request"]) {
    const ctx = ctxFor(event, false);
    assert.equal(runs(stepNamed(checkSteps, "Run checks"), ctx), true, event);
    assert.equal(runs(stepNamed(checkSteps, "Runner protocol tests on Node 22"), ctx), true, event);
    assert.equal(runs(stepNamed(checkSteps, "Overlay checks"), ctx), false, event);
    assert.equal(runs(stepNamed(runnerE2eSteps, "Run the end-to-end runner test"), ctx), true, event);
    assert.equal(runs(stepNamed(checkSteps, "CI scope (push to private main)"), ctx), false, event);
  }
  assert.equal(runs(stepNamed(checkSteps, "CI scope (push to main)"), ctxFor("push", false)), true);
});

// ---- paired copies of cloud-built items (private repository) -----------------------------------------------
const PR_BRANCH = "github.event.pull_request.head.ref";
const copyCtx = (over = {}) => ({
  "github.event_name": "pull_request",
  "github.event.repository.private": true,
  "github.repository": "fulcrumaxe/cloud",
  "github.event.pull_request.head.repo.full_name": "fulcrumaxe/cloud",
  "github.event.pull_request.user.type": "Bot",
  "github.event.pull_request.user.login": "app-bot[bot]",
  "vars.FX_APP_BOT_LOGIN": "app-bot[bot]",
  [PR_BRANCH]: "fx/141accef-408a-490f-b560-acffb689c897-g1",
  ...over,
});
const COPY_JOBS = [
  ["check", checkSteps],
  ["workspace-e2e", e2eSteps],
  ["e2e-runner", runnerE2eSteps],
];

test("paired copy: the detection step is identical in the three heavy jobs and sets only a constant flag", () => {
  const conds = COPY_JOBS.map(([, steps]) => ifOf(stepNamed(steps, "Paired copy")));
  assert.ok(conds[0] && conds.every((c) => c === conds[0]), "same condition everywhere");
  for (const [, steps] of COPY_JOBS) {
    const text = stepNamed(steps, "Paired copy").text;
    assert.match(text, /echo "CI_PAIRED_COPY=true" >> "\$GITHUB_ENV"/);
    // ci:full is read from the API at run time, and a failed read answers full (nothing is skipped)
    assert.match(text, /x\.name === "ci:full"/);
    assert.match(text, /catch\(\(\) => process\.stdout\.write\("full"\)\)/);
    assert.match(text, /if \[ "\$verdict" != copy \]; then[\s\S]*exit 0[\s\S]*CI_PAIRED_COPY=true/, "the flag is set only after the label check");
    // no expression puts the branch name, author or body into the script: the form check reads the runner's own GITHUB_HEAD_REF
    assert.doesNotMatch(text.replace(/^ {8}if: .*$/m, ""), /github\.event\.pull_request\.(head|user|title|body)/);
  }
});

test("paired copy: runs after the hosted Nix install and the secret scan, and before every step it gates", () => {
  const at = (steps, n) => steps.findIndex((x) => x.name === n || x.name.startsWith(n));
  const idx = (steps) => at(steps, "Paired copy");
  assert.ok(idx(checkSteps) > at(checkSteps, "Install Nix (hosted)"));
  assert.ok(idx(checkSteps) > at(checkSteps, "Secret scan of the change"), "the secret scan stays the first thing that runs after checkout and setup");
  assert.ok(idx(checkSteps) > at(checkSteps, "CI scope"), "written after the scope step so the override wins");
  assert.ok(idx(checkSteps) < at(checkSteps, "Run checks"));
  assert.ok(idx(e2eSteps) > at(e2eSteps, "Install Nix (hosted)") && idx(e2eSteps) > at(e2eSteps, "E2E scope"));
  assert.ok(idx(runnerE2eSteps) > at(runnerE2eSteps, "Install Nix (hosted)") && idx(runnerE2eSteps) < at(runnerE2eSteps, "Run the end-to-end runner test"));
});

test("paired copy: the Node 22 step does not run on a copy, and nothing that needs node_modules runs without the install", () => {
  const paired = stepNamed(checkSteps, "Paired copy");
  assert.match(paired.text, /echo "CI_SCOPE_RUNNER_PROTOCOL=false" >> "\$GITHUB_ENV"/);
  // The step's own scope condition is untouched (the test guard pins it); the override sets what that condition reads.
  const node22 = stepNamed(checkSteps, "Runner protocol tests on Node 22");
  assert.equal(ifOf(node22), `(github.event_name != 'pull_request' || env.CI_SCOPE_RUNNER_PROTOCOL != 'false') && !(${PRIVATE_PUSH}) && env.CI_SAME_TREE != 'true'`);
  // A copy where the classifier said runner-protocol is in scope: the env after the override is what the step sees.
  const afterOverride = { ...ctxFor("pull_request", true), "env.CI_PAIRED_COPY": "true", "env.CI_SCOPE_RUNNER_PROTOCOL": "false" };
  const beforeOverride = { ...afterOverride, "env.CI_SCOPE_RUNNER_PROTOCOL": "true" };
  assert.equal(runs(node22, beforeOverride), true, "without the override this is the failure that was reproduced");
  assert.equal(runs(node22, afterOverride), false);
  // Every step that runs node_modules tools after the checkout either is guarded by the copy flag / the overlay or does its own install.
  const needsInstall = checkSteps.filter((x) => /node_modules|pnpm test|scripts\/check\.sh/.test(x.text) && !/pnpm install/.test(x.text));
  for (const x of needsInstall) {
    const live = runs(x, { ...afterOverride, "env.CI_SCOPE_OVERLAY": "" });
    if (x.name === "Run checks") assert.equal(live, false);
    else assert.equal(live, false, `${x.name} needs node_modules but runs on a copy without an install`);
  }
});

test("paired copy: the `if:` admits only the App's own same-repository fx/ pull request on the private repository", () => {
  const cond = ifOf(stepNamed(checkSteps, "Paired copy"));
  const yes = (over) => Boolean(evalExpr(cond, copyCtx(over)));
  assert.equal(yes({}), true, "the real copy PR shape (cloud#675)");
  assert.equal(yes({ "github.event.repository.private": false }), false, "the public repository is unchanged");
  assert.equal(yes({ "github.event_name": "push" }), false);
  assert.equal(yes({ [PR_BRANCH]: "fx/981-card" }), true, "a planned child's branch (cloud#987)");
  // a person's or a fork's branch with a child's name is still not a copy
  assert.equal(yes({ [PR_BRANCH]: "fx/981-card", "github.event.pull_request.user.login": "a-maintainer", "github.event.pull_request.user.type": "User" }), false);
  assert.equal(yes({ [PR_BRANCH]: "fx/981-card", "github.event.pull_request.head.repo.full_name": "attacker/cloud" }), false);
  assert.equal(yes({ [PR_BRANCH]: "worktree-agent-aa9297f5dcd93c71d" }), false, "an ordinary branch");
  assert.equal(yes({ [PR_BRANCH]: "feature/fx/x-g1" }), false, "fx/ must be the prefix");
  // forged: a human or another bot using the branch name, a fork using the branch name and the App's login
  assert.equal(yes({ "github.event.pull_request.user.login": "some-contributor", "github.event.pull_request.user.type": "User" }), false);
  assert.equal(yes({ "github.event.pull_request.user.login": "some-contributor" }), false);
  assert.equal(yes({ "github.event.pull_request.user.type": "User" }), false);
  assert.equal(yes({ "github.event.pull_request.user.login": "dependabot[bot]" }), false);
  assert.equal(yes({ "github.event.pull_request.head.repo.full_name": "attacker/cloud" }), false, "a fork");
  // the App login comes from a repository variable: unset (or empty) fails closed, and a different login is no copy
  assert.equal(yes({ "vars.FX_APP_BOT_LOGIN": "" }), false, "variable unset: no pull request is a copy");
  assert.equal(yes({ "vars.FX_APP_BOT_LOGIN": "someone-else[bot]" }), false);
  assert.equal(yes({ "github.event.pull_request.user.login": "", "vars.FX_APP_BOT_LOGIN": "" }), false, "empty equals empty is still no copy");
  // the two off switches
  assert.equal(yes({ "vars.CI_PAIRED_COPY_FULL": "true" }), false);
  assert.equal(yes({ "vars.CI_FORCE_FULL": "true" }), false);
});

// The step's real script, run by bash. `nix` is a stand-in that runs the command after `develop .#ci --command`, so the label
// read is the script's own node code against a local server.
async function runPairedCopy(job, headRef, { labels = [], status = 200 } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "paired-copy-"));
  const server = createServer((_req, res) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(labels.map((name) => ({ name })))));
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  try {
    writeFileSync(path.join(dir, "nix"), '#!/bin/sh\nshift 3\nexec "$@"\n', { mode: 0o755 });
    const envFile = path.join(dir, "env");
    writeFileSync(envFile, "");
    const script = ciDoc.jobs[job].steps.find((x) => x.name === "Paired copy").run;
    const env = {
      PATH: [dir, path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
      GITHUB_ENV: envFile,
      GITHUB_STEP_SUMMARY: path.join(dir, "summary"),
      GITHUB_HEAD_REF: headRef,
      GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
      REPO: "o/r",
      PR_NUMBER: "1",
      GH_TOKEN: "t",
    };
    const code = await new Promise((ok) => spawn("bash", ["-e", "-c", script], { env, stdio: "ignore" }).on("close", ok));
    assert.equal(code, 0, `${job} ${headRef}`);
    return readFileSync(envFile, "utf8").includes("CI_PAIRED_COPY=true");
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
const PAIRED_JOBS = ["check-static", "check-tests", "workspace-e2e", "e2e-runner"];

const RUN_ID = "141accef-408a-490f-b560-acffb689c897";

test("paired copy: every job with the step marks the item's branch, a planned child's and a run branch as a copy", async () => {
  const withStep = Object.keys(ciDoc.jobs).filter((j) => ciDoc.jobs[j].steps?.some((x) => x.name === "Paired copy"));
  assert.deepEqual(withStep.sort(), [...PAIRED_JOBS].sort());
  const copies = [
    "fx/issue-981", "fx/issue-1", `fx/${RUN_ID}-g1`, `fx/${RUN_ID}-g2`, `fx/${RUN_ID}-g123456789`,
    "fx/981-card", "fx/7-a", "fx/981-fu-0123456789ab", `fx/981-${"k".repeat(32)}`, "fx/981-fixtures",
  ];
  for (const job of PAIRED_JOBS) for (const ref of copies) assert.equal(await runPairedCopy(job, ref), true, `${job} ${ref}`);
});

test("paired copy: the branch names the app's own code makes are all copies", async () => {
  const read = (p) => readFileSync(path.join(repoRoot, p), "utf8");
  const identity = read("packages/core/src/work-items/buildIdentity.ts");
  // The real arrow functions, from their source (this test runs without an install, so the TypeScript is not imported).
  const real = (name) => {
    const m = new RegExp(`export const ${name} = \\(([^)]*)\\): string => (\`[^\`]*\`);`).exec(identity);
    assert.ok(m, `${name} moved: update this test and the Paired copy step`);
    return new Function(...m[1].split(",").map((a) => a.split(":")[0].trim()), `return ${m[2]};`);
  };
  const runRest = /const RUN_BRANCH_REST = "([^"]+)";/.exec(read("packages/runner-protocol/src/job.ts"))?.[1];
  assert.ok(runRest, "RUN_BRANCH_REST moved");
  const names = [real("branchFor")(981), real("childBranchFor")(981, "card"), real("sandboxRunBranch")(RUN_ID.toUpperCase())];
  for (const generation of [1, 7]) {
    const name = `fx/${RUN_ID}-g${generation}`;
    assert.match(name, new RegExp(`^fx/${runRest}$`));
    names.push(name);
  }
  for (const job of PAIRED_JOBS) for (const ref of names) assert.equal(await runPairedCopy(job, ref), true, `${job} ${ref}`);
});

test("paired copy: any other fx/ branch runs in full, in every job", async () => {
  const others = [
    "fx/p-141accef-408a-490f-b560-acffb689c897", "fx/141accef-g1-extra", "fx/981", "fx/981-", "fx/0981-card", "fx/-card",
    "fx/981_card", "fx/981-Card", "fx/981-card/x", "fx/x/981-card", "fx/981-card.x", `fx/981-${"k".repeat(33)}`, "fx/1234567890123-card",
    "fx/981-fix-abc", "fx/981-check-abc", "fx/981-card$(echo)", "",
    // near misses of the item and run forms
    "fx/issue-", "fx/issue-0981", "fx/issue-981-x", "fx/issue-981/x", "fx/Issue-981", "fx/issue-1234567890123", "fx/x-g1", "fx/issue-981-g1",
    `fx/${RUN_ID}`, `fx/${RUN_ID}-g0`, `fx/${RUN_ID}-g01`, `fx/${RUN_ID}-g1234567890`, `fx/${RUN_ID}-g1x`, `fx/x${RUN_ID}-g1`, `fx/${RUN_ID.toUpperCase()}-g1`,
    // the app's own pull requests that have no public one beside them
    "fx/engine-install-1.2.3", "fx/engine-update-1.2.3", "fx/engine-remove-1.2.3", "fx/twin-sync-0123456789ab", "main",
  ];
  for (const job of PAIRED_JOBS) for (const ref of others) assert.equal(await runPairedCopy(job, ref), false, `${job} ${ref}`);
});

test("paired copy: ci:full, or labels that cannot be read, keep a planned child's pull request on full CI", async () => {
  for (const job of PAIRED_JOBS) {
    assert.equal(await runPairedCopy(job, "fx/981-card", { labels: ["ci:full"] }), false, job);
    assert.equal(await runPairedCopy(job, "fx/981-card", { status: 500 }), false, job);
    assert.equal(await runPairedCopy(job, "fx/981-card", { labels: ["docs"] }), true, job);
  }
});

test("paired copy: heavy steps skip, the secret scan, migration lint and script tests still run, and no job is skipped", () => {
  const flagged = { ...ctxFor("pull_request", true), "env.CI_PAIRED_COPY": "true" };
  assert.equal(runs(stepNamed(checkSteps, "Run checks"), flagged), false);
  assert.equal(runs(stepNamed(runnerE2eSteps, "Run the end-to-end runner test"), flagged), false);
  const over = stepNamed(e2eSteps, "Paired copy");
  assert.match(over.text, /echo "CI_SCOPE_E2E=false" >> "\$GITHUB_ENV"/, "forces the specs off after the scope step answered");
  assert.ok(e2eSteps.findIndex((y) => y.name.startsWith("E2E scope")) < e2eSteps.indexOf(over), "written after the scope step, so it wins");
  for (const x of e2eSteps.filter((y) => /Run workspace e2e|Pick free e2e ports/.test(y.name))) assert.equal(runs(x, { ...flagged, "env.CI_SCOPE_E2E": "" }), false, x.name);
  for (const n of ["Secret scan of the change", "Migration compatibility lint", "Migration lint and secret scan tests"]) assert.equal(ifOf(stepNamed(checkSteps, n)), null, n);
  // jobs keep their real names and have no job-level skip for this (the merge gate refuses a `skipped` required check)
  for (const [name] of COPY_JOBS) assert.doesNotMatch(String(ciDoc.jobs[name].if ?? ""), /PAIRED|Bot|fx\//);
  assert.equal(ciDoc.jobs["workspace-e2e-required"].name, "workspace-e2e (${{ matrix.project }})");
});

test("paired copy: all four jobs decide by the same rule, up to the flags each one sets", () => {
  const steps = PAIRED_JOBS.map((job) => ciDoc.jobs[job].steps.find((x) => x.name === "Paired copy"));
  const rule = (x) => {
    const at = x.run.indexOf('echo "CI_PAIRED_COPY=true"');
    assert.ok(at > 0);
    return JSON.stringify({ if: x.if, env: x.env, run: x.run.slice(0, at) });
  };
  for (const x of steps) assert.equal(rule(x), rule(steps[0]));
});

test("paired copy: a copy with only overlay changes still runs the overlay checks, the one thing that covers a change with nothing public", () => {
  const flagged = { ...ctxFor("pull_request", true), "env.CI_PAIRED_COPY": "true", "env.CI_SCOPE_OVERLAY": "true" };
  assert.equal(runs(stepNamed(checkSteps, "Overlay checks"), flagged), true);
});

test("paired copy: an ordinary private pull request, a fork lookalike and every public run are unchanged", () => {
  const cond = ifOf(stepNamed(checkSteps, "Paired copy"));
  for (const over of [
    { [PR_BRANCH]: "some-feature" },
    { "github.event.pull_request.head.repo.full_name": "attacker/cloud" },
    { "github.event.pull_request.user.login": "a-maintainer","github.event.pull_request.user.type": "User" },
  ]) {
    assert.equal(Boolean(evalExpr(cond, copyCtx(over))), false);
    // the flag is never set, so env.CI_PAIRED_COPY is empty and each heavy step runs as before
    const normal = ctxFor("pull_request", true);
    assert.equal(runs(stepNamed(checkSteps, "Run checks"), normal), true);
    assert.equal(runs(stepNamed(checkSteps, "Runner protocol tests on Node 22"), normal), true);
    assert.equal(runs(stepNamed(runnerE2eSteps, "Run the end-to-end runner test"), normal), true);
    assert.equal(Boolean(evalExpr(ifOf(stepNamed(e2eSteps, "Paired copy")), copyCtx(over))), false);
  }
  assert.equal(Boolean(evalExpr(cond, copyCtx({ "github.event.repository.private": false }))), false, "public repository");
  assert.equal(runs(stepNamed(checkSteps, "Run checks"), ctxFor("pull_request", false)), true);
});

// ---- the live-e2e exception: one file, one label, named secrets -----------------------------------------------
// .github/workflows/live-e2e.yml is a private overlay workflow (it never ships to the public code plane). It runs on the owner's
// isolated `live-e2e` runner, reads a Vercel bypass secret and a Stripe test key, uses the `live-staging` environment and opens
// report issues. The general tests above hold it out (see LIVE_E2E_PATH) and keep every rule for every other file. Here the same
// rules are applied to it with exactly these allowances, keyed by the exact path: the same content under any other name fails.
// The logic runs on inline fixture YAML, so it runs on the public plane too; tests that read the real file skip when it is absent.
const LIVE_E2E_LABEL = "live-e2e";
const LIVE_E2E_ENVIRONMENT = "live-staging";
// Secrets by job: the bypass header everywhere; the session key (acts as every stored role) only where a session is used or
// refreshed; the Stripe restricted test key and the fixture repo token only in the two tiers that pay.
SECRET_ALLOWLIST[LIVE_E2E_PATH] = {
  poller: { environment: LIVE_E2E_ENVIRONMENT, secrets: ["VERCEL_AUTOMATION_BYPASS_SECRET"] },
  keepalive: { environment: LIVE_E2E_ENVIRONMENT, secrets: ["VERCEL_AUTOMATION_BYPASS_SECRET", "LIVE_E2E_SESSION_KEY"] },
  smoke: { environment: LIVE_E2E_ENVIRONMENT, secrets: ["VERCEL_AUTOMATION_BYPASS_SECRET", "LIVE_E2E_SESSION_KEY"] },
  standard: { environment: LIVE_E2E_ENVIRONMENT, secrets: ["VERCEL_AUTOMATION_BYPASS_SECRET", "LIVE_E2E_SESSION_KEY", "LIVE_E2E_STRIPE_RESTRICTED_KEY", "LIVE_E2E_FIXTURE_REPO_TOKEN"] },
  full: { environment: LIVE_E2E_ENVIRONMENT, secrets: ["VERCEL_AUTOMATION_BYPASS_SECRET", "LIVE_E2E_SESSION_KEY", "LIVE_E2E_STRIPE_RESTRICTED_KEY", "LIVE_E2E_FIXTURE_REPO_TOKEN"] },
};
/** Every way a workflow at this repository path breaks the rules; the exception applies only when `relPath` is exactly LIVE_E2E_PATH. */
function liveE2eViolations(relPath, doc, text = "") {
  const exact = relPath === LIVE_E2E_PATH;
  const out = [];
  const on = triggersOf(doc);
  const keys = typeof on === "string" ? [on] : Array.isArray(on) ? on : Object.keys(on ?? {});
  // This workflow never runs for a pull request, a push or a workflow_run (a fork must not reach the isolated runner).
  for (const k of keys) if (["pull_request", "pull_request_target", "workflow_run", "push"].includes(k)) out.push(`${k} trigger`);
  out.push(...secretViolations(relPath, doc));
  if (/secrets\.GITHUB_TOKEN/.test(noComments(text))) out.push("reads the token as a secret");
  const wantPerms = exact ? { contents: "read", issues: "write" } : { contents: "read" };
  if (JSON.stringify(Object.entries(doc.permissions ?? {}).sort()) !== JSON.stringify(Object.entries(wantPerms).sort())) out.push("top-level permissions");
  for (const [name, job] of jobsOf(doc)) {
    for (const value of runsOnValues(job)) {
      // In the exact file runs-on is exactly the live-e2e label (not ubuntu-* either); anywhere else the general rule applies.
      const reason = exact ? (value === LIVE_E2E_LABEL ? null : `runs-on ${JSON.stringify(value)} is not exactly ${LIVE_E2E_LABEL}`) : judgeRunsOn(value);
      if (reason !== null) out.push(`${name}: ${reason}`);
    }
    if (job.environment === LIVE_E2E_ENVIRONMENT && !exact) out.push(`${name}: environment ${LIVE_E2E_ENVIRONMENT} outside its file`);
    for (const [scope, level] of Object.entries(job.permissions ?? {})) if (level !== "read") out.push(`${name}: asks for ${scope}: ${level}`);
    if (job.secrets !== undefined) out.push(`${name}: passes secrets`);
    if (job.uses !== undefined) out.push(`${name}: calls a reusable workflow`);
    if (typeof job.if !== "string" || !job.if.startsWith("vars.CI_DISABLED != 'true'")) out.push(`${name}: does not start with the kill switch`);
    for (const step of job.steps ?? []) {
      if (String(step.uses ?? "").startsWith("actions/checkout@") && step.with?.["persist-credentials"] !== false) out.push(`${name}: checkout persists credentials`);
    }
    if (JSON.stringify(job.env ?? {}).includes("runner.")) out.push(`${name}: job-level env reads the runner context`);
  }
  out.push(...untrustedInRun(doc).map((h) => `untrusted text in run: ${h}`));
  // macOS jobs: workflow_dispatch only and no secret, as for every workflow (this file has schedules, so any macos-* job fails).
  out.push(...macosViolations(doc).map((n) => `${n}: macOS job outside a manual-only workflow, or reading a secret`));
  // The tuf metadata publish happens only in the release workflows' listed jobs.
  if (/release-metadata\.sh" publish/.test(text)) out.push("publishes the release metadata");
  // Every job needs the main branch, and the kill switch must hold under every trigger, whatever the rest of its `if` says.
  for (const [name, job] of jobsOf(doc)) {
    if (typeof job.if !== "string") continue;
    for (const c of liveTriggerContexts()) {
      if (Boolean(evalExpr(job.if, { ...c, "github.ref": "refs/heads/other" }))) out.push(`${name}: runs off the main branch (${c["github.event_name"]})`);
      if (Boolean(evalExpr(job.if, { ...c, "vars.CI_DISABLED": "true" }))) out.push(`${name}: runs with the kill switch on (${c["github.event_name"]})`);
    }
  }
  return out;
}
/** Every trigger the file declares, with every variable favourable to running: used to test that a guard holds whatever else is true. */
function liveTriggerContexts() {
  const base = {
    "github.ref": "refs/heads/main",
    "github.repository": "org/repo",
    "vars.CI_DISABLED": "false",
    "vars.LIVE_E2E_POLLER": "true",
    "vars.LIVE_E2E_WEEKLY": "true",
    "vars.LIVE_E2E_STAGING_DEPLOY_ENV": "staging",
    "needs.poller.outputs.changed": "true",
  };
  const out = [];
  for (const cron of ["17 1 * * *", "47 2 * * 0", "*/30 * * * *", "41 */6 * * *"]) out.push({ ...base, "github.event_name": "schedule", "github.event.schedule": cron });
  for (const tier of ["smoke", "standard", "full"]) out.push({ ...base, "github.event_name": "workflow_dispatch", "inputs.tier": tier });
  out.push({ ...base, "github.event_name": "deployment_status", "github.event.deployment_status.state": "success", "github.event.deployment_status.environment": "staging" });
  out.push({ ...base, "github.event_name": "pull_request" });
  return out;
}
const LIVE_E2E_FIXTURE = `name: Live E2E
on:
  workflow_dispatch:
    inputs:
      tier:
        type: choice
        options: [smoke, standard, full]
        default: smoke
  schedule:
    - cron: "17 1 * * *"
    - cron: "47 2 * * 0"
    - cron: "*/30 * * * *"
    - cron: "41 */6 * * *"
  deployment_status:
permissions:
  contents: read
  issues: write
jobs:
  poller:
    if: vars.CI_DISABLED != 'true' && github.ref == 'refs/heads/main' && github.event_name == 'schedule' && github.event.schedule == '*/30 * * * *' && vars.LIVE_E2E_POLLER == 'true'
    runs-on: live-e2e
    environment: live-staging
    outputs:
      changed: \${{ steps.poll.outputs.changed }}
    steps:
      - id: poll
        env:
          BYPASS: \${{ secrets.VERCEL_AUTOMATION_BYPASS_SECRET }}
        run: echo "changed=false" >> "$GITHUB_OUTPUT"
  smoke:
    needs: [poller]
    if: >-
      vars.CI_DISABLED != 'true' && always() && github.ref == 'refs/heads/main' && (
        (github.event_name == 'deployment_status' && github.event.deployment_status.state == 'success'
          && vars.LIVE_E2E_STAGING_DEPLOY_ENV != '' && github.event.deployment_status.environment == vars.LIVE_E2E_STAGING_DEPLOY_ENV)
        || (github.event_name == 'workflow_dispatch' && inputs.tier == 'smoke')
        || needs.poller.outputs.changed == 'true')
    runs-on: live-e2e
    environment: live-staging
    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false
      - env:
          BYPASS: \${{ secrets.VERCEL_AUTOMATION_BYPASS_SECRET }}
        run: echo smoke
  standard:
    if: >-
      vars.CI_DISABLED != 'true' && github.ref == 'refs/heads/main' && (
        (github.event_name == 'schedule' && github.event.schedule == '17 1 * * *')
        || (github.event_name == 'workflow_dispatch' && inputs.tier == 'standard'))
    runs-on: live-e2e
    environment: live-staging
    steps:
      - env:
          BYPASS: \${{ secrets.VERCEL_AUTOMATION_BYPASS_SECRET }}
          STRIPE: \${{ secrets.LIVE_E2E_STRIPE_RESTRICTED_KEY }}
        run: echo standard
  full:
    if: >-
      vars.CI_DISABLED != 'true' && github.ref == 'refs/heads/main' && (
        (github.event_name == 'schedule' && github.event.schedule == '47 2 * * 0' && vars.LIVE_E2E_WEEKLY == 'true')
        || (github.event_name == 'workflow_dispatch' && inputs.tier == 'full'))
    runs-on: live-e2e
    environment: live-staging
    steps:
      - env:
          BYPASS: \${{ secrets.VERCEL_AUTOMATION_BYPASS_SECRET }}
          STRIPE: \${{ secrets.LIVE_E2E_STRIPE_RESTRICTED_KEY }}
        run: echo full
  keepalive:
    if: vars.CI_DISABLED != 'true' && github.ref == 'refs/heads/main' && github.event_name == 'schedule' && github.event.schedule == '41 */6 * * *'
    runs-on: live-e2e
    environment: live-staging
    steps:
      - env:
          BYPASS: \${{ secrets.VERCEL_AUTOMATION_BYPASS_SECRET }}
          LIVE_E2E_SESSION_KEY: \${{ secrets.LIVE_E2E_SESSION_KEY }}
        run: echo keepalive
`;
const liveFixtureDoc = () => parseYamlText(LIVE_E2E_FIXTURE);
const liveRealPath = path.join(repoRoot, LIVE_E2E_PATH);
const liveRealPresent = existsSync(liveRealPath);
const LIVE_SKIP = liveRealPresent ? false : "the private overlay file .github/workflows/live-e2e.yml is not in this tree (the public plane); the inline-fixture tests still run";

/** The cron and kill-switch behaviour of the four jobs, checked on whichever document is passed. */
function assertLiveSchedules(jobs) {
  const base = { "github.ref": "refs/heads/main", "vars.LIVE_E2E_POLLER": "true", "vars.LIVE_E2E_WEEKLY": "true" };
  const on = (job, cron) =>
    Boolean(evalExpr(jobs[job].if, { ...base, "github.event_name": "schedule", "github.event.schedule": cron, "needs.poller.outputs.changed": "false", "inputs.tier": "" }));
  assert.equal(on("standard", "17 1 * * *"), true);
  assert.equal(on("standard", "47 2 * * 0"), false);
  assert.equal(on("full", "47 2 * * 0"), true);
  assert.equal(on("full", "17 1 * * *"), false);
  assert.equal(on("poller", "*/30 * * * *"), true);
  assert.equal(on("poller", "17 1 * * *"), false);
  for (const job of Object.keys(jobs)) {
    const killed = { ...base, "vars.CI_DISABLED": "true", "github.event_name": "schedule", "github.event.schedule": "17 1 * * *", "needs.poller.outputs.changed": "true", "inputs.tier": "standard" };
    assert.equal(Boolean(evalExpr(jobs[job].if, killed)), false, `${job} ran with the kill switch on`);
  }
}
/** No job of this document starts for a pull request, whatever the other variables say. */
function assertLiveNeverOnPullRequest(jobs) {
  for (const ci of ["", "false", "true"]) {
    for (const priv of [true, false]) {
      const prCtx = {
        "github.event_name": "pull_request",
        "github.event.repository.private": priv,
        "github.ref": "refs/heads/main",
        "github.repository": "org/repo",
        "vars.CI_DISABLED": ci,
        "vars.LIVE_E2E_POLLER": "true",
        "vars.LIVE_E2E_WEEKLY": "true",
        "vars.LIVE_E2E_STAGING_DEPLOY_ENV": "staging",
        "inputs.tier": "smoke",
        "needs.poller.outputs.changed": "false",
      };
      for (const [name, job] of jobsOf({ jobs })) assert.equal(Boolean(evalExpr(job.if, prCtx)), false, `${name} ran on a pull request (CI_DISABLED=${JSON.stringify(ci)}, private=${priv})`);
    }
  }
}

test("expression evaluator: github.event.schedule matches a cron string, fails to match another, and is empty on other events", () => {
  const e = "github.event_name == 'schedule' && github.event.schedule == '17 1 * * *'";
  assert.equal(evalExpr(e, { "github.event_name": "schedule", "github.event.schedule": "17 1 * * *" }), true);
  assert.equal(Boolean(evalExpr(e, { "github.event_name": "schedule", "github.event.schedule": "47 2 * * 0" })), false);
  assert.equal(Boolean(evalExpr(e, { "github.event_name": "workflow_dispatch" })), false);
  assert.equal(evalExpr("github.event.schedule == ''", { "github.event_name": "push" }), true);
});

test("expression evaluator: always(), unset vars.*, needs and inputs read as GitHub reads them; everything else is still rejected", () => {
  assert.equal(evalExpr("always()", {}), true);
  assert.equal(evalExpr("always() && x == 'y'", { x: "y" }), true);
  assert.equal(evalExpr("always() && x == 'y'", { x: "z" }), false);
  assert.equal(evalExpr("vars.NOT_SET != 'true'", {}), true);
  assert.equal(evalExpr("vars.NOT_SET == 'true'", {}), false);
  assert.equal(evalExpr("vars.NOT_SET == 'true'", { "vars.NOT_SET": "true" }), true, "a value in the context wins");
  assert.equal(evalExpr("needs.poller.outputs.changed == 'true'", { "needs.poller.outputs.changed": "true" }), true);
  assert.equal(Boolean(evalExpr("needs.poller.outputs.changed == 'true'", {})), false, "a skipped upstream job has no output");
  assert.equal(evalExpr("inputs.tier == 'smoke'", { "inputs.tier": "smoke" }), true);
  assert.equal(Boolean(evalExpr("inputs.tier == 'smoke'", {})), false, "inputs are empty outside a dispatch");
  assert.equal(Boolean(evalExpr("github.event.deployment_status.state == 'success'", {})), false);
  // still rejected: other functions, other contexts, other names
  assert.throws(() => evalExpr("success()", {}));
  assert.throws(() => evalExpr("always", {}));
  assert.throws(() => evalExpr("secrets.X == 'y'", {}));
  assert.throws(() => evalExpr("github.actor == 'y'", {}));
  assert.throws(() => evalExpr("matrix.os", {}));
});

test("live-e2e exception: the inline fixture passes under the exact path and fails under every other name", () => {
  const doc = liveFixtureDoc();
  assert.deepEqual(liveE2eViolations(LIVE_E2E_PATH, doc, LIVE_E2E_FIXTURE), []);
  for (const other of ["ci.yml", "live-e2e.yml", ".github/workflows/live-e2e.yaml", ".github/workflows/live-e2e-copy.yml", ".github/workflows/evil.yml", "x/.github/workflows/live-e2e.yml", ".github/workflows/Live-E2E.yml", ""]) {
    const got = liveE2eViolations(other, doc, LIVE_E2E_FIXTURE);
    assert.ok(got.some((v) => /runs-on/.test(v)), `${other}: the live-e2e label must be refused`);
    assert.ok(got.some((v) => /not an allowed secret reader/.test(v)), `${other}: the secrets must be refused`);
    assert.ok(got.includes("top-level permissions"), `${other}: issues: write must be refused`);
    assert.ok(got.some((v) => /environment live-staging outside its file/.test(v)), `${other}: the live-staging environment must be refused`);
  }
  // the exception is not an allowance for the label in the general helper
  assert.notEqual(judgeRunsOn(LIVE_E2E_LABEL), null);
});

test("live-e2e exception: nothing beyond the named label, secrets, environment and permission is allowed in the exact file", () => {
  const mutate = (fn) => {
    const d = liveFixtureDoc();
    fn(d);
    return liveE2eViolations(LIVE_E2E_PATH, d, LIVE_E2E_FIXTURE);
  };
  for (const label of ["self-hosted", "live-e2e-2", "[live-e2e]", "Live-E2E", "${{ vars.CI_RUNS_ON || 'live-e2e' }}"]) {
    assert.ok(mutate((d) => { d.jobs.smoke["runs-on"] = label; }).some((v) => /^smoke: runs-on/.test(v)), label);
  }
  assert.ok(mutate((d) => { d.jobs.smoke["runs-on"] = ["live-e2e"]; }).some((v) => /^smoke: runs-on/.test(v)), "a list is refused");
  // a secret outside the named list, the Stripe key outside the tiers that pay, and the wrong environment
  assert.deepEqual(mutate((d) => d.jobs.smoke.steps.push({ run: "echo ${{ secrets.OTHER_SECRET }}" })), ["smoke reads OTHER_SECRET"]);
  assert.deepEqual(mutate((d) => d.jobs.smoke.steps.push({ run: "echo ${{ secrets.LIVE_E2E_STRIPE_RESTRICTED_KEY }}" })), ["smoke reads LIVE_E2E_STRIPE_RESTRICTED_KEY"]);
  assert.deepEqual(mutate((d) => d.jobs.poller.steps.push({ run: "echo ${{ secrets.LIVE_E2E_STRIPE_RESTRICTED_KEY }}" })), ["poller reads LIVE_E2E_STRIPE_RESTRICTED_KEY"]);
  // the session key and the fixture repo token are not widened: the keepalive and smoke never read the fixture repo token
  assert.deepEqual(mutate((d) => d.jobs.keepalive.steps.push({ run: "echo ${{ secrets.LIVE_E2E_FIXTURE_REPO_TOKEN }}" })), ["keepalive reads LIVE_E2E_FIXTURE_REPO_TOKEN"]);
  assert.deepEqual(mutate((d) => d.jobs.keepalive.steps.push({ run: "echo ${{ secrets.LIVE_E2E_STRIPE_RESTRICTED_KEY }}" })), ["keepalive reads LIVE_E2E_STRIPE_RESTRICTED_KEY"]);
  assert.deepEqual(mutate((d) => d.jobs.smoke.steps.push({ run: "echo ${{ secrets.LIVE_E2E_FIXTURE_REPO_TOKEN }}" })), ["smoke reads LIVE_E2E_FIXTURE_REPO_TOKEN"]);
  assert.deepEqual(mutate((d) => d.jobs.poller.steps.push({ run: "echo ${{ secrets.LIVE_E2E_SESSION_KEY }}" })), ["poller reads LIVE_E2E_SESSION_KEY"]);
  assert.deepEqual(mutate((d) => { d.jobs.standard.environment = "release"; }), ["standard must run in environment live-staging"]);
  assert.deepEqual(mutate((d) => d.jobs.smoke.steps.push({ run: "echo ${{ toJSON(secrets) }}" })), ["smoke reads secrets by a dynamic name"]);
  assert.deepEqual(mutate((d) => { d.jobs.extra = { "runs-on": "live-e2e", if: "vars.CI_DISABLED != 'true' && github.ref == 'refs/heads/main'", steps: [{ run: "echo ${{ secrets.VERCEL_AUTOMATION_BYPASS_SECRET }}" }] }; }), ["extra is not an allowed secret reader"]);
  // permissions: nothing wider than contents: read and issues: write
  assert.ok(mutate((d) => { d.permissions.issues = "read"; }).includes("top-level permissions"));
  assert.ok(mutate((d) => { d.permissions.actions = "write"; }).includes("top-level permissions"));
  assert.ok(mutate((d) => { d.permissions.contents = "write"; }).includes("top-level permissions"));
  assert.ok(mutate((d) => { d.jobs.smoke.permissions = { issues: "write" }; }).includes("smoke: asks for issues: write"));
  // the other rules of the general tests still apply
  assert.ok(mutate((d) => { d.jobs.smoke.steps[0].with["persist-credentials"] = true; }).includes("smoke: checkout persists credentials"));
  assert.ok(mutate((d) => { d.jobs.smoke.if = "github.ref == 'refs/heads/main'"; }).includes("smoke: does not start with the kill switch"));
  assert.ok(mutate((d) => d.jobs.smoke.steps.push({ run: "echo ${{ github.head_ref }}" })).some((v) => /untrusted text in run/.test(v)));
  for (const trigger of ["pull_request", "pull_request_target", "workflow_run", "push"]) {
    assert.ok(mutate((d) => { triggersOf(d)[trigger] = null; }).includes(`${trigger} trigger`), trigger);
  }
});

test("live-e2e jobs: the inline fixture's crons start only their own job, and the kill switch stops every job", () => {
  assertLiveSchedules(liveFixtureDoc().jobs);
});

test("live-e2e jobs: none runs on a pull_request (inline fixture), and the check has teeth", () => {
  assertLiveNeverOnPullRequest(liveFixtureDoc().jobs);
  // a job that lost its event test would run on a pull request, and the check sees it
  const loose = liveFixtureDoc().jobs;
  loose.standard.if = "vars.CI_DISABLED != 'true' && github.ref == 'refs/heads/main'";
  assert.throws(() => assertLiveNeverOnPullRequest(loose), /standard ran on a pull request/);
});

test("live-e2e exception: the real .github/workflows/live-e2e.yml follows the rules", { skip: LIVE_SKIP }, () => {
  const text = readFileSync(liveRealPath, "utf8");
  const doc = parseYamlText(text);
  assert.deepEqual(liveE2eViolations(LIVE_E2E_PATH, doc, text), []);
  assert.ok(jobsOf(doc).length >= 1);
  // a copy of the real file under another name fails
  assert.notEqual(liveE2eViolations(".github/workflows/live-e2e-copy.yml", doc, text).length, 0);
  assertLiveSchedules(doc.jobs);
  assertLiveNeverOnPullRequest(doc.jobs);
});

test("live-e2e exception: the real file stays on the overlay list", { skip: existsSync(path.join(here, "publish-denylist.local")) && liveRealPresent ? false : "scripts/ci/publish-denylist.local or the live-e2e workflow is not in this tree (the public plane)" }, () => {
  const denylist = readFileSync(path.join(here, "publish-denylist.local"), "utf8");
  assert.match(denylist, /^\.github\/workflows\/live-e2e\.yml\t/m, "live-e2e.yml must stay on the overlay list");
});

test("live-e2e exception: only the exact path is held out of the general tests", () => {
  assert.equal(LIVE_E2E_PATH, ".github/workflows/live-e2e.yml");
  for (const f of workflows.map((w) => w.file)) assert.notEqual(path.posix.join(".github/workflows", f), LIVE_E2E_PATH);
  // a file with a similar name is not held out, so the general tests would see it
  for (const f of ["live-e2e.yaml", "live-e2e-copy.yml", "Live-E2E.yml"]) assert.notEqual(path.posix.join(".github/workflows", f), LIVE_E2E_PATH);
});

// ---- review round: macOS, main-branch, kill switch under every trigger, exact label, metadata publish, actionlint ----
test("live-e2e exception: a macOS job, a missing main-branch test, a leaky kill switch, a hosted label or a metadata publish each turn the exact file red", () => {
  const mutate = (fn, text = LIVE_E2E_FIXTURE) => {
    const d = liveFixtureDoc();
    fn(d);
    return liveE2eViolations(LIVE_E2E_PATH, d, text);
  };
  // macOS: an appended macos-14 job is refused (the label rule and the macOS rule both see it)
  const mac = mutate((d) => { d.jobs.mac = { "runs-on": "macos-14", if: "vars.CI_DISABLED != 'true' && github.ref == 'refs/heads/main'", steps: [{ run: "echo" }] }; });
  assert.ok(mac.includes("mac: macOS job outside a manual-only workflow, or reading a secret"), mac.join("; "));
  // every job's `if` must require the main branch
  for (const job of ["poller", "smoke", "standard", "full"]) {
    const got = mutate((d) => { d.jobs[job].if = d.jobs[job].if.replace("github.ref == 'refs/heads/main' && ", ""); });
    assert.ok(got.some((v) => v.startsWith(`${job}: runs off the main branch`)), `${job}: ${got.join("; ")}`);
  }
  // the kill switch holds under every trigger: an extra `|| workflow_dispatch` escape is seen, as is one for a deploy event
  for (const event of ["workflow_dispatch", "deployment_status", "schedule"]) {
    const got = mutate((d) => { d.jobs.poller.if += ` || github.event_name == '${event}'`; });
    assert.ok(got.some((v) => v.startsWith("poller: runs with the kill switch on")), `${event}: ${got.join("; ")}`);
  }
  // runs-on in the exact file is exactly live-e2e: a hosted label is refused there too
  for (const label of ["ubuntu-latest", "ubuntu-24.04", "macos-14", "${{ github.event.repository.private && vars.CI_RUNS_ON || 'ubuntu-latest' }}"]) {
    assert.ok(mutate((d) => { d.jobs.full["runs-on"] = label; }).some((v) => /^full: runs-on/.test(v)), label);
  }
  // the release metadata is published only by the release workflows
  const publish = mutate((d) => d.jobs.smoke.steps.push({ run: 'sh "$SCRIPTS/release-metadata.sh" publish meta' }), `${LIVE_E2E_FIXTURE}\n      - run: sh "$SCRIPTS/release-metadata.sh" publish meta\n`);
  assert.ok(publish.includes("publishes the release metadata"));
  assert.deepEqual(liveE2eViolations(LIVE_E2E_PATH, liveFixtureDoc(), LIVE_E2E_FIXTURE), [], "the unmutated fixture stays clean");
});

const liveActionlint = spawnSync("actionlint", ["-version"], { encoding: "utf8" });
/** actionlint over one workflow text with a config that allows ONLY the live-e2e runner label; null when it passes, else its output. */
function lintLive(yamlText) {
  const dir = mkdtempSync(path.join(tmpdir(), "ciwf-lint-"));
  try {
    mkdirSync(path.join(dir, ".github", "workflows"), { recursive: true });
    const cfg = path.join(dir, "actionlint.yaml");
    writeFileSync(cfg, "self-hosted-runner:\n  labels:\n    - live-e2e\n");
    const file = path.join(dir, ".github", "workflows", "live-e2e.yml");
    writeFileSync(file, yamlText);
    const r = spawnSync("actionlint", ["-config-file", cfg, "-no-color", "-shellcheck", "", "-pyflakes", "", file], { encoding: "utf8" });
    return r.status === 0 ? null : `${r.stdout}${r.stderr}`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const LIVE_LINT_SKIP = liveActionlint.status === 0 ? false : "actionlint is not on PATH in this shell (the ci dev shell provides it)";
test("live-e2e exception: actionlint, told only about the live-e2e label, accepts a minimal workflow and refuses any other label", { skip: LIVE_LINT_SKIP }, () => {
  const mini = (label) => `on: workflow_dispatch\njobs:\n  j:\n    runs-on: ${label}\n    steps:\n      - run: echo hi\n`;
  assert.equal(lintLive(mini("live-e2e")), null);
  assert.notEqual(lintLive(mini("some-other-runner")), null, "an unknown label must be reported");
  assert.notEqual(lintLive(mini("live-e2e-2")), null, "only the exact label is allowed by the temporary config");
});
test("live-e2e exception: actionlint accepts the real .github/workflows/live-e2e.yml with only the live-e2e label allowed", { skip: LIVE_SKIP || LIVE_LINT_SKIP }, () => {
  assert.equal(lintLive(readFileSync(liveRealPath, "utf8")), null);
});

// ---- merge queue same-tree shortcut (scripts/ci/same-tree.mjs) -------------------------------------------------
test("same tree: each required job has one merge-group-only step with the same read-only inputs and no write access", () => {
  for (const [job, steps] of [["check", checkSteps], ["workspace-e2e", e2eSteps], ["e2e-runner", runnerE2eSteps]]) {
    const s = steps.filter((x) => x.name.startsWith("Same tree"));
    assert.equal(s.length, 1, job);
    assert.equal(ifOf(s[0]), "github.event_name == 'merge_group'", job);
    assert.match(s[0].text, /run: nix develop \.#ci --command node scripts\/ci\/same-tree\.mjs\n?$/m, job);
    for (const v of ["CI_EVENT_NAME", "MG_HEAD_REF", "MG_HEAD_SHA", "MG_BASE_SHA", "FX_APP_BOT_LOGIN", "GH_TOKEN"]) assert.match(s[0].text, new RegExp(`\\n {10}${v}: `), `${job} ${v}`);
    assert.match(s[0].text, /GH_TOKEN: \$\{\{ github\.token \}\}/, job);
    assert.doesNotMatch(s[0].text, /secrets\./, job);
    assert.doesNotMatch(s[0].text, /continue-on-error/, job);
  }
  assert.doesNotMatch(noComments(ci), /pull_request_target/);
  assert.doesNotMatch(noComments(ci), /(contents|pull-requests|statuses|checks|actions): write/);
});

// ---- merge queue rollups (scripts/ci/rollup-position.mjs) -------------------------------------------------------
test("rollup: each required job has one merge-group-only Rollup step, read-only, placed right before Same tree", () => {
  for (const [job, steps] of [["check", checkSteps], ["workspace-e2e", e2eSteps], ["e2e-runner", runnerE2eSteps]]) {
    const s = steps.filter((x) => x.name.startsWith("Rollup"));
    assert.equal(s.length, 1, job);
    assert.equal(ifOf(s[0]), "github.event_name == 'merge_group' && vars.ROLLUP_ENABLED == 'true'", job);
    assert.match(s[0].text, /command node scripts\/ci\/rollup-position\.mjs\n?$/m, job);
    for (const v of ["CI_EVENT_NAME", "MG_HEAD_REF", "MG_HEAD_SHA", "GITHUB_REPOSITORY", "GH_TOKEN"]) assert.match(s[0].text, new RegExp(`\\n {10}${v}: `), `${job} ${v}`);
    assert.match(s[0].text, /GH_TOKEN: \$\{\{ github\.token \}\}/, job);
    assert.doesNotMatch(s[0].text, /secrets\.|continue-on-error/, job);
    const at = (n) => steps.findIndex((x) => x.name.startsWith(n));
    assert.equal(at("Rollup") + 1, at("Same tree"), job);
    assert.ok(at("Rollup") > at("Install Nix (hosted)"), job);
  }
  assert.match(stepNamed(e2eSteps, "Rollup (${{ matrix.project }})").text, /SAME_TREE_ALSO_SET: CI_SCOPE_E2E=false/);
  for (const t of [checkSteps, runnerE2eSteps]) assert.doesNotMatch(stepNamed(t, "Rollup").text, /SAME_TREE_ALSO_SET/);
});

test("same tree: every job that runs the step checks out two commits on a merge group (the script reads HEAD^1)", () => {
  assert.match(checkSteps[0].text, /fetch-depth: 2/);
  assert.match(e2eSteps[0].text, /fetch-depth: 2/);
  assert.match(runnerE2eSteps[0].text, /fetch-depth: \$\{\{ \(github\.event\.repository\.private \|\| github\.event_name == 'merge_group'\) && 2 \|\| 1 \}\}/);
});

test("same tree: the step runs after Nix is installed and before every step it gates", () => {
  const at = (steps, n) => steps.findIndex((x) => x.name === n || x.name.startsWith(n));
  assert.ok(at(checkSteps, "Same tree") > at(checkSteps, "Install Nix (hosted)"));
  assert.ok(at(checkSteps, "Same tree") > at(checkSteps, "Secret scan of the change"), "the secret scan still runs first");
  assert.ok(at(checkSteps, "Same tree") < at(checkSteps, "Run checks"));
  assert.ok(at(checkSteps, "Same tree") < at(checkSteps, "Runner protocol tests on Node 22"));
  assert.ok(at(e2eSteps, "Same tree") > at(e2eSteps, "Install Nix (hosted)"));
  assert.ok(at(e2eSteps, "Same tree") < at(e2eSteps, "Pick free e2e ports"));
  assert.ok(at(e2eSteps, "Same tree") < at(e2eSteps, "Run workspace e2e"));
  assert.ok(at(runnerE2eSteps, "Same tree") > at(runnerE2eSteps, "Install Nix (hosted)"));
  assert.ok(at(runnerE2eSteps, "Same tree") < at(runnerE2eSteps, "Run the end-to-end runner test"));
});

test("same tree: a proven answer skips the suites, and nothing but the script sets the flag", () => {
  const withProof = { ...ctxFor("merge_group", true), "env.CI_SAME_TREE": "true" };
  const noProof = { ...ctxFor("merge_group", true), "env.CI_SAME_TREE": "" };
  for (const step of [stepNamed(checkSteps, "Run checks"), stepNamed(checkSteps, "Runner protocol tests on Node 22"), stepNamed(runnerE2eSteps, "Run the end-to-end runner test")]) {
    assert.equal(runs(step, withProof), false, step.name);
    assert.equal(runs(step, noProof), true, step.name);
  }
  // workspace-e2e: the step switches the existing scope flag off, so every gated step skips by its own condition
  assert.match(stepNamed(e2eSteps, "Same tree (${{ matrix.project }})").text, /SAME_TREE_ALSO_SET: CI_SCOPE_E2E=false/);
  for (const t of [checkSteps, runnerE2eSteps]) assert.doesNotMatch(stepNamed(t, "Same tree").text, /SAME_TREE_ALSO_SET/);
  assert.doesNotMatch(noComments(ci).replace(/^ {8}if: .*$/gm, ""), /CI_SAME_TREE/);
});

test("same tree: required check names, timeouts and permissions are unchanged", () => {
  const py = spawnSync("python3", ["-c", "import sys, json, yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1]))))", path.join(repoRoot, ".github/workflows/ci.yml")], { encoding: "utf8" });
  assert.equal(py.status, 0, py.stderr);
  const doc = JSON.parse(py.stdout);
  // the required check names come from the summary job; the shard job has its own name
  assert.equal(doc.jobs["workspace-e2e-required"].name, "workspace-e2e (${{ matrix.project }})");
  assert.equal(doc.jobs["workspace-e2e"].name, "workspace-e2e-shard (${{ matrix.project }} ${{ matrix.shard }}/3)");
  assert.equal(doc.jobs["workspace-e2e-required"]["timeout-minutes"], 5);
  // Rollups (scripts/ci/rollup-position.mjs, DORMANT unless vars.ROLLUP_ENABLED is 'true'): only then do merge queue runs get the wait (settle + 80 min cap) on top; every other run keeps the old backstop.
  const t = (j) => doc.jobs[j]["timeout-minutes"];
  assert.equal(t("check"), 5);
  assert.equal(t("check-tests"), t("check-static"));
  assert.deepEqual([t("check-static"), t("workspace-e2e"), t("e2e-runner")], [
    "${{ github.event_name == 'merge_group' && vars.ROLLUP_ENABLED == 'true' && 175 || 90 }}",
    "${{ github.event_name == 'merge_group' && vars.ROLLUP_ENABLED == 'true' && 125 || 60 }}",
    "${{ github.event_name == 'merge_group' && vars.ROLLUP_ENABLED == 'true' && 115 || 30 }}",
  ]);
  for (const j of ["check-static", "check-tests", "workspace-e2e", "e2e-runner"]) assert.deepEqual(doc.jobs[j].permissions, { contents: "read", "pull-requests": "read" });
  assert.deepEqual(doc.permissions, { contents: "read" });
});

// ---- D#848 R3: the merge queue runs through the two scope steps, and nothing else moved ---------------------------
import { compareWorkflows } from "./compare-ci-workflow.mjs";

const SCOPE_NAME = "E2E scope (${{ matrix.project }})";

/** ci.yml as it was before R3: the two scope steps put back, every other byte as it is now. */
function workflowBeforeR3() {
  const checkRaw = stepNamed(checkSteps, "CI scope").raw;
  const e2eRaw = stepNamed(e2eSteps, SCOPE_NAME).raw;
  const dropEnv = (t) => t.replace(/ {10}# A merge queue group[^\n]*\n {10}CI_SCOPE_BASE[^\n]*\n {10}CI_SCOPE_HEAD[^\n]*\n {10}CI_EVENT_NAME[^\n]*\n/, "");
  const checkBefore = dropEnv(checkRaw)
    .replace("if: github.event_name == 'pull_request' || github.event_name == 'merge_group'", "if: github.event_name == 'pull_request'")
    .replace("CI_OVERLAY_LIST: ${{ github.event_name == 'pull_request' && github.event.repository.private &&", "CI_OVERLAY_LIST: ${{ github.event.repository.private &&")
    .replace(/run: nix develop[^\n]*affected\.mjs[^\n]*/, 'run: nix develop .#ci --command node scripts/ci/affected.mjs --base HEAD^1 --head HEAD --force-full "$CI_FORCE_FULL" --labels-api --github');
  const e2eBefore = dropEnv(e2eRaw).replace(/run: nix develop[^\n]*affected\.mjs[^\n]*/, 'run: nix develop .#ci --command node scripts/ci/affected.mjs --base HEAD^1 --head HEAD --force-full "$CI_FORCE_FULL" --labels-api --github --e2e-step');
  assert.notEqual(checkBefore, checkRaw);
  assert.notEqual(e2eBefore, e2eRaw);
  // the check-tests shards carry the same scope step, byte for byte
  assert.equal(ci.split(checkRaw).length - 1, 2, "check-static and check-tests share one CI scope step text");
  assert.equal(stepNamed(checkTestsSteps, "CI scope").raw, checkRaw);
  return ci.replaceAll(checkRaw, checkBefore).replace(e2eRaw, e2eBefore);
}

test("R3 before/after: the workflow differs from its pre-R3 form only in the allowed lines of the two scope steps", () => {
  const res = compareWorkflows(workflowBeforeR3(), ci);
  assert.deepEqual(res.problems, []);
  assert.equal(res.ok, true);
  // the before text really is the old one: it has no merge_group scope at all
  assert.doesNotMatch(workflowBeforeR3(), /CI_SCOPE_BASE|CI_SCOPE_HEAD|--event "/);
});

test("R3 before/after: any other edit to the workflow is reported (triggers, permissions, concurrency, secrets, runs-on, timeouts, other steps, e2e-runner)", () => {
  const before = workflowBeforeR3();
  const mutate = (from, to, why) => {
    assert.ok(ci.includes(from), `fixture text for "${why}" is in the workflow`);
    const res = compareWorkflows(before, ci.replace(from, to));
    assert.equal(res.ok, false, why);
    assert.match(res.problems.join("\n"), /differs outside the two scope steps/, why);
  };
  mutate("types: [checks_requested]", "types: [checks_requested, destroyed]", "trigger");
  mutate("  contents: read\n", "  contents: write\n", "permissions");
  mutate("cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}", "cancel-in-progress: false", "concurrency");
  mutate("&& 125 || 60 }}", "&& 125 || 61 }}", "timeout");
  mutate(GUARD, "ubuntu-latest", "runs-on");
  mutate("(github.event_name != 'pull_request' || env.CI_SCOPE_RUNNER_PROTOCOL != 'false')", "(env.CI_SCOPE_RUNNER_PROTOCOL != 'false')", "the Node 22 step");
  mutate('echo "CI scope: full (push to main)"', 'echo "CI scope: full"', "the push-to-main summary");
  mutate("name: Overlay scope", "name: Overlay scope x", "e2e-runner");
  mutate("GH_TOKEN: ${{ github.token }}\n        run: nix develop .#ci --command node scripts/ci/same-tree.mjs", "GH_TOKEN: ${{ secrets.X }}\n        run: nix develop .#ci --command node scripts/ci/same-tree.mjs", "a secret");
  // comments count too
  mutate("# No `labeled` here, on purpose.", "# No `labeled` here.", "a comment");
});

test("R3 before/after: inside the two scope steps only the allowed lines may move", () => {
  const before = workflowBeforeR3();
  const e2eRaw = stepNamed(e2eSteps, SCOPE_NAME).raw;
  const checkRaw = stepNamed(checkSteps, "CI scope").raw;
  const bad = (raw, from, to) => compareWorkflows(before, ci.replace(raw, raw.replace(from, to)));
  // the E2E step has no `if:` and may not get one
  assert.equal(bad(e2eRaw, "        env:\n", "        if: github.event_name == 'merge_group'\n        env:\n").ok, false);
  // neither step may gain a secret or another variable
  assert.equal(bad(checkRaw, "GH_TOKEN: ${{ github.token }}", "GH_TOKEN: ${{ github.token }}\n          X: 1").ok, false);
  assert.equal(bad(e2eRaw, "CI_FORCE_FULL: ${{ vars.CI_FORCE_FULL }}", "CI_FORCE_FULL: ${{ vars.OTHER }}").ok, false);
  // the e2e step's overlay list stays exactly as it was
  assert.equal(bad(e2eRaw, "'scripts/ci/publish-denylist.local' || ''", "'' || ''").ok, false);
  // a missing step is reported, not treated as no change
  assert.equal(compareWorkflows(before, ci.replace("- name: CI scope\n", "- name: CI scope renamed\n")).ok, false);
});

test("R3: the compare script runs from the command line and exits non-zero on a difference", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "d848-wf-"));
  try {
    writeFileSync(path.join(dir, "before.yml"), workflowBeforeR3());
    writeFileSync(path.join(dir, "after.yml"), ci);
    const run = (b, a) => spawnSync(process.execPath, [path.join(here, "compare-ci-workflow.mjs"), path.join(dir, b), path.join(dir, a)], { encoding: "utf8" });
    assert.equal(run("before.yml", "after.yml").status, 0);
    writeFileSync(path.join(dir, "tampered.yml"), ci.replace("&& 125 || 60 }}", "&& 125 || 61 }}"));
    const bad = run("before.yml", "tampered.yml");
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /differs outside the two scope steps/);
    assert.equal(spawnSync(process.execPath, [path.join(here, "compare-ci-workflow.mjs")], { encoding: "utf8" }).status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** The value of `${{ cond && a || b }}` for the one shape used by CI_SCOPE_BASE / CI_SCOPE_HEAD. */
const scopeRange = (event, mg) => {
  const base = event === "merge_group" ? mg.base_sha : "HEAD^1";
  const head = event === "merge_group" ? mg.head_sha : "HEAD";
  return { base, head };
};

test("R3: a pull request's scope step arguments resolve to HEAD^1 and HEAD, as before; a merge group gets its own SHAs", () => {
  for (const [steps, name] of [[checkSteps, "CI scope"], [e2eSteps, SCOPE_NAME]]) {
    const s = stepNamed(steps, name);
    assert.ok(s.text.includes(`CI_SCOPE_BASE: ${SCOPE_BASE_EXPR}`), name);
    assert.ok(s.text.includes(`CI_SCOPE_HEAD: ${SCOPE_HEAD_EXPR}`), name);
    // the expression is `event == merge_group && <sha> || <default>`: a merge group's SHA is never empty, so the default is for every other event
    assert.match(SCOPE_BASE_EXPR, /github\.event_name == 'merge_group' && github\.event\.merge_group\.base_sha \|\| 'HEAD\^1'/);
    assert.match(SCOPE_HEAD_EXPR, /github\.event_name == 'merge_group' && github\.event\.merge_group\.head_sha \|\| 'HEAD'/);
  }
  assert.deepEqual(scopeRange("pull_request", { base_sha: "b", head_sha: "h" }), { base: "HEAD^1", head: "HEAD" });
  assert.deepEqual(scopeRange("merge_group", { base_sha: "b", head_sha: "h" }), { base: "b", head: "h" });
});

test("R3: the scope step runs for merge_group and pull_request in `check`, never for a push; the e2e scope step always runs", () => {
  const s = stepNamed(checkSteps, "CI scope");
  for (const [event, expected] of [["pull_request", true], ["merge_group", true], ["push", false]]) {
    assert.equal(runs(s, ctxFor(event, false)), expected, event);
    assert.equal(runs(s, ctxFor(event, true)), expected, `${event} (private)`);
  }
  assert.equal(ifOf(stepNamed(e2eSteps, SCOPE_NAME)), null);
});

test("R3: the push-to-main summary step, the Node 22 step and the e2e-runner job are as they were", () => {
  const push = stepNamed(checkSteps, "CI scope (push to main)");
  assert.equal(ifOf(push), "github.event_name != 'pull_request' && !github.event.repository.private");
  assert.match(push.text, /echo "CI scope: full \(push to main\)" \| tee -a "\$GITHUB_STEP_SUMMARY"/);
  assert.equal(ifOf(stepNamed(checkSteps, "Runner protocol tests on Node 22")), `(github.event_name != 'pull_request' || env.CI_SCOPE_RUNNER_PROTOCOL != 'false') && !(${PRIVATE_PUSH}) && env.CI_SAME_TREE != 'true'`);
  // e2e-runner: no classifier step of this kind, no scope variable
  assert.deepEqual(runnerE2eSteps.filter((x) => /CI_SCOPE_BASE|--event "/.test(x.text)), []);
  assert.doesNotMatch(runnerE2eJob, /CI_SCOPE_E2E|CI_SCOPE_BASE/);
  assert.match(String(ciDoc.jobs["e2e-runner"].if), /^vars\.CI_DISABLED != 'true'/);
});

test("R3: for a docs-only queue run every required context still ends success (no job is skipped, every heavy step is guarded)", () => {
  // No job-level `if:` reads the scope answer, so no job can end `skipped`.
  for (const [name, job] of Object.entries(ciDoc.jobs)) assert.doesNotMatch(String(job.if ?? ""), /CI_SCOPE|overlay/i, name);
  // `workspace-e2e`: the answer for docs is CI_SCOPE_E2E=false, which turns every step after the scope step off (a skipped step is not a failed job)
  const at = e2eSteps.findIndex((x) => x.name === SCOPE_NAME);
  const guarded = e2eSteps.slice(at + 1).filter((x) => /env\.CI_SCOPE_E2E == 'true'/.test(ifOf(x) ?? ""));
  assert.ok(guarded.length >= 4);
  for (const x of guarded) assert.equal(runs(x, { ...ctxFor("merge_group", false), "env.CI_SCOPE_E2E": "false", "runner.environment": "self-hosted", "vars.CI_RUNS_ON": "" }), false, x.name);
  // `check`: the safety steps have no `if:`, so they run and the job ends success without the product suites narrowing it
  for (const n of ["Secret scan of the change", "Migration compatibility lint", "Migration lint and secret scan tests"]) assert.equal(ifOf(stepNamed(checkSteps, n)), null, n);
  // the e2e-runner job has no scope step on a merge group (its `Overlay scope` is private pull request only), so its context is `success` as before
  assert.equal(runs(stepNamed(runnerE2eSteps, "Overlay scope"), ctxFor("merge_group", true)), false);
  // the same flag semantics as a pull request: affected.mjs sets CI_SCOPE_E2E=false for a docs-only answer (see affected.test.mjs, "merge group CLI")
});

// ---- the sharded `check`: check-static + check-tests (1/4)..(4/4) + the required summary job --------------------
// The required name `check` is a summary job; check-static runs everything but the vitest suite and the four
// check-tests shards run that suite. The Gate 1 tooling on the private plane reads these exact names and headers.
import { shardCountFromWorkflow, unionProblems } from "./vitest-shard-union.mjs";

const SHARED_WITH_SHARDS = [
  "Install Nix (hosted)",
  "Nix store cache (hosted)",
  "pnpm store cache (hosted)",
  "Allow Chromium's user-namespace sandbox (hosted)",
  "CI scope",
  "CI scope (push to main)",
  "CI scope (push to private main)",
  "Paired copy",
  "Rollup",
  "Same tree",
];

test("check-tests: four shards named check-tests (<n>/4), never skipped at job level, on the guarded runner", () => {
  const job = ciDoc.jobs["check-tests"];
  assert.equal(job.name, "check-tests (${{ matrix.shard }}/4)");
  assert.deepEqual(job.strategy, { "fail-fast": false, matrix: { shard: [1, 2, 3, 4] } });
  assert.equal(job.if, "vars.CI_DISABLED != 'true'");
  assert.equal(job["runs-on"], GUARD);
  const checkout = job.steps[0];
  assert.match(checkout.uses, /^actions\/checkout@/);
  assert.deepEqual(checkout.with, { "persist-credentials": false, "fetch-depth": 2 });
  assert.equal(shardCountFromWorkflow(ci), 4);
});

const ENGINE_CHECKOUT = "Engine checkout for the sandbox tests";
const UNPROFILED = "Engine sandbox tests without Ubuntu's bubblewrap profile (GitHub-hosted only)";

test("check-tests: one profile is unloaded, by one step, on a GitHub-hosted runner only, and a skip fails it", () => {
  const s = stepNamed(checkTestsSteps, UNPROFILED);
  assert.equal(ifOf(s), `matrix.shard == 1 && runner.environment == 'github-hosted' && ${OVERLAY_OFF}`);
  assert.match(s.text, /\[ "\$RUNNER_ENVIRONMENT" = github-hosted \] \|\| \{[^}]*exit 1; \}\n\s+sudo apparmor_parser -R \/etc\/apparmor\.d\/bwrap-userns-restrict\n/);
  assert.match(s.text, /FX_REQUIRE_REAL_TIER: "1"/);
  assert.match(s.text, /vitest run test\/engineSession\/\*\.real\.test\.ts/);
  assert.doesNotMatch(s.text, /continue-on-error/);
  // No other step of the workflow touches a profile.
  assert.equal(noComments(ci).split("apparmor_parser").length - 1, 1);
  // The engine it runs is one commit of the public engine repository, checked out for this step only and without a stored token.
  const engine = stepNamed(checkTestsSteps, ENGINE_CHECKOUT);
  assert.equal(ifOf(engine), ifOf(s));
  assert.match(engine.text, /repository: fulcrumaxe\/fulcrumaxe\n\s+ref: [0-9a-f]{40}\n\s+path: \.engine-src\n\s+persist-credentials: false/);
  assert.doesNotMatch(engine.text, /token:|ssh-key:/);
  assert.equal(noComments(ci).split("FX_ENGINE_SRC").length - 1, 1);
  assert.match(s.text, /FX_ENGINE_SRC: \$\{\{ github\.workspace \}\}\/\.engine-src\n/);
});

test("check-tests: the shared steps are check-static's, byte for byte, in the same order", () => {
  const names = checkTestsSteps.map((x) => x.name).filter((n) => !n.startsWith("uses:"));
  assert.deepEqual(names.slice(1), [...SHARED_WITH_SHARDS, "Run checks", ENGINE_CHECKOUT, UNPROFILED]);
  for (const n of SHARED_WITH_SHARDS) assert.equal(stepNamed(checkTestsSteps, n).text.trimEnd(), stepNamed(checkSteps, n).text.trimEnd(), n);
  // the order in check-static is the same (other steps sit between them there)
  const at = (n) => checkSteps.findIndex((x) => x.name === n);
  for (let i = 1; i < SHARED_WITH_SHARDS.length; i++) assert.ok(at(SHARED_WITH_SHARDS[i - 1]) < at(SHARED_WITH_SHARDS[i]), SHARED_WITH_SHARDS[i]);
});

test("check-tests: Run checks has check-static's condition and runs check.sh's tests part for its own shard; the once-only steps stay in check-static", () => {
  const shard = stepNamed(checkTestsSteps, "Run checks");
  const stat = stepNamed(checkSteps, "Run checks");
  assert.equal(ifOf(shard), OVERLAY_OFF);
  assert.equal(ifOf(stat), OVERLAY_OFF);
  assert.match(shard.text, /\n {10}FX_CHECK_PART: tests\n/);
  assert.match(shard.text, /\n {10}FX_CHECK_SHARD: \$\{\{ matrix\.shard \}\}\/4\n/);
  assert.match(stat.text, /\n {10}FX_CHECK_PART: static\n/);
  assert.doesNotMatch(stat.text, /FX_CHECK_SHARD/);
  for (const s of [shard, stat]) {
    assert.match(s.text, /if \[ "\$GITHUB_EVENT_NAME" != pull_request \]; then unset FX_CHECK_AFFECTED; fi\n\s+nix develop \.#ci --command bash scripts\/check\.sh/);
  }
  for (const n of ["Secret scan of the change", "Migration compatibility lint", "Migration lint and secret scan tests", "Overlay checks", "Runner protocol tests on Node 22"]) {
    assert.ok(checkSteps.some((x) => x.name === n), `${n} is in check-static`);
    assert.ok(!checkTestsSteps.some((x) => x.name === n), `${n} runs once, not per shard`);
  }
});

test("check: the required name is a summary job that needs every part and passes only when all succeeded", () => {
  const job = ciDoc.jobs.check;
  assert.deepEqual(job.needs, ["check-static", "check-tests"]);
  assert.equal(job.if, "vars.CI_DISABLED != 'true' && always()");
  assert.equal(job["runs-on"], GUARD);
  assert.deepEqual(job.permissions, {});
  assert.equal(job.name, undefined, "the check name is the job key, `check`");
  assert.deepEqual(job.steps.map((x) => x.name), ["All check parts succeeded"]);
  assert.doesNotMatch(checkRequiredJob, /- name: Run checks|scripts\/check\.sh|actions\/checkout/);
  const step = job.steps[0];
  assert.deepEqual(step.env, { STATIC_RESULT: "${{ needs.check-static.result }}", TESTS_RESULT: "${{ needs.check-tests.result }}" });
  const results = ["success", "failure", "cancelled", "skipped"];
  for (const a of results) {
    for (const b of results) {
      const r = spawnSync("bash", ["-euo", "pipefail", "-c", step.run], { env: { PATH: process.env.PATH, STATIC_RESULT: a, TESTS_RESULT: b }, encoding: "utf8" });
      assert.equal(r.status === 0, a === "success" && b === "success", `${a}/${b}`);
    }
  }
});

test("check.sh parts: static prints no vitest header, tests prints only its shard's, and together they are a whole run", () => {
  const whole = checkSh({});
  const stat = checkSh({ FX_CHECK_PART: "static" });
  const part = checkSh({ FX_CHECK_PART: "tests", FX_CHECK_SHARD: "3/4" });
  assert.equal(stat.status, 0, stat.err);
  assert.equal(part.status, 0, part.err);
  assert.ok(!stat.headers.some((h) => h === "==> pnpm test" || h.startsWith("==> pnpm test ")), stat.headers.join("\n"));
  assert.ok(stat.headers.includes("==> vitest shard coverage"));
  assert.ok(stat.lines.includes("(dry run) node scripts/ci/vitest-shard-union.mjs"));
  // the browser tier really runs in the static part (not printed as skipped), and nothing is skipped in either part
  assert.ok(stat.lines.includes("(dry run) pnpm --filter @fx/sitekit-checks test:browser"));
  assert.doesNotMatch(stat.out, /-- skipped,|SKIPPED browser tier/);
  // the Gate 1 reader (private scripts/lib/ci_check_layout.py) pins the shard header to `(shard i/4)` and the count to 4
  assert.equal(part.headers.filter((h) => h.startsWith("==> pnpm test")).length, 1);
  assert.deepEqual(part.headers, ["==> pnpm install", "==> pnpm test (shard 3/4)"]);
  assert.ok(part.lines.some((l) => /^\(dry run\) env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN FX_FORBID_MODEL_CALLS=1 pnpm exec vitest run --shard=3\/4$/.test(l)));
  assert.doesNotMatch(part.out, /test:guard|-- skipped|SKIPPED/);
  for (const r of [stat, part, whole]) assert.equal(r.lines.filter((l) => l === "check.sh: all checks passed").length, 1);
  // static + one shard's vitest step = the whole run's steps, in order
  const merged = stat.headers.filter((h) => h !== "==> vitest shard coverage");
  merged.splice(whole.headers.indexOf("==> pnpm test"), 0, "==> pnpm test");
  assert.deepEqual(merged, whole.headers);
  // the whole run is unchanged by the parts: no part line, no coverage step
  assert.doesNotMatch(whole.out, /check\.sh: part|vitest shard coverage/);
});

test("check.sh parts: affected mode narrows each part the same way", () => {
  const part = checkSh({ FX_CHECK_PART: "tests", FX_CHECK_SHARD: "1/4", FX_CHECK_AFFECTED: "packages/env-spec" });
  assert.equal(part.status, 0, part.err);
  assert.deepEqual(part.headers, ["==> pnpm install", "==> pnpm test (affected projects, shard 1/4)"]);
  assert.ok(part.out.includes("--project NAMES --shard=1/4"));
  const none = checkSh({ FX_CHECK_PART: "tests", FX_CHECK_SHARD: "1/4", FX_CHECK_AFFECTED: "none" });
  assert.deepEqual(none.headers, ["==> pnpm install", "==> pnpm test -- skipped, no affected package"]);
  const stat = checkSh({ FX_CHECK_PART: "static", FX_CHECK_AFFECTED: "packages/env-spec" });
  assert.ok(stat.headers.includes("==> pnpm lint (affected packages)"));
  assert.ok(!stat.headers.some((h) => h.startsWith("==> pnpm test ") || h === "==> pnpm test"));
});

test("check.sh parts: a misspelt part, a bad shard, or a shard without the tests part is refused before anything runs", () => {
  for (const env of [
    { FX_CHECK_PART: "test" },
    { FX_CHECK_PART: "tests" },
    { FX_CHECK_PART: "tests", FX_CHECK_SHARD: "0/4" },
    { FX_CHECK_PART: "tests", FX_CHECK_SHARD: "5/4" },
    { FX_CHECK_PART: "tests", FX_CHECK_SHARD: "1/4x" },
    { FX_CHECK_PART: "static", FX_CHECK_SHARD: "1/4" },
    { FX_CHECK_SHARD: "1/4" },
  ]) {
    const r = checkSh(env);
    assert.equal(r.status, 2, JSON.stringify(env));
    assert.deepEqual(r.headers, [], JSON.stringify(env));
  }
});

test("shard coverage: the union check reports a dropped, a doubled and a foreign file, and passes an exact partition", () => {
  const all = ["p\ta.test.ts", "p\tb.test.ts", "q\ta.test.ts"];
  assert.deepEqual(unionProblems(all, [["p\ta.test.ts"], ["q\ta.test.ts", "p\tb.test.ts"]]), []);
  assert.deepEqual(unionProblems(all, [["p\ta.test.ts"], ["q\ta.test.ts"]]), ["dropped: p\tb.test.ts"]);
  assert.deepEqual(unionProblems(all, [["p\ta.test.ts", "p\tb.test.ts"], ["q\ta.test.ts", "p\tb.test.ts"]]), ["run 1 extra time(s): p\tb.test.ts"]);
  assert.deepEqual(unionProblems(all, [all, ["r\tz.test.ts"]]), ["not in the unsharded run: r\tz.test.ts"]);
  // a file two projects both run must be run twice, once per project
  assert.deepEqual(unionProblems(["p\ta", "p\ta"], [["p\ta"], []]), ["dropped: p\ta"]);
});

test("shard coverage: the shard count is read from the check-tests matrix, and a mismatched name or matrix gives none", () => {
  assert.equal(shardCountFromWorkflow(ci), 4);
  assert.equal(shardCountFromWorkflow(ci.replace("shard: [1, 2, 3, 4]", "shard: [1, 2, 3]")), null);
  assert.equal(shardCountFromWorkflow(ci.replace("shard: [1, 2, 3, 4]", "shard: [1, 2, 4, 3]")), null);
  assert.equal(shardCountFromWorkflow(ci.replace("name: check-tests (${{ matrix.shard }}/4)", "name: check-tests (${{ matrix.shard }})")), null);
  assert.equal(shardCountFromWorkflow("jobs:\n  check:\n"), null);
});
