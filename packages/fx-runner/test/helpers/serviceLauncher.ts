/**
 * Test-only stand-in for the FA-12b supervisor: the least that starts one install through the REAL launch path (`serviceLaunch`: systemd-run scope, env -u, prlimit, bubblewrap, Node 22,
 * the service seccomp filter). It is bundled by esbuild (serviceRig.ts) and the bundle is what the tests call. It restarts nothing, drains nothing past a bounded tail and applies no
 * policy; those are the real supervisor's.
 *
 * Descriptor layout, as the design fixes it: 0 /dev/null, 1 and 2 pipes, 3 the runner-owned listening socket, 4 the seccomp filter (read by bubblewrap).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, closeSync, copyFileSync, linkSync, mkdirSync, mkdtempSync, openSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { serviceDirs, serviceEnv, serviceLaunch, serviceUnit, type ServiceLimits, type ServiceRuntime, type ServiceSecret, type ServiceStartJob, type ServiceTools } from "../../src/sandbox/serviceSandbox.js";
import { serviceFilter } from "../../src/sandbox/serviceSeccomp.js";

export { serviceEnv };

export interface StartInput {
  stateDir: string;
  tools: ServiceTools;
  runtime: ServiceRuntime;
  runtimeDir: string;
  disableUserns: boolean;
  installId: string;
  generation: number;
  limits: ServiceLimits;
  entryFile: string;
  secrets: readonly ServiceSecret[];
  /** The socket families the filter allows; default AF_UNIX only (the mutation tests widen it). */
  families?: readonly number[];
  tag: string;
  /** FA-13d: the snapshot directory to bind read-only, and the issuer the service is told. */
  jwks?: { dir: string; issuer: string };
}

export interface Started {
  child: ChildProcess;
  unit: string;
  socketPath: string;
  args: string[];
  stdout(): string;
  stderr(): string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

let counter = 0;

export function jobFor(input: Pick<StartInput, "installId" | "generation" | "limits" | "secrets">, entry: string): ServiceStartJob {
  const id = input.installId;
  return {
    v: 1, job_id: id, runner_id: id, install_id: id, generation: input.generation, origin: "marketplace", requires_engine: "any", issued_at: "2000-01-01T00:00:00.000Z", expires_at: "2000-01-01T00:10:00.000Z",
    kind: "app_backend_start", runtime: "node22", entry, limits: input.limits, egress_hosts: [], egress_from_secret: [], secret_names: input.secrets.map((s) => s.name),
    files: [{ path: entry, sha256: "0".repeat(64), size: 1 }],
  };
}

export async function startInstall(input: StartInput): Promise<Started> {
  const entry = "server-dist/index.cjs";
  const job = jobFor(input, entry);
  const { bundleDir, dataDir } = serviceDirs(input.stateDir, job);
  const base = path.dirname(dataDir);
  const runDir = path.join(base, "run");
  for (const dir of [base, dataDir, path.join(bundleDir, "server-dist"), runDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  rmSync(path.join(bundleDir, entry), { force: true });
  copyFileSync(input.entryFile, path.join(bundleDir, entry));
  chmodSync(path.join(bundleDir, entry), 0o444);
  // The runner owns the listening socket; the service inherits it as descriptor 3 and never sees a path.
  const socketPath = path.join(runDir, "app.sock");
  for (const stale of [socketPath, path.join(runDir, "app.conn")]) rmSync(stale, { force: true });
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => (server.once("error", reject), server.listen(socketPath, resolve)));
  const listenFd = (server as unknown as { _handle: { fd: number } })._handle.fd;
  const filter = serviceFilter(os.arch(), input.families);
  if (filter === undefined) throw new Error("no filter for this architecture");
  const scratch = mkdtempSync(path.join(os.tmpdir(), "fxsvc-filter-"));
  const filterFile = path.join(scratch, "filter.bpf");
  writeFileSync(filterFile, filter, { mode: 0o600 });
  const filterFd = openSync(filterFile, "r");
  unlinkSync(filterFile);
  rmSync(scratch, { recursive: true, force: true });
  const unit = serviceUnit(input.installId, input.tag, ++counter);
  const launch = serviceLaunch({ tools: input.tools, runtime: input.runtime, stateDir: input.stateDir, job, unit, runtimeDir: input.runtimeDir, secrets: input.secrets, seccompFd: 4, disableUserns: input.disableUserns, ...(input.jwks === undefined ? {} : { jwks: input.jwks }) });
  const child = spawn(launch.command, launch.args, { env: launch.env, shell: false, stdio: ["ignore", "pipe", "pipe", listenFd, filterFd] });
  closeSync(filterFd);
  let out = "";
  let err = "";
  // The runner closes its own copy of the listening socket, as the design says; closing a bound Node server unlinks its path, so the path the tests connect to is a second name of the same socket.
  const connectPath = path.join(runDir, "app.conn");
  linkSync(socketPath, connectPath);
  server.close();
  child.stdout?.on("data", (chunk: Buffer) => void (out = (out + chunk.toString("utf8")).slice(-65_536)));
  child.stderr?.on("data", (chunk: Buffer) => void (err = (err + chunk.toString("utf8")).slice(-65_536)));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  return { child, unit, socketPath: connectPath, args: launch.args, stdout: () => out, stderr: () => err, exited };
}
