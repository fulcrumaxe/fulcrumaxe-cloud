/**
 * A child process that stands in for the runner in the FA-12b2 real-bubblewrap suite: it runs the real supervisor for two installs, tells the test their scopes, and on SIGTERM runs the real graceful
 * shutdown. The test kills it outright (S-12) or asks it to stop (shutdown). esbuild bundles this file; argv[2] is the JSON of what the parent's probe found.
 */
import { randomUUID } from "node:crypto";
import { shutdownServices } from "../../src/daemon/appBackendLifecycle.js";
import type { ServiceLimits, ServiceRuntime, ServiceTools } from "../../src/sandbox/serviceSandbox.js";
import { superviseInstall } from "./supervisorLauncher.js";

interface Config {
  stateDir: string;
  tools: ServiceTools;
  runtime: ServiceRuntime;
  runtimeDir: string;
  disableUserns: boolean;
  limits: ServiceLimits;
  entryFile: string;
}
const config = JSON.parse(process.argv[2] as string) as Config;
const installs = [randomUUID(), randomUUID()].map((installId) => superviseInstall({ ...config, installId, secrets: [{ name: "SCENARIO", value: "idle" }], tag: "d" }));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

process.on("SIGTERM", () => {
  void shutdownServices(installs.map((i) => i.supervisor), { wait: (ms, signal) => new Promise((r) => (setTimeout(r, ms), signal.addEventListener("abort", () => r(), { once: true }))), flushReports: async () => undefined }).then((result) => {
    process.stdout.write(`${JSON.stringify({ shutdown: result })}\n`, () => process.exit(0));
  });
});
void (async () => {
  while (!installs.every((i) => i.reports.at(-1)?.state === "running")) await sleep(100);
  process.stdout.write(`${JSON.stringify({ ready: installs.map((i) => i.supervisor.unit()) })}\n`);
})();
