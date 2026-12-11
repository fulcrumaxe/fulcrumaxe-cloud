import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { buildSync } from "esbuild";
import type { GitCapture } from "../../src/daemon/git.js";
import { probeServiceLimits, type ServiceLimitProbe } from "../../src/sandbox/serviceProbe.js";
import { type ServiceLimits, type ServiceRuntime } from "../../src/sandbox/serviceSandbox.js";
import { pidsIn, readCgroupFile } from "./cgroupRead.js";
import { bwrapCanCreateNamespaces, insideRunnerJob, unusableBwrap } from "./bwrapProbe.js";
import type { StartInput, Started } from "./serviceLauncher.js";

/**
 * The shared rig of the FA-12 real-bubblewrap suites: real bubblewrap, a real systemd user scope, the real service filter and a real Node 22. The launcher stand-in and the hostile app are bundled
 * by esbuild (as test/engineSession/standardTier.real.test.ts bundles the runner) and the bundles are what run. Nothing here is a stub of the sandbox.
 */
const BWRAP = ["/run/current-system/sw/bin/bwrap", "/usr/bin/bwrap", "/bin/bwrap"].find((candidate) => existsSync(candidate));
const SEARCH = "/run/current-system/sw/bin:/usr/bin:/bin";
export const capture: GitCapture = (command, args, env, timeoutMs) =>
  new Promise((resolve) => execFile(command, [...args], { env, timeout: timeoutMs }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : typeof error.code === "number" ? error.code : null, stdout, stderr, timedOut: false })));

/** Plain Node 22 directories on this machine: the store's, where there is one, plus the version manager's and the usual ones. */
function node22Dirs(): string[] {
  const dirs: string[] = [];
  try {
    for (const name of readdirSync("/nix/store")) if (/^[0-9a-z]{32}-nodejs-22\.[\d.]+$/.test(name)) dirs.push(`/nix/store/${name}/bin`);
  } catch {
    // no store here
  }
  return dirs;
}

const XDG = process.env["XDG_RUNTIME_DIR"];
export const limitsProbe: ServiceLimitProbe | undefined =
  BWRAP !== undefined && XDG !== undefined
    ? await probeServiceLimits({
        platform: "linux", uid: process.getuid?.(), runtimeDir: XDG, searchPath: [SEARCH, process.env["PATH"] ?? ""].join(":"), trustedStoreDirs: (process.env["PATH"] ?? "").split(":"), nodeDirs: node22Dirs(), capture,
        runtimeView: { isDir: (d) => { try { return lstatSync(d).isDirectory(); } catch { return false; } }, readLink: (d) => { try { return readlinkSync(d); } catch { return undefined; } } },
        protectedPaths: [os.homedir(), process.env["HOME"] ?? os.homedir()],
        isDir: (d) => existsSync(d), readText: (f) => (existsSync(f) ? readFileSync(f, "utf8") : undefined), realPath: (f) => { try { return realpathSync(f); } catch { return undefined; } },
      })
    : undefined;
export const tools = limitsProbe?.ok === true ? limitsProbe.tools : undefined;
export const runtime: ServiceRuntime | undefined = limitsProbe?.ok === true ? limitsProbe.runtime : undefined;

/**
 * The interpreter the in-service probes run: the first `python3` whose real path the SERVICE can see. The service's view is only its runtime closure (a Nix-store Node gets the store alone, a system Node gets
 * `/usr` and the system directories), so a host `/usr/bin/python3` does not exist for a store-based service, and a store interpreter does not for a system one. The real path is what is run, because a link
 * such as `/run/current-system/sw/bin/python3` is not in the service's view either.
 */
function visiblePython(): string | undefined {
  const binds = runtime?.binds ?? [];
  for (const dir of [...SEARCH.split(":"), ...(process.env["PATH"] ?? "").split(":")]) {
    const candidate = path.join(dir, "python3");
    if (!existsSync(candidate)) continue;
    let real: string;
    try {
      real = realpathSync(candidate);
    } catch {
      continue;
    }
    if (binds.some((bind) => real === bind || real.startsWith(`${bind}/`))) return real;
  }
  return undefined;
}
export const PYTHON = visiblePython();
export const usable = limitsProbe?.ok === true && bwrapCanCreateNamespaces(BWRAP) && PYTHON !== undefined;
// With FX_REQUIRE_BWRAP=1 a rig that is not usable (no systemd user scope with limits, no python3) fails the file here instead of skipping it.
if (!usable && !insideRunnerJob()) unusableBwrap(limitsProbe?.ok === false ? limitsProbe.reason : "the limits probe, bubblewrap or python3 is missing");

