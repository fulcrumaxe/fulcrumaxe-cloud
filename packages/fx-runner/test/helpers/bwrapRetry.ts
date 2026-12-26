/**
 * For a test that starts bubblewrap itself: the same one retry the runner gives a mount that goes away under `--ro-bind / /` (`mountRetry.ts`), so a
 * short-lived mount of a container runtime on the machine does not fail a suite. Same arguments both times, and only when the command did not start.
 */
import type { SpawnSyncReturns } from "node:child_process";
import { STARTED_MARK, vanishedMount, withStartMark } from "../../src/sandbox/mountRetry.js";

/** `run` starts bubblewrap with the arguments it is given; it is called again for the retry, so it opens its own descriptors. `harmless`: run as it is, without the mark. */
export function retryingSync(args: readonly string[], run: (args: string[]) => SpawnSyncReturns<string>, harmless = false): SpawnSyncReturns<string> {
  const marked = harmless ? [...args] : withStartMark(args);
  const first = run(marked);
  const didNotStart = (harmless || marked.length > args.length) && first.status !== null && first.status !== 0 && (first.stdout ?? "") === "" && vanishedMount(args, first.stderr ?? "") !== undefined;
  const out = didNotStart ? run(marked) : first;
  return typeof out.stderr === "string" ? { ...out, stderr: out.stderr.replace(`${STARTED_MARK}\n`, "") } : out;
}
