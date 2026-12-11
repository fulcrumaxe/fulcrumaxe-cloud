import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { VitestTestRunner } from "vitest/runners";
import { inject, type File } from "vitest";
import { recordFor, skipReasonOf, skippedTests, type TaskLike } from "./helpers/realTier.js";

/**
 * Worker side of the skip record (see helpers/realTier.ts and realTierGlobal.ts): the vitest runner for this package. It is the same runner vitest uses, plus two things:
 * it collects the skip reasons the probes print on the console, and when the file is done (`onAfterRunFiles`) it writes which of the file's tests were skipped.
 *
 * Why a runner and not a setup file: a file whose tests are ALL skipped (the usual case, `describe.skipIf(!usable)` around everything) never runs its hooks, so an `afterAll`
 * in a setup file sees only the half-skipped files. `onAfterRunFiles` is called with every file, run or not. Why not a reporter: one named in this package's config is
 * ignored when the root workspace runs the package.
 */
const reasons: string[] = [];
for (const method of ["info", "log", "warn"] as const) {
  const original = console[method].bind(console);
  console[method] = (...args: unknown[]): void => {
    const reason = typeof args[0] === "string" ? skipReasonOf(args[0]) : undefined;
    if (reason !== undefined) reasons.push(reason);
    original(...args);
  };
}

export default class RealTierRunner extends VitestTestRunner {
  override onAfterRunFiles(files?: File[]): void {
    super.onAfterRunFiles();
    const dir = inject("fxRealTierDir") as string | undefined;
    const printed = reasons.splice(0);
    if (dir === undefined) return;
    const root = path.resolve(import.meta.dirname, "..");
    for (const task of files ?? []) {
      const tests = skippedTests(task as unknown as TaskLike);
      if (tests.length === 0) continue;
      const file = path.relative(root, task.filepath).split(path.sep).join("/");
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, `${file.replace(/[^A-Za-z0-9._-]/g, "_")}.json`), JSON.stringify(recordFor(file, tests, printed)));
    }
  }
}
