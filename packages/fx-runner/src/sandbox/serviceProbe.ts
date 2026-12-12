/**
 * Forge FA-12a: the two probes a machine must pass before it may run a persistent service, and the Node 22 lookup.
 *
 *  - `probeServiceLimits` extends `detectScopeSupport` (which is unchanged, so the job path behaves as before). The limits must be ENFORCED, not just accepted: the user manager must delegate
 *    the memory, pids AND cpu controllers, `prlimit` and bubblewrap must resolve, and a throw-away scope started with the exact properties of a real launch must read `memory.max`,
 *    `memory.swap.max`, `pids.max` and `cpu.max` back from its own cgroup with the requested values. A machine that fails any part runs no service.
 *  - `selfProbeService` runs a fixed script through the PRODUCTION launch builder under real bubblewrap, a real scope and the real filter, and checks what the sandbox shows from the inside.
 *  - `resolveNode22` finds a plain Node 22 binary (its own `--version` says `v22.x`) as an absolute real path. The runner's own binary is never used: it may be a single-file build.
 * Nothing here starts a process itself; every program runs through the injected capture. The probe script names `/proc` only through a join, as the cgroup root is named in jobLimits.ts.
 */
import path from "node:path";
import { closerLaunch, detectScopeSupport, trustIo, type SupportDeps } from "./jobLimits.js";
import { findTools } from "../daemon/nixShell.js";
import type { InstallCapture } from "../daemon/engineKit.js";
import { realUserTrust, resolveUserOwnedToolAmong, type UserTrust } from "./userOwnedTools.js";
import { serviceFilter } from "./serviceSeccomp.js";
import { JOB_KEEP_FD, expectedCgroupLimits, resolveTrustedToolAmong, scopeProperties, serviceLaunch, serviceRuntime, serviceUnit, type RuntimeView, type ServiceLimits, type ServiceRuntime, type ServiceStartJob, type ServiceTools } from "./serviceSandbox.js";

const PROBE_MS = 15_000;
const SELF_PROBE_MS = 30_000;
const NODE_MAJOR = /^v22\.\d+\.\d+$/;
const FALLBACK_DIRS = ["/run/current-system/sw/bin", "/usr/local/bin", "/usr/bin", "/bin"];
export const SERVICE_PROBE_LIMITS: ServiceLimits = { memory_mb: 64, tasks: 64, cpu_percent: 50, disk_mb: 16 };

export interface ServiceProbeDeps extends SupportDeps {
  /** The absolute real path of a file, or undefined when it does not resolve. */
  realPath(target: string): string | undefined;
  /** Directories searched for `node` after `searchPath` (a version manager's, say). */
  nodeDirs?: readonly string[];
  /** The host facts the runtime closure is derived from. */
  runtimeView: RuntimeView;
  /** The runner's home directories and its state directory, as the runner names them; they are resolved to real paths here. Never bound, and the self-probe requires each to be absent inside the service. */
  protectedPaths: readonly string[];
}

export type ServiceLimitProbe =
  | { ok: true; tools: ServiceTools; runtimeDir: string; disableUserns: boolean; runtime: ServiceRuntime; protectedReal: readonly string[] }
  /** `reason` is the precise sentence for the local log; the closed code sent to the cloud is `start_failed` (the enum has no `limits_not_enforced`). */
  | { ok: false; code: "limits_not_enforced"; reason: string };

const refuse = (reason: string): ServiceLimitProbe => ({ ok: false, code: "limits_not_enforced", reason });

/** The script a probe scope runs: it prints its own cgroup's four limit files as one JSON line. The `/proc` path is joined, not written. */
const READBACK = `const fs=process.getBuiltinModule("fs");const own=fs.readFileSync(["","proc","self","cgroup"].join("/"),"utf8").trim().split("\\n").map(l=>l.split("::")[1]).find(Boolean);const out={};for(const f of ["memory.max","memory.swap.max","pids.max","cpu.max"])out[f]=fs.readFileSync("/sys/fs/cgroup"+own+"/"+f,"utf8").trim();process.stdout.write(JSON.stringify(out));`;

export type Node22 = { ok: true; node: string } | { ok: false; reason: string };

