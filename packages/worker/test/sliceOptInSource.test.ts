import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.join(__dirname, "..", "..", "..");
const SKIP = new Set(["node_modules", ".next", "dist", "_generated", "public", "test", "e2e", "archive"]);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|mjs|js)$/.test(name) && !/\.test\./.test(name)) out.push(path.relative(ROOT, full));
  }
  return out;
}

/**
 * D#2 RLR-5: a run is read by a slice follower only if something starts one, and the sandbox target hands a run over only when the run says `slice: true`. That is
 * safe by construction when the only code that sets it is the starter's file, where every setting hands the run to the follower, and the one copy of the flag from the
 * start input to the run. The reverse holds too: a followed run is always sliced, so no run depends on the invocation that started it. A new caller fails here.
 */
describe("who may set the slice opt-in", () => {
  it("only the starter's file sets it, and startAgentRun carries it through", () => {
    const sets = [...walk(path.join(ROOT, "packages")), ...walk(path.join(ROOT, "apps"))].filter((f) => /\bslice:\s*true\b/.test(readFileSync(path.join(ROOT, f), "utf8")));
    expect(sets.sort()).toEqual(["packages/runner/src/startAgentRun.ts", "packages/worker/src/starter.ts"]);
  });

  it("every place the starter's file sets it hands the running run to the follower, and a follower that cannot start stops the run", () => {
    const src = readFileSync(path.join(ROOT, "packages/worker/src/starter.ts"), "utf8");
    const sets = [...src.matchAll(/\bslice:\s*true\b/g)].map((m) => m.index!);
    expect(sets).toHaveLength(3); // a followed resume, the launch's start, the run starter
    for (const [i, at] of sets.entries()) expect(src.slice(at, sets[i + 1] ?? src.length), `opt-in ${i}`).toContain("await followRun(");
    expect(src.slice(src.indexOf("async function followRun("))).toMatch(/await deps\.follow\([\s\S]*catch \(err\)[\s\S]*cancel\(buildExecutionRun/);
  });

  /**
   * The other half: whoever starts or resumes a run in the worker does it through the followed forms, and the composition gives each of them the follower. The
   * survey start is left as it is: it queues for a person's own runner (`expectedExecutionMode: "runner_local"`), which the cloud reads nothing of.
   */
  it("no production module of the worker continues a run without a launch", () => {
    const calls = walk(path.join(ROOT, "packages/worker/src")).flatMap((f) =>
      readFileSync(path.join(ROOT, f), "utf8")
        .split("\n")
        .filter((l) => /\b(continueAfterLimit|continueWorkItem)\b/.test(l) && !/^\s*(\/\/|\*|\/\*|import\b)/.test(l) && !/typeof continueAfterLimit\b/.test(l))
        .map((line) => ({ f, line })),
    );
    expect(calls.map((c) => c.f).sort()).toEqual(["packages/worker/src/advanceContinue.ts", "packages/worker/src/continueAction.ts"]);
    for (const c of calls) expect(c.line, c.f).toContain("launch: createRunLaunch(deps.follow)");
  });

  it("no production module of the worker starts or resumes a run unfollowed", () => {
    const bare = walk(path.join(ROOT, "packages/worker/src")).filter((f) => /\b(startAgentRun|resumeAgentRun)\(/.test(readFileSync(path.join(ROOT, f), "utf8")));
    expect(bare.sort()).toEqual(["packages/worker/src/starter.ts", "packages/worker/src/surveyStart.ts"]);
    const root = readFileSync(path.join(ROOT, "packages/worker/src/compositionRoot.ts"), "utf8");
    for (const module of ["createRetryModule(", "createAdvanceModule(", "createContinueModule("]) {
      const line = root.split("\n").find((l) => l.includes(`= ${module}`));
      expect(line, module).toContain("follow: options.ports.follow ?? null");
    }
  });
});
