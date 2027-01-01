/**
 * Record mode, in the test runner's main process: a signal to it alone does not reach the worker that runs the agents, so it is written down where the
 * agents' watch (packages/fx-runner/test/support/agentWatch.mjs) reads it.
 */
import { rmSync, writeFileSync } from "node:fs";

export default function setup(): () => void {
  const file = `/tmp/fx-rehearsal-stop-${process.getuid!()}-${process.pid}`;
  rmSync(file, { force: true });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.prependListener(signal, () => writeFileSync(file, signal));
  return () => rmSync(file, { force: true });
}