/**
 * The first `node` on the search path (then the extra directories) that passes the user-owned rule (`resolveUserOwnedToolAmong`: owned by the login user or root, not changeable by its group or others, in directories only they
 * can change; a version manager's own install qualifies) and whose own `--version` says 22.x, as an absolute real path. This runs on the host, outside any sandbox, so a copy another user could plant earlier on the path
 * is skipped, never run. Nothing found: "no Node 22 binary was found", or, when every copy that exists was refused by the rule, the one path-free sentence of the first refusal.
 */
export async function findNode22(deps: Pick<ServiceProbeDeps, "searchPath" | "fallbackDirs" | "nodeDirs" | "realPath" | "capture"> & { trust?: UserTrust }): Promise<Node22> {
  const dirs = [deps.searchPath, ...(deps.nodeDirs ?? []), ...(deps.fallbackDirs ?? FALLBACK_DIRS)].join(path.delimiter).split(path.delimiter);
  const trust = deps.trust ?? realUserTrust();
  const seen = new Set<string>();
  let refused: string | undefined;
  for (const dir of dirs) {
    const found = path.isAbsolute(dir) ? findTools("node", dir) : [];
    if (found.length === 0) continue;
    const judged = resolveUserOwnedToolAmong("node", found, trust);
    if (!judged.ok) {
      refused ??= judged.reason;
      continue;
    }
    const real = deps.realPath(found[0]!);
    if (real === undefined || !path.isAbsolute(real) || seen.has(real)) continue;
    seen.add(real);
    const said = await deps.capture(real, ["--version"], {}, PROBE_MS).catch(() => undefined);
    if (said?.code === 0 && NODE_MAJOR.test(said.stdout.trim())) return { ok: true, node: real };
  }
  return { ok: false, reason: refused ?? "no Node 22 binary was found" };
}

/** `findNode22` without the reason: the path, or undefined. */
export async function resolveNode22(deps: Parameters<typeof findNode22>[0]): Promise<string | undefined> {
  const found = await findNode22(deps);
  return found.ok ? found.node : undefined;
}

/** Whether the bubblewrap at this path lists `--disable-userns` in its help. */
export async function bwrapDisablesUserns(bwrap: string, capture: ServiceProbeDeps["capture"]): Promise<boolean> {
  const help = await capture(bwrap, ["--help"], {}, PROBE_MS).catch(() => undefined);
  return help !== undefined && /--disable-userns\b/.test(help.stdout + (help.stderr ?? ""));
}

