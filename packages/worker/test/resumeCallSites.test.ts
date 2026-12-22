import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * D#600 CX-7 (R-600-1): no fix round resumes the build's session. This pins who still calls `resumeAgentRun`, so a new caller cannot slip in unnoticed:
 *   - checkFix.ts, the fix round after a failed approved check: it needs the failed run's own kept workspace, which a fresh session cannot recover (named exception);
 *   - fixLoop.ts, the inline dispatch of `recordReviewVerdict`: production runs it only in `deferred` mode, so it is unreachable there (named exception);
 *   - continuation.ts, the continuation after a limit: its own fresh-plus-checkpoint path (E4), not a fix round;
 *   - worker starter.ts, the followed launch: that same continuation resume with a follower started for it, not a fix round.
 * The bare name is matched (a resume is also passed by reference), and who may use the followed forms is pinned too.
 */
const ROOT = join(__dirname, "../../..");
const SKIP = new Set(["node_modules", ".next", "dist", "_generated", "test", "tests", "archive"]);

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) sources(full, out);
    else if (/\.(ts|tsx|mjs)$/.test(name) && !/\.test\./.test(name)) out.push(full);
  }
  return out;
}
const files = [...sources(join(ROOT, "packages")), ...sources(join(ROOT, "apps"))];
const text = (p: string): string => readFileSync(join(ROOT, p), "utf8");
const code = (src: string): string => src.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
const rel = (f: string): string => relative(ROOT, f);
/** The code lines that are neither an import nor a re-export. */
const uses = (src: string): string => code(src).split("\n").filter((l) => !/^\s*(import\b|export\s*(\*|\{)[^;]*\bfrom\b)/.test(l)).join("\n");

describe("who resumes a session (D#600 CX-7)", () => {
  it("names resumeAgentRun only in the fix loop's inline mode, the continuation, the followed launch and the web wiring of the check fix round", () => {
    const callers = files.filter((f) => /\bresumeAgentRun\b/.test(uses(readFileSync(f, "utf8")))).map(rel).sort();
    expect(callers).toEqual([
      "apps/web/lib/advanceReview.ts", // web wiring of the check fix round
      "packages/pipeline/src/build/continuation.ts", // continuation after a limit (the default when no launch is passed)
      "packages/pipeline/src/build/fixLoop.ts", // inline dispatch, unreachable in production
      "packages/pipeline/src/build/resumeAgentRun.ts", // the definition
      "packages/worker/src/starter.ts", // the followed launch, the same continuation resume with a follower started for it; not a fix round
    ]);
  });

  it("uses the followed start and resume only where a run is continued, retried or check-fixed", () => {
    const users = files.filter((f) => /\b(followedResume|createRunLaunch)\b/.test(uses(readFileSync(f, "utf8")))).map(rel).sort();
    expect(users).toEqual([
      "packages/worker/src/advance.ts", // the check fix round's resume, followed
      "packages/worker/src/advanceContinue.ts", // automatic continuation after a limit
      "packages/worker/src/continueAction.ts", // a person's Continue
      "packages/worker/src/retry.ts", // a person's Retry: the start only (below)
      "packages/worker/src/starter.ts", // the definitions
    ]);
    expect(code(text("packages/worker/src/retry.ts")).match(/createRunLaunch\([^)]*\)\.\w+/g)).toEqual(["createRunLaunch(deps.follow).start"]);
  });

  it("in the worker, only the check fix round uses the review port's resume; the review fix start never does", () => {
    const users = files.filter((f) => rel(f).startsWith("packages/worker/src/") && /\b(review\.resume|deps\.resume|gatedResume)\b/.test(code(readFileSync(f, "utf8")))).map(rel).sort();
    expect(users).toEqual(["packages/worker/src/advance.ts", "packages/worker/src/checkFix.ts"]);
    const advance = code(text("packages/worker/src/advance.ts"));
    // advance.ts hands the port to the check fix round at one call site (followed when a follower is wired, hence the name twice), and nowhere else.
    expect(advance.match(/review\.resume/g)).toHaveLength(2);
    expect(advance).toMatch(/startCheckFixRound\(\{[^}]*resume: gatedResume\(deps\.follow \? followedResume\(deps\.follow, review\.resume\) : review\.resume\)/);
    const start = advance.slice(advance.indexOf("async function startFix("), advance.indexOf("async function advanceLightSpec("));
    expect(start).not.toMatch(/\bresume\b\s*\(/);
    expect(start).not.toMatch(/gatedResume|followedResume|createRunLaunch/);
    expect(start).toContain("starter!.start(");
  });
});
