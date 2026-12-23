import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { listSourcePaths } from "../../../test-guard/src/sourceFiles.js";

/**
 * D#598 P1d-1 (R-P1d-1): every way the product merges passes `runMergeGate`, which is where the author rule lives. This reads the production sources and fails when a
 * file outside the short lists below can call the merge, the queue enqueue, the auto-merge document or the merge endpoint, or mint the `plane_merge` credential.
 * A new caller has to be added here on purpose, in a change a reviewer reads.
 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const SKIP_DIRS = new Set(["node_modules", ".next", "dist", "coverage", ".git", "test", "tests", "e2e", "__tests__"]);
const production = (): string[] =>
  listSourcePaths(REPO_ROOT, ["packages", "apps"], SKIP_DIRS)
    .filter((f) => /\.(?:ts|tsx|mts|js|mjs)$/.test(f) && !/\.(?:test|spec)\./.test(path.basename(f)) && !f.endsWith(".d.ts"))
    .map((f) => path.relative(REPO_ROOT, f).split(path.sep).join("/"));
const mentioning = (re: RegExp): string[] => production().filter((f) => re.test(readFileSync(path.join(REPO_ROOT, f), "utf8"))).sort();

const MERGE_CALLS = ["packages/fx-runner/src/daemon/planePushGithub.ts", "packages/github/src/mergeGateGraphql.ts", "packages/pipeline/src/build/githubMergePort.ts", "packages/pipeline/src/build/mergeGate.ts", "packages/pipeline/src/review/mergeGateRun.ts", "packages/runner-protocol/src/planePush/mergeQueueGraphql.ts"];
const DOCUMENTS = ["apps/web/lib/advanceReview.ts", "apps/web/lib/mergeQueue.ts", "apps/web/lib/mergeQueueMode.ts", "apps/web/lib/planeMerge.ts", "packages/fx-runner/src/daemon/planePushGithub.ts", "packages/github/src/mergeGateGraphql.ts", "packages/runner-protocol/src/planePush/mergeQueueGraphql.ts"];
const MINTS = ["apps/web/lib/github/planePushHosted.ts", "packages/github/src/planePushApi.ts", "packages/github/src/planePushHosted.ts", "packages/runner-cloud/src/http.ts", "packages/runner-cloud/src/planeMerge.ts"];

describe("R-P1d-1: the merge gate is the only way the product merges", () => {
  it("scans the production sources, the gate's own files among them", () => {
    expect(production().length).toBeGreaterThan(500);
    expect(production()).toContain("packages/pipeline/src/build/mergeGate.ts");
  });

  it("only the gate, its port and the runner name the merge, enqueue or auto-merge calls", () => {
    expect(mentioning(/\b(?:mergePullRequest|enqueuePullRequest)\b/)).toEqual(MERGE_CALLS);
  });

  it("only the gate's file (its definition) and the one write-back caller name mergeRecordedHead anywhere (call, alias, re-export or passed as a value), which carries no checks of its own", () => {
    expect(mentioning(/\bmergeRecordedHead\b/)).toEqual(["apps/web/lib/mergeQueue.ts", "packages/pipeline/src/build/mergeGate.ts"]);
  });

  it("in the write-back gate the merge call sits after the merge decision and its refusal", () => {
    const src = readFileSync(path.join(REPO_ROOT, "packages/pipeline/src/mergeQueue/writeback.ts"), "utf8");
    const fn = src.slice(src.indexOf("export async function runWritebackGate("));
    const decided = fn.indexOf("decideWritebackMerge({ ...base, evidence })");
    const refuse = fn.indexOf('if (decided.decision !== "merge")');
    const merge = fn.indexOf("deps.writeback.merge(");
    expect(decided).toBeGreaterThan(0);
    expect(refuse).toBeGreaterThan(decided);
    expect(merge).toBeGreaterThan(refuse);
    expect(fn.indexOf("deps.writeback.merge(", merge + 1)).toBe(-1);
  });

  it("only the documents' home, the runner and four composition roots name the enqueue document", () => {
    expect(mentioning(/\bENQUEUE_PULL_REQUEST_DOCUMENT\b/)).toEqual(DOCUMENTS);
  });

  it("nothing in the product can switch auto-merge on", () => {
    expect(mentioning(/\benablePullRequestAutoMerge\b|\bENABLE_AUTO_MERGE_DOCUMENT\b/)).toEqual([]);
  });

  it("only the port, the runner and the one install-merge call build the merge endpoint's path", () => {
    expect(mentioning(/\/pulls\/\$\{[^}]+\}\/merge/)).toEqual(["packages/fx-runner/src/daemon/planePushGithub.ts", "packages/pipeline/src/build/githubMergePort.ts", "packages/runner-cloud/src/runPullRequest.ts"]);
  });

  // D#845 ON-20a: a person's click merges the INSTALL pull request, which has no work item, author record, lease or queue slot for the gate to read, so it cannot go through `runMergeGate`.
  // Its one call is pinned here: a single site, inside `mergeInstall`, on a client fenced to exactly one repository, number and head (`installMerge`), with the body exactly
  // { sha, merge_method: "squash" }; and `mergeInstall` is named only by the port's own file and the person-only route's module.
  it("the install merge is one call, inside mergeInstall, on a client pinned to one pull request and head, named by one route module only", () => {
    const file = "packages/runner-cloud/src/runPullRequest.ts";
    const src = readFileSync(path.join(REPO_ROOT, file), "utf8");
    expect(src.match(/\/pulls\/\$\{[^}]+\}\/merge/g)).toHaveLength(1);
    const start = src.indexOf("async mergeInstall(");
    expect(start).toBeGreaterThan(0);
    const end = src.indexOf("\n    },", start);
    expect(end).toBeGreaterThan(start);
    const fn = src.slice(start, end);
    expect(fn).toMatch(/purpose: "setup_merge", installMerge: \{ owner: repo\.owner, name: repo\.name, number, sha, \.\.\.\(method === undefined \? \{\} : \{ method \}\) \}/);
    expect(fn.match(/\/pulls\/\$\{[^}]+\}\/merge/g)).toHaveLength(1);
    expect(fn).toMatch(/body: \{ sha, merge_method: method \?\? "squash" \}/);
    expect(fn.indexOf("installMerge:")).toBeLessThan(fn.indexOf("/merge`"));
    expect(mentioning(/\bmergeInstall\b/)).toEqual(["packages/runner-cloud/src/engineUpdateMerge.ts", file, "packages/runner-cloud/src/setupInstallMerge.ts", "packages/runner-cloud/src/twinMerge.ts"]);
    expect(mentioning(/\binstallMergeRun\b/)).toEqual(["apps/web/app/api/v1/setups/[id]/install/merge/handler.ts", "packages/runner-cloud/src/index.ts", "packages/runner-cloud/src/setupInstallMerge.ts"]);
  });

  // D#845 ON-27d4c: a person's click on a private twin's card merges the twin's PUBLISH pull request, through the same `mergeInstall` port call (no work item or queue slot exists for it either). Its one call is pinned here: a single site, on the
  // number and head the cloud recorded for the publish pull request (`publish_pr`, `publish_head`), only after the head GitHub shows equals the recorded one, and after the owner or admin check; `mergeTwinPr` is named by its own
  // file, the package index and the one wiring module, which hands it to the twin merge route (`mergePr` is named by that route module and the wiring only).
  it("the twin merge is one mergeInstall call, on the recorded publish pull request and head, after the role check, reached from the twin merge route only", () => {
    const file = "packages/runner-cloud/src/twinMerge.ts";
    const src = readFileSync(path.join(REPO_ROOT, file), "utf8");
    expect(src.match(/\.mergeInstall\(/g)).toHaveLength(1);
    expect(src).toMatch(/t\.publish_pr AS pr, t\.publish_head AS head/);
    expect(src).not.toMatch(/sync_pr|sync_head/);
    const role = src.indexOf('role !== "owner" && role !== "admin"');
    const pinned = src.indexOf("found.head === null || pr.headSha !== found.head");
    const call = src.indexOf(".mergeInstall(");
    expect(role).toBeGreaterThan(0);
    expect(pinned).toBeGreaterThan(role);
    expect(call).toBeGreaterThan(pinned);
    expect(src).toMatch(/\.mergeInstall\(\{ repo, number, sha: pr\.headSha \}\)/);
    expect(mentioning(/\bmergeTwinPr\b/)).toEqual(["apps/web/app/api/v1/[...path]/route.ts", "packages/runner-cloud/src/index.ts", file]);
    expect(mentioning(/\bmergePr\b/)).toEqual(["apps/web/app/api/v1/[...path]/route.ts", "packages/api/src/routes/repoTwins.ts"]);
    expect(mentioning(/\btwinRouteDeps\.mergePr\(/)).toEqual(["packages/api/src/routes/repoTwins.ts"]);
  });

  // D#587: the Team card's "Merge update" merges the engine update's own pull request through the same `mergeInstall` port call. Its one call sits in `runEngineUpdateMerge`, after the assessment (the pull request still the one the cloud
  // opened, at the recorded head, checks passed, GitHub's merge state clean) and the person's audit row; the call names the head it assessed and the method the repository allows. `mergeEngineUpdate` (the person's click, owner or admin
  // only) and the one wiring module are the only things that reach it from a route.
  it("the engine update merge is one mergeInstall call, after the assessment and the audit row, with the assessed head and method", () => {
    const file = "packages/runner-cloud/src/engineUpdateMerge.ts";
    const src = readFileSync(path.join(REPO_ROOT, file), "utf8");
    expect(src.match(/\.mergeInstall\(/g)).toHaveLength(1);
    expect(src).toMatch(/\.mergeInstall\(\{ repo: f\.repo, number: f\.number, sha: f\.head, method: verdict\.method \}\)/);
    expect(src.indexOf("assessEngineUpdateMerge(f, seen, opts)")).toBeLessThan(src.indexOf("await beforeMerge()"));
    expect(src.indexOf("await beforeMerge()")).toBeLessThan(src.indexOf(".mergeInstall("));
    const click = src.slice(src.indexOf("export async function mergeEngineUpdate("));
    expect(click.indexOf('role !== "owner" && role !== "admin"')).toBeGreaterThan(0);
    expect(click.indexOf('role !== "owner" && role !== "admin"')).toBeLessThan(click.indexOf("runEngineUpdateMerge("));
    expect(mentioning(/\bmergeEngineUpdate\b/)).toEqual(["apps/web/app/api/v1/engine/repos/[id]/update/merge/handler.ts", "packages/runner-cloud/src/engineUpdateMerge.ts", "packages/runner-cloud/src/index.ts"]);
    expect(mentioning(/\brunEngineUpdateMerge\b/)).toEqual(["packages/runner-cloud/src/engineUpdateAuto.ts", file, "packages/runner-cloud/src/index.ts"]);
  });

  // D#587 B: "Apply engine updates automatically" is the same call without a click, so it is allowed to exist only as the one other caller of `runEngineUpdateMerge`, and only behind the project's own setting:
  // the setting is read (off means no GitHub port is even built), the setting's person must still be an owner or admin, and the setting is read once more inside the merge's transaction right before the call, ahead of the audit row.
  // The one thing that reaches it from outside the package is the webhook's wake.
  it("the automatic engine update merge is behind the setting, the person's role and a second read of the setting, and is woken only by the webhook", () => {
    const src = readFileSync(path.join(REPO_ROOT, "packages/runner-cloud/src/engineUpdateAuto.ts"), "utf8");
    expect(src.match(/runEngineUpdateMerge\(/g)).toHaveLength(1);
    // never carries the person's no-checks confirmation, in code (the word may appear in comments only)
    expect(src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")).not.toMatch(/confirmNoChecks|confirm_no_checks/);
    const fn = src.slice(src.indexOf("async function once("));
    expect(fn.indexOf("if (!first.setting.enabled || first.setting.setBy === null)")).toBeGreaterThan(0);
    expect(fn.indexOf("if (!first.setting.enabled || first.setting.setBy === null)")).toBeLessThan(fn.indexOf("deps.port()"));
    expect(fn.indexOf("if (!may) return")).toBeLessThan(fn.indexOf("runEngineUpdateMerge("));
    const before = fn.slice(fn.indexOf("runEngineUpdateMerge("));
    expect(before.indexOf("if (!now.enabled || now.setBy !== setBy")).toBeGreaterThan(0);
    expect(before.indexOf("throw new AutoOff()")).toBeLessThan(before.indexOf("outcome: \"attempted\""));
    expect(mentioning(/\brunAutoEngineUpdateMerge\b/)).toEqual(["apps/web/lib/engineUpdateAutoWake.ts", "packages/runner-cloud/src/engineUpdateAuto.ts", "packages/runner-cloud/src/index.ts"]);
  });

  it("only the runner API's go phase and the token builders mint the plane_merge credential", () => {
    expect(mentioning(/\bmintMergeToken\b/)).toEqual(MINTS);
    expect(mentioning(/\.mintMergeToken\([^)]*"write"\)/)).toEqual(["packages/runner-cloud/src/planeMerge.ts"]);
  });

  it("the gate's one caller is the item run, which hands the gate the author port", () => {
    expect(mentioning(/\brunMergeGate\(/)).toEqual(["packages/pipeline/src/build/mergeGate.ts", "packages/pipeline/src/review/mergeGateRun.ts"]);
    expect(readFileSync(path.join(REPO_ROOT, "packages/pipeline/src/review/mergeGateRun.ts"), "utf8")).toMatch(/pullRequestAuthorTrust:\s*createPullRequestAuthorTrust\(/);
  });

  it("D#483 S5-j2a1: the merge lease is taken before the gate reads anything, freed in the one finally, and only the gate, its caller and the lease module name acquireMergeLease", () => {
    expect(mentioning(/\bacquireMergeLease\b/)).toEqual(["packages/pipeline/src/build/mergeGate.ts", "packages/pipeline/src/mergeQueue/mergeLease.ts", "packages/pipeline/src/review/mergeGateRun.ts"]);
    const src = readFileSync(path.join(REPO_ROOT, "packages/pipeline/src/build/mergeGate.ts"), "utf8");
    const fn = src.slice(src.indexOf("export async function runMergeGate("));
    const lease = fn.indexOf("deps.acquireMergeLease()");
    const inner = fn.indexOf("runMergeGateLeased(deps, input, lease");
    const release = fn.indexOf("lease.release()");
    const firstRead = fn.indexOf("deps.github.getPullRequest(");
    expect(lease).toBeGreaterThan(0);
    expect(inner).toBeGreaterThan(lease);
    expect(release).toBeGreaterThan(inner);
    // Nothing is read for the decision, and nothing merges, before the lease: every read and both merge call sites sit in the leased function, after the finally that frees it.
    expect(firstRead).toBeGreaterThan(release);
    expect(fn.indexOf("deps.github.mergePullRequest(")).toBeGreaterThan(release);
    expect(fn.indexOf("enqueueIntoQueue(deps")).toBeGreaterThan(release);
    expect(fn.match(/lease\.release\(\)/g)).toHaveLength(1);
    // The caller wires the lease for every caller but the queue tick, which holds the slot.
    expect(readFileSync(path.join(REPO_ROOT, "packages/pipeline/src/review/mergeGateRun.ts"), "utf8")).toMatch(/input\.underQueueSlot === true\s*\?\s*\{\}\s*:\s*\{\s*acquireMergeLease:/);
    expect(mentioning(/\bunderQueueSlot: true\b/)).toEqual(["apps/web/lib/mergeQueue.ts"]);
  });

  it("D#483 S5-j2a2: the order check runs under the lease, its reasons are gathered before the stop, the merge call sits after both, and the caller wires it for every merge", () => {
    const src = readFileSync(path.join(REPO_ROOT, "packages/pipeline/src/build/mergeGate.ts"), "utf8");
    const fn = src.slice(src.indexOf("export async function runMergeGate("));
    const leased = fn.indexOf("async function runMergeGateLeased(");
    const confirm = fn.indexOf("await lease.confirm()");
    const call = fn.indexOf("await mergeOrderReasons(deps, input, headSha)");
    const stop = fn.indexOf("if (reasons.length > 0) {");
    expect(leased).toBeGreaterThan(0);
    expect(fn.indexOf("deps.acquireMergeLease()")).toBeLessThan(leased);
    expect(call).toBeGreaterThan(leased);
    expect(stop).toBeGreaterThan(call);
    expect(fn.indexOf("deps.github.mergePullRequest(")).toBeGreaterThan(stop);
    expect(fn.indexOf("enqueueIntoQueue(deps")).toBeGreaterThan(stop);
    // R-C35-5: the lease is renewed and re-confirmed after the stop and before both the enqueue and the merge call.
    expect(confirm).toBeGreaterThan(stop);
    expect(fn.indexOf("deps.github.mergePullRequest(")).toBeGreaterThan(confirm);
    expect(fn.indexOf("enqueueIntoQueue(deps")).toBeGreaterThan(confirm);
    expect(fn.match(/lease\.confirm\(\)/g)).toHaveLength(1);
    expect(fn.match(/await mergeOrderReasons\(/g)).toHaveLength(1);
    // The check is the port the caller hands in, never a call to the queue's `orderedStep` (which stops entries and renews slots).
    expect(src).not.toMatch(/orderedStep/);
    const run = readFileSync(path.join(REPO_ROOT, "packages/pipeline/src/review/mergeGateRun.ts"), "utf8");
    expect(run).toMatch(/\.\.\.createMergeOrder\(\{ pool, github: mergePort, runnerLocal, paired, attestation: go\?\.attestation \}\)/);
    expect(mentioning(/\bcreateMergeOrder\b/)).toEqual(["packages/pipeline/src/mergeQueue/mergeOrderCheck.ts", "packages/pipeline/src/review/mergeGateRun.ts"]);
    expect(mentioning(/\borderedStep\(/)).toEqual(["packages/pipeline/src/mergeQueue/orderedCheck.ts", "packages/pipeline/src/mergeQueue/tick.ts"]);
    // R-C34-F4: a pull request put in GitHub's merge queue keeps the lease (the one release stays in the finally), and the settle path frees it from the webhook.
    expect(fn.indexOf("lease?.holdForHostQueue")).toBeGreaterThan(fn.indexOf("runMergeGateLeased(deps, input, lease"));
    expect(mentioning(/\breleaseHostQueueLease\b/)).toEqual(["packages/pipeline/src/mergeQueue/events.ts", "packages/pipeline/src/mergeQueue/mergeLease.ts"]);
  });

  it("D#483 S5-j2c1: the go phase takes an order lease named for its order before anything is read, a hand-over keeps it, every other exit frees it, and only the lease module names the holder", () => {
    const src = readFileSync(path.join(REPO_ROOT, "packages/pipeline/src/build/mergeGate.ts"), "utf8");
    const fn = src.slice(src.indexOf("export async function runMergeGate("));
    const leased = fn.indexOf("async function runMergeGateLeased(");
    const keep = fn.indexOf('out.outcome === "merge_delegated" && lease?.heldUntilOrderEnds === true');
    const free = fn.indexOf("if (lease && !heldForHostQueue) await lease.release()");
    expect(fn.indexOf("deps.acquireMergeLease()")).toBeLessThan(leased);
    // The hand-over is decided from the gate's own outcome, after the leased run and before the one release in the finally.
    expect(keep).toBeGreaterThan(fn.indexOf("runMergeGateLeased(deps, input, lease"));
    expect(free).toBeGreaterThan(keep);
    expect(fn.match(/lease\.release\(\)/g)).toHaveLength(1);
    const run = readFileSync(path.join(REPO_ROOT, "packages/pipeline/src/review/mergeGateRun.ts"), "utf8");
    expect(run).toMatch(/kind: "order" as const, holder: orderHolder\(orderId\)/);
    expect(run).toMatch(/orderId !== undefined \? \{ heldUntilOrderEnds: true as const \}/);
    expect(mentioning(/\borderHolder\b/)).toEqual(["packages/pipeline/src/mergeQueue/mergeLease.ts", "packages/pipeline/src/review/mergeGateRun.ts"]);
    // The order's own ends free it where the order row changes (worker store), by the holder's shape alone.
    expect(readFileSync(path.join(REPO_ROOT, "packages/worker/src/runnerPlaneMerge.ts"), "utf8").match(/await freeOrderLeases\(/g)).toHaveLength(3);
    // An order that ended enqueued keeps its lease, and the one caller that turns it into the hold for the host's queue is the cloud's recordEnqueued.
    expect(readFileSync(path.join(REPO_ROOT, "packages/worker/src/runnerPlaneMerge.ts"), "utf8")).toMatch(/if \(to !== "enqueued" \|\| rows\[0\]!\.ordered_verdict === "none"\) await freeOrderLeases\(/);
    expect(mentioning(/\bconvertOrderLeaseToHostQueue\b/)).toEqual(["apps/web/lib/planeMerge.ts", "packages/pipeline/src/mergeQueue/mergeLease.ts", "packages/worker/src/runnerPlaneMerge.ts"]);
  });

  it("inside the gate, the author reasons are gathered before the stop, and both merge call sites sit after it", () => {
    const src = readFileSync(path.join(REPO_ROOT, "packages/pipeline/src/build/mergeGate.ts"), "utf8");
    const fn = src.slice(src.indexOf("export async function runMergeGate("));
    const author = fn.indexOf("authorReasons(deps");
    const stop = fn.indexOf("if (reasons.length > 0) {");
    expect(author).toBeGreaterThan(0);
    expect(stop).toBeGreaterThan(author);
    expect(fn.indexOf("deps.github.mergePullRequest(")).toBeGreaterThan(stop);
    expect(fn.indexOf("enqueueIntoQueue(deps")).toBeGreaterThan(stop);
    expect(fn.indexOf("input.mergeUnavailableReason")).toBeGreaterThan(stop);
  });
});