export async function probeServiceLimits(deps: ServiceProbeDeps): Promise<ServiceLimitProbe> {
  const support = await detectScopeSupport(deps);
  if (!support.ok) return refuse(support.reason);
  const uid = deps.uid as number;
  const controllers = deps.readText(`/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/cgroup.controllers`)?.split(/\s+/) ?? [];
  for (const need of ["memory", "pids", "cpu"]) if (!controllers.includes(need)) return refuse(`the ${need} controller is not delegated to the user manager`);
  const search = [deps.searchPath, ...(deps.fallbackDirs ?? FALLBACK_DIRS)].join(path.delimiter);
  // `prlimit` and `bwrap` set up the sandbox, so each comes only from a place nobody but root can change (the scope tools' rule, `resolveTrustedToolAmong`): a copy a login controls earlier on the path is skipped, and when no trusted copy
  // exists the refusal names the tool and the check. A multi-call name keeps its own name, and a copy reached through the system's own links stays that link, so a system rebuild is followed.
  const io = trustIo(deps);
  const prlimitFound = resolveTrustedToolAmong("prlimit", findTools("prlimit", search), io);
  if (!prlimitFound.ok) return refuse(prlimitFound.missing ? "prlimit was not found" : prlimitFound.reason);
  const prlimit = prlimitFound.tool;
  // detectScopeSupport found python3 and resolved it to a real ELF program (a wrapper script is refused there, with a fixed reason)
  const python3 = support.tools.python3;
  const bwrapFound = resolveTrustedToolAmong("bwrap", findTools("bwrap", search), io);
  if (!bwrapFound.ok) return refuse(bwrapFound.missing ? "bubblewrap was not found" : bwrapFound.reason);
  // Kept in the form the resolver returned, like `prlimit` above: the system profile's own link stays the link (a system rebuild is followed), any other trusted copy is its checked path.
  const bwrap = bwrapFound.tool;
  const nodeFound = await findNode22({ ...deps, trust: { io, uid: deps.uid } });
  if (!nodeFound.ok) return refuse(nodeFound.reason);
  const node = nodeFound.node;
  const protectedReal = [...new Set(deps.protectedPaths.map((p) => deps.realPath(p) ?? p))];
  let runtime: ServiceRuntime;
  try {
    runtime = serviceRuntime(node, deps.runtimeView, protectedReal);
  } catch (error) {
    // fx-swallow-ok: the error becomes the refusal reason returned to the caller, so the probe fails closed
    return refuse(`the Node runtime cannot be used: ${(error as Error).message}`);
  }
  // The scope tools were judged by `detectScopeSupport` (a link of the system's own is kept as the link, so a system rebuild is followed); they are used as found, not resolved again.
  const { systemdRun, systemctl, env } = support.tools;
  // A real scope with the exact properties a launch uses, reading its own limits back.
  const want = expectedCgroupLimits(SERVICE_PROBE_LIMITS);
  const unit = `fxa-probe-${Math.random().toString(36).slice(2, 10)}`;
  // Through the closer, like the real launch: the runner's stray descriptors are not open in systemd-run.
  const start = closerLaunch(python3, systemdRun, ["--user", "--scope", "--quiet", "--collect", `--unit=${unit}`, ...scopeProperties(SERVICE_PROBE_LIMITS).flatMap((p) => ["-p", p]), "--", env, "-u", "XDG_RUNTIME_DIR", node, "-e", READBACK], JOB_KEEP_FD);
  const shown = await deps.capture(start.command, start.args, { XDG_RUNTIME_DIR: support.runtimeDir }, PROBE_MS);
  let got: Record<string, unknown> = {};
  try {
    got = shown.code === 0 ? (JSON.parse(shown.stdout) as Record<string, unknown>) : {};
  } catch {
    // fx-swallow-ok: an unreadable answer is the same as no read-back; the checks below refuse it
    got = {};
  }
  for (const [file, value] of Object.entries(want)) if (got[file] !== value) return refuse(`the scope did not read back ${file} as requested`);
  return { ok: true, tools: { systemdRun, systemctl, env, prlimit, python3, bwrap, node }, runtimeDir: support.runtimeDir, disableUserns: await bwrapDisablesUserns(bwrap, deps.capture), runtime, protectedReal };
}

/** The script the self-probe runs as the service entry. It prints one JSON line of facts; the runner decides. `/proc` is joined, never written whole. */
export const SELF_PROBE_SCRIPT = `const fs=process.getBuiltinModule("fs"),dgram=process.getBuiltinModule("dgram");const P=(...a)=>["","proc",...a].join("/");const out={marker:"fx-service-probe"};
const tryWrite=(f)=>{try{fs.writeFileSync(f,"x");return true}catch(e){return false}};
out.dataWrite=tryWrite("/data/probe");out.appWrite=tryWrite("/app/probe");
const bound=JSON.parse(process.env.PROBE_BOUND);
const leaks=(h)=>{if(!fs.existsSync(h))return [];const b=bound.find(x=>x===h||x.startsWith(h+"/"));if(b===undefined)return [h];if(b===h)return [];const next=h+"/"+b.slice(h.length+1).split("/")[0];const names=fs.readdirSync(h);return names.length===1&&h+"/"+names[0]===next?leaks(next):[h]};
out.hidden=[...["/home","/root","/run","/var","/srv","/mnt","/opt","/sys","/etc/passwd","/etc/resolv.conf"],...JSON.parse(process.env.PROBE_HIDDEN)].flatMap(leaks);
out.pids=fs.readdirSync(P()).filter(n=>/^\\d+$/.test(n)).length;
const st=fs.readFileSync(P("self","status"),"utf8");const f=(k)=>(st.match(new RegExp("^"+k+":\\\\s*(\\\\S+)","m"))||[])[1];
out.capEff=f("CapEff");out.noNewPrivs=f("NoNewPrivs");out.seccomp=f("Seccomp");
const s=dgram.createSocket("udp4");s.on("error",e=>{out.inet=e.code;done()});s.on("listening",()=>{out.inet="ok";done()});try{s.bind(0)}catch(e){out.inet=e.code;done()}
function done(){try{s.close()}catch(e){}process.stdout.write(JSON.stringify(out)+"\\n")}`;

