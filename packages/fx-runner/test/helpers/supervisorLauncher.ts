/**
 * Test-side entry for the FA-12b1 real-bubblewrap suite: prepares an install's directories the way the later bundle fetch will (a bundle holding the one entry file, a data directory) and starts the
 * REAL supervisor with the real ports. Only the waiting is scaled (waits of two seconds and more run `scale` times faster), so a test sees the restart delays and the grace periods without
 * spending them. esbuild bundles this file; the bundle is what the tests call.
 */
import { chmodSync, copyFileSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import type { AppBackendStateReport } from "@fulcrumaxe/runner-protocol";
import { createServiceSupervisor, type ServiceSupervisor, type SupervisorInput } from "../../src/daemon/appBackendSupervisor.js";
import { realSupervisorPorts } from "../../src/daemon/appBackendSpawn.js";
import { serviceDirs, type ServiceLimits, type ServiceRuntime, type ServiceTools } from "../../src/sandbox/serviceSandbox.js";
import { jobFor } from "./serviceLauncher.js";
import type { GitCapture } from "../../src/daemon/git.js";
import { execFile } from "node:child_process";

export interface Running {
  supervisor: ServiceSupervisor;
  reports: AppBackendStateReport[];
  said: string[];
  dataDir: string;
  /** Every disk scan the supervisor started, in order (a poll of the data directory under a frozen scope), so a test can count polls instead of timing them. */
  /** How many times the supervisor launched the service. Counted at the launch itself: the `starting` reports cannot count it, because a report equal to the one before it is dropped, so a start that dies before it ever reads `running` leaves no second `starting`. */
  launches: { count: number };
  scans: Array<{ startedAt: number; endedAt?: number; blind?: boolean }>;
}

const capture: GitCapture = (command, args, env, timeoutMs) =>
  new Promise((resolve) => execFile(command, [...args], { env, timeout: timeoutMs }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : typeof error.code === "number" ? error.code : null, stdout, stderr, timedOut: false })));

export interface Options {
  stateDir: string;
  tools: ServiceTools;
  runtime: ServiceRuntime;
  runtimeDir: string;
  disableUserns: boolean;
  installId: string;
  limits: ServiceLimits;
  entryFile: string;
  secrets: Array<{ name: string; value: string }>;
  tag: string;
  scale?: number;
  timing?: SupervisorInput["timing"];
}

export function superviseInstall(options: Options): Running {
  const entry = "server-dist/index.cjs";
  const job = jobFor({ installId: options.installId, generation: 1, limits: options.limits, secrets: options.secrets }, entry);
  const { bundleDir, dataDir } = serviceDirs(options.stateDir, job);
  for (const dir of [path.dirname(dataDir), dataDir, path.join(bundleDir, "server-dist")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  rmSync(path.join(bundleDir, entry), { force: true });
  copyFileSync(options.entryFile, path.join(bundleDir, entry));
  chmodSync(path.join(bundleDir, entry), 0o444);
  const reports: AppBackendStateReport[] = [];
  const said: string[] = [];
  const ports = realSupervisorPorts({ systemctl: options.tools.systemctl, runtimeDir: options.runtimeDir, capture, uid: process.getuid?.() }, (line) => void said.push(line), options.stateDir);
  const scale = options.scale ?? 1;
  const wait = ports.wait;
  ports.wait = (ms, signal) => wait(ms >= 2000 ? ms / scale : ms, signal);
  const launches = { count: 0 };
  const start = ports.start.bind(ports);
  ports.start = (...args) => {
    launches.count++;
    return start(...args);
  };
  const scans: Running["scans"] = [];
  const scanFrozen = ports.scope.scanFrozen.bind(ports.scope);
  ports.scope.scanFrozen = async (unit, deadlineMs, scan) => {
    const entry: Running["scans"][number] = { startedAt: Date.now() };
    scans.push(entry);
    const out = await scanFrozen(unit, deadlineMs, scan);
    entry.endedAt = Date.now();
    entry.blind = out.blind;
    return out;
  };
  const supervisor = createServiceSupervisor(
    { job, stateDir: options.stateDir, tools: options.tools, runtime: options.runtime, runtimeDir: options.runtimeDir, disableUserns: options.disableUserns, secrets: options.secrets, tag: options.tag, timing: options.timing, report: (r) => void reports.push(r) },
    ports,
  );
  return { supervisor, reports, said, dataDir, scans, launches };
}
