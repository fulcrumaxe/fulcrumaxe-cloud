import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { VitestTestRunner } from "vitest/runners";
import { inject, type File } from "vitest";
import { recordFor, skipReasonOf, skippedTests, type TaskLike } from "./helpers/realTier.js";
import { SANDBOX_NIXSTORE_TESTS, SANDBOX_NOROOT_FILES, SANDBOX_NOROOT_TESTS, SANDBOX_PIDNS_TESTS, SANDBOX_SOCKET_FILES, SANDBOX_SOCKET_TESTS } from "./helpers/sandboxSocketFiles.js";
import { NIX_STORE_SKIP_REASON, PID_NAMESPACE_SKIP_REASON, ROOT_HIDDEN_SKIP_REASON, UNIX_SOCKETS_SKIP_REASON, groupIsInitHere, nixStoreUnusableHere, rootHiddenHere, socketsRefusedHere } from "./helpers/needsHostSockets.js";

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

/** Marks a task and everything under it skipped, so its hooks never run and the skip record counts every test. */
interface Node { mode: string; type?: string; name?: string; filepath?: string; tasks?: Node[] }
function skipTree(task: Node): void {
  task.mode = "skip";
  for (const child of task.tasks ?? []) skipTree(child);
}

/** Skips the tests of the file whose full name (suite names and test name joined with " > ") is in `names`; true when at least one was found. */
function skipNamed(task: Node, names: readonly string[], prefix: readonly string[] = []): boolean {
  if (task.type === "test") {
    if (!names.includes([...prefix, task.name ?? ""].join(" > ")) && !names.includes(task.name ?? "")) return false;
    task.mode = "skip";
    return true;
  }
  const own = task.type === "suite" && task.name !== undefined && task.filepath === undefined ? [task.name] : [];
  let found = false;
  for (const child of task.tasks ?? []) found = skipNamed(child, names, [...prefix, ...own]) || found;
  return found;
}

export default class RealTierRunner extends VitestTestRunner {
  /** A file listed in `helpers/sandboxSocketFiles.ts` is skipped whole where the sandbox refuses sockets (`needsHostSockets.ts`), with the reason printed once. */
  override onBeforeRunSuite(suite: Parameters<VitestTestRunner["onBeforeRunSuite"]>[0]): Promise<void> {
    const file = suite as unknown as Node;
    if (file.filepath !== undefined) {
      const rel = path.relative(path.resolve(import.meta.dirname, ".."), file.filepath).split(path.sep).join("/");
      const groups = [
        { on: socketsRefusedHere, files: SANDBOX_SOCKET_FILES, tests: SANDBOX_SOCKET_TESTS, reason: UNIX_SOCKETS_SKIP_REASON },
        { on: rootHiddenHere, files: SANDBOX_NOROOT_FILES, tests: SANDBOX_NOROOT_TESTS, reason: ROOT_HIDDEN_SKIP_REASON },
        { on: groupIsInitHere, files: [] as readonly string[], tests: SANDBOX_PIDNS_TESTS, reason: PID_NAMESPACE_SKIP_REASON },
        { on: nixStoreUnusableHere, files: [] as readonly string[], tests: SANDBOX_NIXSTORE_TESTS, reason: NIX_STORE_SKIP_REASON },
      ];
      for (const group of groups) {
        if (!group.on) continue;
        const named = group.tests[rel];
        if (group.files.includes(rel)) {
          console.info(`[skip] ${group.reason}`);
          skipTree(file);
        } else if (named !== undefined && skipNamed(file, named)) {
          console.info(`[skip] ${group.reason}`);
        }
      }
    }
    return super.onBeforeRunSuite(suite);
  }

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