export type SelfProbeResult = { ok: true } | { ok: false; reason: string };

export interface SelfProbeDeps {
  limits: Extract<ServiceLimitProbe, { ok: true }>;
  stateDir: string;
  /** Lays out the install's directories under `stateDir` (the bundle with `server-dist/probe.cjs` holding the script, an empty data directory) and removes them afterwards. */
  stage(job: ServiceStartJob, script: string): Promise<{ cleanup(): void }>;
  /** The runner's process-group capture; the filter is fed to descriptor 3. */
  run: InstallCapture;
  arch?: string | undefined;
  random: () => string;
}

/** Runs the probe script through `serviceLaunch` and checks what it saw. A failure names the first thing that was wrong, in a fixed sentence. */
export async function selfProbeService(deps: SelfProbeDeps): Promise<SelfProbeResult> {
  const filter = serviceFilter(deps.arch);
  if (filter === undefined) return { ok: false, reason: "no seccomp filter exists for this architecture" };
  const id = deps.random();
  const job: ServiceStartJob = {
    v: 1, job_id: id, runner_id: id, install_id: id, generation: 1, origin: "authored", requires_engine: "any", issued_at: "2000-01-01T00:00:00.000Z", expires_at: "2000-01-01T00:10:00.000Z",
    kind: "app_backend_start", runtime: "node22", entry: "server-dist/probe.cjs", limits: SERVICE_PROBE_LIMITS, egress_hosts: [], egress_from_secret: [], secret_names: ["PROBE_BOUND", "PROBE_HIDDEN"],
    files: [{ path: "server-dist/probe.cjs", sha256: "0".repeat(64), size: SELF_PROBE_SCRIPT.length }],
  };
  const staged = await deps.stage(job, SELF_PROBE_SCRIPT);
  try {
    const launch = serviceLaunch({ tools: deps.limits.tools, runtime: deps.limits.runtime, stateDir: deps.stateDir, job, unit: serviceUnit(id, "p", 0), runtimeDir: deps.limits.runtimeDir, secrets: [{ name: "PROBE_BOUND", value: JSON.stringify(deps.limits.runtime.binds) }, { name: "PROBE_HIDDEN", value: JSON.stringify(deps.limits.protectedReal) }], seccompFd: 3, disableUserns: deps.limits.disableUserns });
    const ran = await deps.run(launch.command, launch.args, launch.env, "/", SELF_PROBE_MS, 4000, undefined, filter);
    if (ran.code !== 0) return { ok: false, reason: "the probe service did not run" };
    let facts: Record<string, unknown>;
    try {
      facts = JSON.parse(ran.tail.trim().split("\n").pop() ?? "") as Record<string, unknown>;
    } catch {
      // fx-swallow-ok: a probe that printed nothing parseable is the failure reported below
      return { ok: false, reason: "the probe service printed no result" };
    }
    const hidden = facts["hidden"];
    const checks: Array<[boolean, string]> = [
      [facts["marker"] === "fx-service-probe", "the probe did not print its marker"],
      [facts["inet"] === "EPERM", "a network socket was not refused"],
      [Array.isArray(hidden) && hidden.length === 0, "a host path is visible inside the service"],
      [typeof facts["pids"] === "number" && facts["pids"] <= 3, "more than three processes are visible"],
      [facts["capEff"] === "0000000000000000", "the service holds capabilities"],
      [facts["noNewPrivs"] === "1", "no_new_privs is not set"],
      [facts["seccomp"] === "2", "the seccomp filter is not loaded"],
      [facts["dataWrite"] === true, "the data directory is not writable"],
      [facts["appWrite"] === false, "the bundle is writable"],
    ];
    const failed = checks.find(([ok]) => !ok);
    return failed === undefined ? { ok: true } : { ok: false, reason: failed[1] };
  } finally {
    staged.cleanup();
  }
}