/** Whether this run is a CI run: `CI` set to anything but empty, `false` or `0`. */
export const inCi = (env: NodeJS.ProcessEnv = process.env): boolean => (env["CI"] ?? "") !== "" && env["CI"] !== "false" && env["CI"] !== "0";
/**
 * Whether the real-bubblewrap suite is REQUIRED to run here: on CI, under Node 22. CI's "Runner protocol tests on Node 22" step is where this suite runs (the real launch path needs a Node 22 to start the
 * service); the general "Run checks" step runs under Node 24 and has no Node 22 on its path, so there the suite has nothing to start and may skip.
 */
export const suiteRequired = (env: NodeJS.ProcessEnv = process.env, nodeVersion: string = process.versions.node): boolean => inCi(env) && nodeVersion.startsWith("22.");
/** The suite may skip only where it cannot run AND it is not required to: where it is required (CI, Node 22) an unusable rig is a failure, the owner rule being the real-bubblewrap suite with zero skipped. */
export const suiteMaySkip = (isUsable: boolean, env: NodeJS.ProcessEnv = process.env, nodeVersion: string = process.versions.node): boolean => !isUsable && !suiteRequired(env, nodeVersion);
/** Why the rig cannot run here, or undefined when it can. */
export function whyUnusable(): string | undefined {
  if (usable) return undefined;
  if (BWRAP === undefined) return "no bubblewrap was found";
  if (XDG === undefined) return "XDG_RUNTIME_DIR is not set";
  if (limitsProbe?.ok !== true) return `the limits probe refused: ${limitsProbe?.reason ?? "no answer"}`;
  if (!bwrapCanCreateNamespaces(BWRAP)) return "bubblewrap cannot create namespaces here";
  return "no python3 is visible to the service (its runtime closure has none)";
}

export const LIMITS: ServiceLimits = { memory_mb: 256, tasks: 64, cpu_percent: 50, disk_mb: 64 };
export type Launcher = { startInstall(input: StartInput): Promise<Started> };

export interface Rig {
  dir: string;
  stateDir: string;
  hostile: string;
  launcher: Launcher;
}

