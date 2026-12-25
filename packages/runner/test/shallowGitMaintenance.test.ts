import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { CLONE_PINNED_SCRIPT, CLONE_SCRIPT, MAX_CLONE_KB } from "../src/repoClone.js";

/**
 * Git starts maintenance in the background after a fetch; it rewrites `.git/shallow` and fails the next fetch that deepens the checkout. So every shallow
 * clone and fetch in product source turns it off, and this scan fails when a new one does not.
 */
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SHALLOW = /--depth(?![a-z-])|--unshallow|--deepen|--shallow-since|--shallow-exclude/;
const OFF = /GIT_NO_MAINTENANCE|maintenance\.auto=false/;
/** A line with a shallow flag and no switch of its own, each with why it needs none. `has` is part of that line. */
const COVERED: ReadonlyArray<{ file: string; has: string; why: string }> = [
  { file: "packages/runner/src/repoClone.ts", has: "get --deepen=", why: "`get` fetches through `pull`, which has the switch" },
  { file: "packages/runner/src/repoClone.ts", has: "get --unshallow", why: "`get` fetches through `pull`, which has the switch" },
  { file: "packages/pipeline/src/advance/build.ts", has: "git fetch --depth 1 origin ${paired.sha}", why: "an agent's command in a sandbox clone, whose config has the switch" },
];

function sources(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) return /^(node_modules|test|tests|e2e|dist|\.next|_generated)$/.test(e.name) ? [] : sources(rel);
    // verifyServerScript.ts is a generated bundle.
    return /\.(ts|tsx|mjs|js)$/.test(e.name) && !/\.(test|spec)\./.test(e.name) && e.name !== "verifyServerScript.ts" ? [rel] : [];
  });
}

/** Lines of code (not comments) that ask git for a shallow or deepening transfer. */
const shallowLines = (): { file: string; line: string; at: number }[] =>
  [...sources("packages"), ...sources("apps")].flatMap((file) =>
    readFileSync(path.join(ROOT, file), "utf8")
      .split("\n")
      .map((line, i) => ({ file, line, at: i + 1 }))
      .filter(({ line }) => SHALLOW.test(line) && !/^\s*(\/\/|\*|\/\*)/.test(line) && /\b(git|get)\b/.test(line)),
  );

const base = mkdtempSync(path.join(tmpdir(), "fx-nomaint-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const git = (dir: string, ...args: string[]): string => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

describe("shallow clones and fetches start no background maintenance", () => {
  it("every shallow clone or fetch in product source turns it off, or is listed with why it need not", () => {
    const lines = shallowLines();
    // The scan reads what it is meant to read.
    for (const file of ["packages/runner/src/repoClone.ts", "packages/fx-runner/src/engineHost/checkoutOrigin.ts"]) expect(lines.map((l) => l.file)).toContain(file);
    const bare = lines.filter((l) => !OFF.test(l.line) && !COVERED.some((c) => c.file === l.file && l.line.includes(c.has)));
    expect(bare.map((l) => `${l.file}:${l.at}`)).toEqual([]);
    for (const c of COVERED) expect(lines.some((l) => l.file === c.file && l.line.includes(c.has)), `${c.file}: ${c.has} (${c.why}) is gone`).toBe(true);
  });

  it.each([
    ["the clone", CLONE_SCRIPT, false],
    ["the pinned clone", CLONE_PINNED_SCRIPT, true],
  ])("%s keeps the switch in the checkout's own config", (_name, script, pinned) => {
    const up = mkdtempSync(path.join(base, "up-"));
    git(up, "init", "--quiet");
    git(up, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "--allow-empty", "-m", "one");
    git(up, "config", "uploadpack.allowAnySHA1InWant", "true");
    const dir = path.join(mkdtempSync(path.join(base, "w-")), "repo");
    const sha = pinned ? [git(up, "rev-parse", "HEAD")] : [];
    const out = spawnSync("sh", ["-c", script, "fx-clone", `file://${up}`, dir, String(MAX_CLONE_KB), ...sha], { encoding: "utf8" });
    expect(out.status, out.stderr).toBe(0);
    expect([git(dir, "config", "--local", "--get", "maintenance.auto"), git(dir, "config", "--local", "--get", "gc.auto")]).toEqual(["false", "0"]);
    expect(git(dir, "rev-parse", "--is-shallow-repository")).toBe("true");
  });
});
