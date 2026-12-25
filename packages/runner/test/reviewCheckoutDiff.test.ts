import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CLONE_EXIT_NO_DIFF, CLONE_EXIT_TOO_LARGE, CLONE_SCRIPT, CloneError, MAX_CLONE_KB, REVIEW_CHECKOUT_SCRIPT, buildReviewCheckoutCommand } from "../src/repoClone.js";

/**
 * A reviewer sees a change with `git diff origin/<base>...<sha>`. These run the real scripts with real git over a repository whose default branch has
 * moved on and which holds a stacked change, cloned the way the sandbox clones it (one commit of the default branch).
 */
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };

describe("the reviewer's checkout can show the change", () => {
  const root = mkdtempSync(path.join(tmpdir(), "fx-review-diff-"));
  const src = path.join(root, "src");
  const url = `file://${src}`;
  const git = (...args: string[]) => execFileSync("git", ["-C", src, ...args], { env, encoding: "utf8" }).trim();
  const commit = (file: string) => {
    writeFileSync(path.join(src, file), `${file}\n`);
    git("add", "-A");
    git("commit", "-qm", file);
    return git("rev-parse", "HEAD");
  };
  const heads: Record<string, string> = {};
  let n = 0;

  beforeAll(() => {
    execFileSync("git", ["init", "-q", "-b", "main", src], { env });
    git("config", "uploadpack.allowAnySHA1InWant", "true");
    commit("m1");
    commit("fork");
    git("checkout", "-qb", "parent");
    commit("parent-change");
    git("checkout", "-qb", "child");
    heads.child = commit("child-change");
    git("checkout", "-q", "main");
    // Far enough past the fork point that the first deepening step does not reach it.
    for (let i = 0; i < 60; i++) commit(`later${i}`);
    heads.main = git("rev-parse", "HEAD");
    git("checkout", "-qb", "feature");
    heads.feature = commit("feature-change");
    git("checkout", "-q", "main");
    commit("after-feature");
    git("checkout", "-qb", "old", "parent");
    heads.old = heads.child!;
    git("checkout", "-q", "main");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const sandboxClone = () => {
    const dir = path.join(root, `work${n++}`);
    execFileSync("sh", ["-c", CLONE_SCRIPT, "fx-clone", url, dir, String(MAX_CLONE_KB)], { env });
    return dir;
  };
  const checkout = (dir: string, sha: string, base: string, maxKb = MAX_CLONE_KB) =>
    spawnSync("sh", ["-c", REVIEW_CHECKOUT_SCRIPT, "fx-checkout", url, dir, String(maxKb), sha], { env: { ...env, FX_REVIEW_BASE: base }, encoding: "utf8", timeout: 60_000 });
  const shown = (dir: string, base: string, sha: string) =>
    execFileSync("git", ["-C", dir, "diff", "--no-ext-diff", "--name-only", `origin/${base}...${sha}`], { env, encoding: "utf8" }).split("\n").filter(Boolean);

  it("a default branch that moved past the fork point: without the platform's fetch there is no merge base, with it the diff is the change", () => {
    const bare = sandboxClone();
    execFileSync("git", ["-C", bare, "fetch", "-q", url, heads.child!], { env });
    expect(spawnSync("git", ["-C", bare, "diff", `origin/main...${heads.child}`], { env, encoding: "utf8" }).stderr).toContain("no merge base");

    const dir = sandboxClone();
    const done = checkout(dir, heads.child!, "main");
    expect(done.status, done.stderr).toBe(0);
    expect(shown(dir, "main", heads.child!)).toEqual(["child-change", "parent-change"]);
  });

  // Maintenance started by one fetch runs on in the background and rewrites `.git/shallow` under the next one, which then fails.
  it("no fetch of the checkout starts git's automatic maintenance, even where every task is due", () => {
    const eager = path.join(root, "eager.gitconfig");
    writeFileSync(eager, ["geometric-repack", "pack-refs", "commit-graph", "reflog-expire"].map((task) => `[maintenance "${task}"]\n\tauto = -1\n`).join(""));
    const dir = sandboxClone();
    const trace = path.join(root, "trace");
    const done = spawnSync("sh", ["-c", REVIEW_CHECKOUT_SCRIPT, "fx-checkout", url, dir, String(MAX_CLONE_KB), heads.child!], { env: { ...env, FX_REVIEW_BASE: "main", GIT_CONFIG_GLOBAL: eager, GIT_TRACE: trace }, encoding: "utf8", timeout: 60_000 });
    expect(done.status, done.stderr).toBe(0);
    const ran = readFileSync(trace, "utf8");
    expect(ran).toContain("--deepen");
    expect(ran).not.toMatch(/git (maintenance|gc|repack)\b/);
  });

  it("a stacked change is compared with its parent branch, which the clone did not hold", () => {
    const dir = sandboxClone();
    expect(checkout(dir, heads.child!, "parent").status).toBe(0);
    expect(shown(dir, "parent", heads.child!)).toEqual(["child-change"]);
  });

  it("no base branch given: no start, never a comparison with the default branch", () => {
    expect(checkout(sandboxClone(), heads.feature!, "").status).toBe(CLONE_EXIT_NO_DIFF);
    const dir = sandboxClone();
    expect(checkout(dir, heads.feature!, "main").status).toBe(0);
    expect(shown(dir, "main", heads.feature!)).toEqual(["feature-change"]);
  });

  it("ends with its own exit code, never a start, where there is nothing to show: an empty diff, a base that is not there, a history over the limit", () => {
    const same = checkout(sandboxClone(), heads.main!, "main");
    expect([same.status, same.stderr]).toEqual([CLONE_EXIT_NO_DIFF, expect.stringContaining("review checkout: nothing differs from the base branch")]);
    const gone = checkout(sandboxClone(), heads.child!, "no-such-branch");
    expect([gone.status, gone.stderr]).toEqual([CLONE_EXIT_NO_DIFF, expect.stringContaining("review checkout: fetch of the base branch failed (first fetch, git exit 128)")]);
    expect(checkout(sandboxClone(), heads.child!, "main", 1).status).toBe(CLONE_EXIT_TOO_LARGE);
  });

  it("the command carries the base branch in its own environment, and refuses a name that is not one", () => {
    const target = { owner: "acme", name: "widgets", reviewAt: "a".repeat(40) };
    expect(buildReviewCheckoutCommand({ ...target, reviewBase: "fx/issue-7" }, "/w").env).toEqual({ FX_REVIEW_BASE: "fx/issue-7" });
    // Left empty: there is no command. (The type does not let the field be left out.)
    for (const reviewBase of ["","-x", "a b", "a..b", "a:b", "a*", "x/"]) expect(() => buildReviewCheckoutCommand({ ...target, reviewBase }, "/w"), reviewBase).toThrow(CloneError);
  });

  it("a review with no head commit is refused with the reason the card can say, whether or not a base came with it", () => {
    for (const reviewBase of ["", "main"]) {
      expect(() => buildReviewCheckoutCommand({ owner: "acme", name: "widgets", reviewAt: "", reviewBase }, "/w"), reviewBase).toThrow(
        expect.objectContaining({ name: "CloneError", reason: "review_diff_unavailable" }),
      );
    }
  });
});