export function buildRig(): Rig {
  // A short root: the listening socket's path (a Unix socket path is at most 107 bytes) lies below it.
  // `FX_TEST_RIG_DIR` fixes the root, so that a mutation run (the PR's record of what each test catches) can name the host paths it binds.
  const fixed = process.env["FX_TEST_RIG_DIR"];
  if (fixed !== undefined) rmSync(fixed, { recursive: true, force: true });
  const dir = fixed ?? mkdtempSync("/tmp/fxs-");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stateDir = path.join(dir, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const here = path.join(__dirname);
  const launcherFile = path.join(dir, "launcher.cjs");
  const hostile = path.join(dir, "hostile.cjs");
  buildSync({ entryPoints: [path.join(here, "serviceLauncher.ts")], bundle: true, platform: "node", format: "cjs", target: "node22", outfile: launcherFile, logLevel: "silent" });
  buildSync({ entryPoints: [path.join(here, "serviceHostile.ts")], bundle: true, platform: "node", format: "cjs", target: "node22", outfile: hostile, logLevel: "silent" });
  return { dir, stateDir, hostile, launcher: createRequire(__filename)(launcherFile) as Launcher };
}

export interface Install {
  id: string;
  started?: Started;
}
export const newInstall = (): Install => ({ id: randomUUID() });

export function startOf(rig: Rig, install: Install, secrets: Record<string, string>, extra: Partial<StartInput> = {}): Promise<Started> {
  const probe = limitsProbe as Extract<ServiceLimitProbe, { ok: true }>;
  return rig.launcher.startInstall({
    stateDir: rig.stateDir, tools: probe.tools, runtime: runtime as ServiceRuntime, runtimeDir: probe.runtimeDir, disableUserns: probe.disableUserns, installId: install.id, generation: 1, limits: LIMITS,
    entryFile: rig.hostile, secrets: Object.entries(secrets).map(([name, value]) => ({ name, value })), tag: "t", ...extra,
  }).then((started) => ((install.started = started), started));
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const busEnv = (): Record<string, string> => ({ XDG_RUNTIME_DIR: XDG as string });

/** The scope's cgroup directory, or undefined once it is gone. */
async function cgroupDir(unit: string): Promise<string | undefined> {
  const shown = await capture((tools as NonNullable<typeof tools>).systemctl, ["--user", "show", `${unit}.scope`, "-p", "ControlGroup"], busEnv(), 5_000);
  const group = /^ControlGroup=(\S+)/m.exec(shown.stdout)?.[1];
  return group !== undefined && existsSync(path.join("/sys/fs/cgroup", group)) ? path.join("/sys/fs/cgroup", group) : undefined;
}
export async function procsOf(unit: string): Promise<number[]> {
  const dir = await cgroupDir(unit);
  // the scope can vanish between the lookup and the read once its processes have died: that is "no processes left"
  return dir === undefined ? [] : pidsIn(readCgroupFile(path.join(dir, "cgroup.procs")));
}
export async function cgroupNumber(unit: string, file: string): Promise<number | undefined> {
  const dir = await cgroupDir(unit);
  const text = dir === undefined ? undefined : readCgroupFile(path.join(dir, file))?.trim();
  return text === undefined ? undefined : Number(text);
}

/** What a scenario script prints on its `R:` line. Fields are the ones the tests read; any other key stays `unknown` until narrowed. */
export interface ScenarioReport {
  reads: Record<string, string>;
  dotdot: string;
  symlink: string;
  procRoot: string;
  walk: { files: number; found: string[] };
  pids: string[];
  refused: Record<string, string>;
  calls: Record<string, number>;
  sockets: Record<string, number | string>;
  fds: Array<[string, string]>;
  [key: string]: unknown;
}

/** Waits for the service's `R:` line (or its exit) and returns what it reported. */
export async function reportOf(started: Started, waitMs = 60_000): Promise<ScenarioReport> {
  const end = Date.now() + waitMs;
  for (;;) {
    const line = started.stdout().split("\n").reverse().find((l) => l.startsWith("R:"));
    if (line !== undefined) return JSON.parse(line.slice(2)) as ScenarioReport;
    if (started.child.exitCode !== null || Date.now() > end) throw new Error(`no report (exit ${String(started.child.exitCode)}): ${started.stderr().slice(0, 900)} ${started.stdout().slice(-300)}`);
    await sleep(50);
  }
}

/** Ends an install's whole scope (SIGKILL to every process in it) and waits until the cgroup is empty. */
export async function stopInstall(install: Install): Promise<void> {
  const started = install.started;
  if (started === undefined) return;
  install.started = undefined;
  const t = tools as NonNullable<typeof tools>;
  await capture(t.systemctl, ["--user", "kill", "--signal=SIGKILL", `${started.unit}.scope`], busEnv(), 5_000);
  await Promise.race([started.exited, sleep(10_000)]);
  for (let i = 0; i < 50 && (await procsOf(started.unit)).length > 0; i++) await sleep(100);
  await capture(t.systemctl, ["--user", "reset-failed", `${started.unit}.scope`], busEnv(), 5_000);
}

/** Starts one install with this scenario, returns what it reports and stops it (unless `keep`). */
export async function runScenario(rig: Rig, scenario: string, secrets: Record<string, string> = {}, extra: Partial<StartInput> = {}, keep?: Install): Promise<ScenarioReport> {
  const install = keep ?? newInstall();
  const started = await startOf(rig, install, { SCENARIO: scenario, SANDBOX_PY: PYTHON as string, ...secrets }, extra);
  try {
    return await reportOf(started);
  } finally {
    if (keep === undefined) await stopInstall(install);
  }
}

export const removeRig = (rig: Rig): void => rmSync(rig.dir, { recursive: true, force: true });
