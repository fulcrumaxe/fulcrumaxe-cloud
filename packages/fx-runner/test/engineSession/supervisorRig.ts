import { ROOT_TRUST, withRootTrust } from "../helpers/fakeSandboxHost.js";
import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { buildSync } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { guestRuntime } from "../../scripts/engine-supervise-host.mjs";
import type { InstallCapture } from "../../src/daemon/engineKit.js";
import type { GitCapture } from "../../src/daemon/git.js";
import { createChannelClient, type SessionChannel } from "../../src/engineHost/channelClient.js";
import { SESSION_CONFIG_FILE, createGuestSession } from "../../src/engineHost/guestSession.js";
import { CRASH_LIMIT } from "../../src/engineHost/supervisor.js";
import { runInstall } from "../../src/engines/claude/capture.js";
import { sessionNameOf } from "../../src/engineSession/lifecycle.js";
import { engineSessionPolicy } from "../../src/engineSession/sessionPolicy.js";
import { createStandardSessionParts, engineSessionUnit, onTmpfs, type StandardSessionParts } from "../../src/engineSession/standardTier.js";
import { unixSocketFilter } from "../../src/sandbox/checkSeccomp.js";
import { detectScopeSupport, trustIo } from "../../src/sandbox/jobLimits.js";
import { createSandboxHost } from "../../src/sandbox/probeHost.js";
import { egressSocketPath } from "../../src/vm/egress/proxy.js";
import { ENGINE_FILTER_FILE, rootNameOf, type HostGuest, type HostGuestDeps } from "../../src/setup/hostGuest.js";
import { APPARMOR_BWRAP_PROFILE, APPARMOR_BWRAP_SENTENCE } from "../../src/sandbox/nestedProbe.js";
import { checkCanLaunch, nestedBwrapBlocked } from "../helpers/bwrapProbe.js";
import { readCompleteJsonl } from "../completeJsonl.js";

/**
 * D#587 bug 21 (the Ruling 115 proof), with REAL bubblewrap and a REAL systemd user scope: the supervisor is the held program at the OUTER, unfiltered level and every host it starts runs in an INNER bubblewrap (an AF_INET-only filter read from a
 * runner-owned read-only file, a process-id namespace of its own). The model CLI is a recorded-shape stand-in (a node script that speaks the stream-json contract); no real CLI and no model is ever started. Every case has a control that shows
 * the thing it proves is not an accident of the setup. The engine level's probes are done by the stand-in itself, from inside the inner sandbox, and written next to it.
 */
export const BWRAP = ["/run/current-system/sw/bin/bwrap", "/usr/bin/bwrap", "/bin/bwrap"].find((candidate) => existsSync(candidate));
export const XDG = process.env["XDG_RUNTIME_DIR"];
export const run: GitCapture = (command, args, env) =>
  new Promise((resolve) => execFile(command, [...args], { env, timeout: 10_000 }, (error, stdout) => resolve({ code: error === null ? 0 : typeof error.code === "number" ? error.code : null, stdout, timedOut: false })));
const SCOPES = XDG === undefined ? undefined : await detectScopeSupport({ platform: "linux", uid: process.getuid?.(), runtimeDir: XDG, searchPath: "/run/current-system/sw/bin:/usr/bin:/bin", capture: run, isDir: (d) => existsSync(d), readText: (f) => (existsSync(f) ? readFileSync(f, "utf8") : undefined) });
export const tools = SCOPES?.ok === true ? SCOPES.tools : undefined;
const bwrapOk = BWRAP !== undefined && checkCanLaunch(BWRAP, trustIo(ROOT_TRUST));
/** The rig can be set up: a bubblewrap that makes namespaces, a systemd user scope, a tmpfs runtime directory. */
const up = bwrapOk && tools !== undefined && XDG !== undefined && onTmpfs(XDG);
/** Ubuntu's bubblewrap profile refuses the standard tier's inner level here (D#587, 12-11): the suites cannot run, and each registers one case that asserts the refusal in its place. */
const nestedBlocked = up && nestedBwrapBlocked(BWRAP);
export const usable = up && !nestedBlocked;
/** `FX_REQUIRE_REAL_BWRAP=1` (the local gate): a machine where these suites cannot run FAILS them instead of skipping, so a receipt can never come from a run where everything skipped. */
const required = process.env["FX_REQUIRE_REAL_BWRAP"] === "1";
export const describeReal = (name: string, fn: () => void): void => {
  if (usable) describe(name, fn);
  // A machine whose AppArmor profile refuses the inner level cannot run the tier, and says so: the start is refused up front with the profile's own word (never a holder that failed). Under the local gate
  // (FX_REQUIRE_REAL_BWRAP=1) a refusal is not a run of the whole tier, so it fails there like any other machine that cannot run these.
  else if (nestedBlocked && !required) describe(name, () => it("on this machine Ubuntu's bubblewrap profile refuses the inner sandbox level: the start is refused up front as apparmor_bwrap_profile, with its sentence, and nothing is left running", async () => {
    const w = world();
    try {
      const refused = await begin(w).then(() => undefined, (error: unknown) => error);
      expect(refused).toMatchObject({ name: "StandardSessionRefused", code: APPARMOR_BWRAP_PROFILE });
      expect((refused as Error).message).toBe(`${APPARMOR_BWRAP_PROFILE}: ${APPARMOR_BWRAP_SENTENCE}`);
      expect(await procs(w.unit)).toEqual([]);
    } finally {
      await finish(w).catch(() => undefined); // fx-swallow-ok: the session may not exist after a refused start
    }
  }, 60_000));
  else if (required) describe(name, () => it("needs a usable bubblewrap and a systemd user scope on a tmpfs runtime directory (FX_REQUIRE_REAL_BWRAP=1)", () => { throw new Error("real bubblewrap or the user scope is not usable here"); }));
  else describe.skip(name, fn);
};

export const SENTINEL = "FX-B21P2-SENTINEL";
export const SID = "e6a767e1-7e3f-44a4-bfb1-3c331803d4ee";
const PROGRAMS = ["find", "awk", "wc", "du", "sort", "sed", "tr", "dd", "od", "stat", "rmdir", "mv", "cp", "tail", "cut", "sh", "env", "base64", "tar", "gzip", "git", "readlink", "cat", "sleep", "true", "mkdir", "rm", "chmod", "ls", "head", "grep", "bwrap", "socat"];

/**
 * The stand-in CLI, and the probe it carries. Its mode and the probe's inputs are in `probe.config.json` next to it (its working directory is the session's checkout). Before it speaks it writes what the sandbox it runs in lets it do to
 * `probe.json`, then it answers each stream-json user message with a `result` carrying usage, as the real one does.
 */
const PROBE = `
const fs = require("fs"), net = require("net"), path = require("path");
const cwd = process.cwd();
const cfg = fs.existsSync(path.join(cwd, "probe.config.json")) ? JSON.parse(fs.readFileSync(path.join(cwd, "probe.config.json"), "utf8")) : {};
const code = (f) => { try { f(); return null; } catch (e) { return e.code || "ERR"; } };
const listed = (d) => { try { return fs.readdirSync(d); } catch (e) { return e.code || "ERR"; } };
// a socket name over sun_path (107 bytes: a long home directory) is reached through its directory's descriptor, as the runner does, so the filter's EPERM is what the probe sees and not the length check's EINVAL
const short = (full) => Buffer.byteLength(full) < 100 ? full : "/proc/self/fd/" + fs.openSync(path.dirname(full), "r") + "/" + path.basename(full);
const probe = async () => {
  const target = cfg.targetPid ?? process.ppid;
  const out = { self: process.pid, target };
  out.seccomp = (fs.readFileSync("/proc/self/status", "utf8").match(/^Seccomp:\\s*(\\d)/m) || [])[1];
  out.pidns = fs.readlinkSync("/proc/self/ns/pid");
  out.procHasTarget = fs.readdirSync("/proc").includes(String(target));
  out.kill0 = code(() => process.kill(target, 0));
  out.environ = code(() => fs.readFileSync("/proc/" + target + "/environ"));
  out.unixListen = await new Promise((resolve) => { const s = net.createServer(); s.on("error", (e) => resolve(e.code || "ERR")); s.listen(short(path.join(cwd, "p.sock")), () => { s.close(); resolve("listening"); }); });
  if (cfg.selfServe) { cfg.channel = path.join(cwd, "ctl.sock"); const srv = net.createServer((c) => c.end()); await new Promise((r) => srv.listen(short(cfg.channel), r)); }
  if (cfg.channel) out.channelConnect = await new Promise((resolve) => { const c = net.connect({ path: short(cfg.channel) }); c.on("error", (e) => resolve(e.code || "ERR")); c.on("connect", () => { c.destroy(); resolve("connected"); }); });
  out.read = {};
  for (const [name, p] of Object.entries(cfg.paths || {})) out.read[name] = { file: code(() => fs.readFileSync(p)), dir: listed(p) };
  out.links = {};
  for (const [name, src] of Object.entries(cfg.links || {})) {
    out.links[name] = { link: code(() => fs.linkSync(src, path.join(cwd, "moved-" + name))), rename: code(() => fs.renameSync(src, path.join(cwd, "renamed-" + name))) };
  }
  out.writes = {};
  for (const [name, dir] of Object.entries(cfg.writes || {})) {
    out.writes[name] = { file: code(() => fs.writeFileSync(path.join(dir, "b21p2-w"), "x")), mkdir: code(() => fs.mkdirSync(path.join(dir, "b21p2-d"))), symlink: code(() => fs.symlinkSync("/", path.join(dir, "b21p2-l"))) };
  }
  if (cfg.moveRoot) out.moveRoot = code(() => fs.renameSync(cfg.moveRoot, cfg.moveRoot + ".moved"));
  if (cfg.swap) { fs.renameSync(cfg.swap.socket, cfg.swap.socket + ".moved"); fs.symlinkSync(cfg.swap.decoy, cfg.swap.socket); out.swapped = true; }
  if (cfg.cgroup) {
    const own = fs.readFileSync("/proc/self/cgroup", "utf8").trim().split("\\n").map((l) => l.split("::")[1]).find(Boolean);
    const w = (g) => code(() => fs.writeFileSync("/sys/fs/cgroup" + g + "/cgroup.procs", String(process.pid)));
    out.cgroup = { own, same: w(own), parent: w(path.dirname(own)), sibling: cfg.cgroup.sibling ? w(cfg.cgroup.sibling) : "n/a" };
  }
  if (cfg.attack && !fs.existsSync(path.join(cwd, "attacked"))) {
    fs.writeFileSync(path.join(cwd, "attacked"), "1");
    const a = cfg.attack;
    const allowAll = Buffer.from([6, 0, 0, 0, 0, 0, 0xff, 0x7f]);
    out.attack = { renames: {}, mkdirs: {} };
    for (const [name, dir] of Object.entries(a.renames || {})) out.attack.renames[name] = code(() => fs.renameSync(dir, dir + ".moved"));
    for (const [name, dir] of Object.entries(a.mkdirs || {})) out.attack.mkdirs[name] = code(() => fs.mkdirSync(path.join(dir, "b21p2-m")));
    out.attack.plant = code(() => { fs.mkdirSync(a.egressDir, { recursive: true }); fs.writeFileSync(path.join(a.egressDir, "seccomp.bpf"), allowAll); });
    out.attack.control = code(() => fs.renameSync(a.control, a.control + ".moved"));
    fs.writeFileSync(path.join(cwd, "attack.json"), JSON.stringify(out.attack));
  }
  fs.writeFileSync(path.join(cwd, "probe.json"), JSON.stringify(out));
};
module.exports = { probe, cfg };
`;
const FAKE_CLAUDE = `#!${process.execPath}
${PROBE}
if (cfg.ignoreTerm) process.on("SIGTERM", () => {});
const rec = (o) => fs.appendFileSync(path.join(process.cwd(), "record.jsonl"), JSON.stringify(o) + "\\n");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
(async () => {
  rec({ event: "start", pid: process.pid, pidns: fs.readlinkSync("/proc/self/ns/pid"), seccomp: (fs.readFileSync("/proc/self/status", "utf8").match(/^Seccomp:\\s*(\\d)/m) || [])[1], path: process.env.PATH ?? null });
  // D#587 bug 99: what a plain \`gh\` resolves to from the host's PATH, and whether it runs (the shell is looked up by name too, as the engine's scripts do)
  if (cfg.whichGh) {
    const sh = (line) => { try { return require("child_process").execFileSync("sh", ["-c", line], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch (e) { return "ERR:" + (e.status ?? e.code); } };
    // D#587 bug 101: the engine's habit, a PATH of its own (with no shim on it) set in the same command that calls gh
    const plain = typeof cfg.plainPath === "string" ? sh("export PATH='" + cfg.plainPath + "'; command -v gh; gh auth status") : null;
    rec({ event: "gh", which: sh("command -v gh"), version: sh("gh --version"), plain, configDir: process.env.GH_CONFIG_DIR ?? null, names: Object.keys(process.env).sort() });
  }
  if (cfg.mode === "probe") await probe();
  out({ type: "system", subtype: "init", session_id: "${SID}", permissionMode: "auto", apiKeySource: "none" });
  if (cfg.mode === "crash") process.exit(3);
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\\n")) >= 0) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      rec({ event: "user", role: m.message.role });
      out({ type: "result", subtype: "success", is_error: false, session_id: "${SID}", usage: { input_tokens: 11, output_tokens: 22, cache_read_input_tokens: 33, cache_creation_input_tokens: 44 }, modelUsage: { "claude-haiku-4-5": {} } });
    }
  });
  process.stdin.on("end", () => process.exit(0));
})();
`;
/** The same probe as a program of its own: the control, run in the OUTER level where the supervisor is. */
export const PROBE_PROGRAM = `${PROBE}\nprobe().then(() => process.exit(0));\n`;

export let base: string;
export let home: string;
export let stateDir: string;
export let engineBin: string;
export let privateBin: string;
export let bundle: string;
export let claude: string;
export let filterFile: string;
let counter = 0;
export const spawnIn: InstallCapture = (command, args, env, cwd, timeoutMs, tailChars, signal, feed, onLine, onData) => runInstall(spawn, command, args, env, cwd, timeoutMs, tailChars, signal, feed, onLine, onData);
export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
export async function until<T>(what: string, f: () => T | undefined | false | Promise<T | undefined | false>, ms = 45_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) {
    const got = await f();
    if (got !== undefined && got !== false) return got;
  }
  throw new Error(`timed out waiting for ${what}`);
}

export function useRig(): void {
beforeAll(() => {
  if (!up) return;
  base = mkdtempSync(path.join(realpathSync(homedir()), ".b21p2-"));
  home = path.join(base, "home");
  stateDir = path.join(base, "state");
  engineBin = path.join(base, "engine-bin"); // the denied directory the CLI lives in, as a real install does
  privateBin = path.join(base, "private-bin");
  for (const dir of [home, stateDir, engineBin, privateBin, path.join(base, "bin")]) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(stateDir, "key.pem"), SENTINEL);
  writeFileSync(path.join(home, "secret.txt"), SENTINEL);
  const hostPath = `${process.env["PATH"] ?? ""}:/run/current-system/sw/bin:/usr/bin:/bin`.split(path.delimiter);
  for (const name of PROGRAMS) {
    const found = hostPath.map((dir) => path.join(dir, name)).find((candidate) => existsSync(candidate));
    if (found !== undefined) symlinkSync(realpathSync(found), path.join(privateBin, name));
  }
  // not named claude: the model-call guard (FX_FORBID_MODEL_CALLS=1, set by check.sh) refuses any spawn whose program or argument is named claude, and this is a stand-in, not a model CLI
  claude = path.join(engineBin, "host-standin");
  writeFileSync(claude, FAKE_CLAUDE);
  chmodSync(claude, 0o755);
  filterFile = path.join(base, "filter.bpf");
  writeFileSync(filterFile, unixSocketFilter() as Buffer);
  bundle = path.join(base, "bin", "fx-runner.cjs");
  buildSync({ entryPoints: [path.join(__dirname, "..", "..", "bin", "fx-runner.mjs")], bundle: true, platform: "node", format: "cjs", target: "node22", outfile: bundle, logLevel: "silent", define: { "import.meta.url": JSON.stringify(pathToFileURL(bundle).href), __FX_BUILD_EPOCH__: '"0"' } });
}, 60_000);
afterAll(() => {
  if (up) rmSync(base, { recursive: true, force: true });
});
}

/** One session's world: its own cache directory and jobs root, the host guest's deps and the session's parts. */
export function world(options: { supervise?: boolean; filter?: HostGuestDeps["filter"]; searchPath?: string } = {}) {
  const id = process.pid * 100 + counter++; // the repository id of this session: its scope is `fx-engine-session-<id>`
  const cacheDir = path.join(base, "sessions", `r${String(id)}`);
  const jobsRoot = path.join(cacheDir, "engine-sessions", "roots");
  mkdirSync(path.dirname(jobsRoot), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(cacheDir, "mirror.txt"), SENTINEL); // another job's file in the denied cache directory
  const guest: HostGuestDeps = {
    start: spawnIn, host: withRootTrust(createSandboxHost(async () => ({ code: null, stdout: "", stderr: "", timedOut: false }))), platform: "linux", home, stateDir, binaryDir: engineBin, jobsRoot, cacheDir, searchPath: options.searchPath ?? privateBin,
    selfCommand: [process.execPath, bundle], uid: process.getuid?.(), closer: { ok: true, python3: (tools as NonNullable<typeof tools>).python3 }, scope: { tools: tools as NonNullable<typeof tools>, runtimeDir: XDG as string, budget: { memoryBytes: 2 * 1024 ** 3, tasks: 256 } },
    ...(options.filter === undefined ? {} : { filter: options.filter }),
  };
  const parts = createStandardSessionParts({ guest, xdgRuntimeDir: XDG, capture: run, ...(options.supervise === false ? {} : { supervise: { claudePath: claude } }) });
  const name = sessionNameOf(id);
  const unit = engineSessionUnit(id);
  const root = path.join(jobsRoot, rootNameOf(name));
  const client = (): SessionChannel => createChannelClient(() => (parts.port as unknown as { channel(n: string): Promise<net.Socket> }).channel(name), { timeoutMs: 15_000 });
  return { id, guest, parts, name, unit, root, work: path.join(root, "work"), engineDir: path.join(root, ".fx-engine"), client, jobsRoot };
}
export type World = ReturnType<typeof world>;

/** The session's start as the lifecycle makes it: create, the closed policy, then the held program. */
export async function begin(w: World): Promise<void> {
  await w.parts.port.create(w.name, "agent" as never);
  mkdirSync(w.work, { recursive: true });
  const guest = (await w.parts.vm.guestOf({ runId: "", sandboxName: w.name, sessionId: "" })) as unknown as HostGuest;
  await guest.updateNetworkPolicy(engineSessionPolicy());
  await w.parts.port.waitGuest(w.name, new AbortController().signal);
}
export const finish = (w: World): Promise<void> => w.parts.port.delete(w.name);
export const configure = (w: World, probe: Record<string, unknown>): void => {
  mkdirSync(w.engineDir, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(w.engineDir, SESSION_CONFIG_FILE), JSON.stringify({ repo_gh_id: String(w.id), repo_checkout: w.work }), { mode: 0o600 });
  writeFileSync(path.join(w.work, "probe.config.json"), JSON.stringify(probe));
};
export const records = (dir: string): Array<Record<string, unknown>> => readCompleteJsonl(path.join(dir, "record.jsonl"));

/** The pids in the scope with their argument vectors. */
export async function procs(unit: string): Promise<Array<{ pid: number; argv: string[] }>> {
  const shown = await run((tools as NonNullable<typeof tools>).systemctl, ["--user", "show", `${unit}.scope`, "-p", "ControlGroup"], { XDG_RUNTIME_DIR: XDG as string }, 5_000);
  const group = /^ControlGroup=(\S+)/m.exec(shown.stdout)?.[1];
  const file = group === undefined ? undefined : path.join("/sys/fs/cgroup", group, "cgroup.procs");
  if (file === undefined || !existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((l) => /^\d+$/.test(l)).map((l) => {
    const pid = Number(l);
    try {
      return { pid, argv: readFileSync(`/proc/${String(pid)}/cmdline`, "utf8").split("\0") };
    } catch {
      return { pid, argv: [] as string[] };
    }
  });
}
export const supervisorPid = async (unit: string): Promise<number> => (await until("the supervisor", async () => (await procs(unit)).find((p) => p.argv.includes("__engine-supervise") && !p.argv.includes("sh") && p.argv[0] !== "sh"))).pid;
/** A probe result file: the cases read it leaf by leaf through `field` and hand each leaf to `expect`. */
export const inJson = (file: string): unknown => JSON.parse(readFileSync(file, "utf8")) as unknown;
/**
 * The value at a path of keys in a probe result. Strict: a missing key, or an intermediate that is not an object, throws and names the path, so an assertion on a section the probe stopped writing fails
 * instead of reading `undefined` (which satisfies `.not.toBeNull()` and makes every `.includes` false).
 */
export const field = (from: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>((at, key, i) => {
    if (typeof at !== "object" || at === null || !(key in at)) throw new Error(`probe result has no ${keys.slice(0, i + 1).join(".")}`);
    return (at as Record<string, unknown>)[key];
  }, from);
/** The lenient lookup (`undefined` where the path does not exist), only for a poll that waits for a key not yet written. */
export const fieldOpt = (from: unknown, ...keys: string[]): unknown => keys.reduce<unknown>((at, key) => (typeof at === "object" && at !== null ? (at as Record<string, unknown>)[key] : undefined), from);

/** Whether `FX_REQUIRE_REAL_BWRAP=1` is set (a case that cannot run its control must then fail, not skip). */
export const requireReal = required;

const MOVER = 'const fs=require("fs");const to=process.argv[1];try{fs.writeFileSync(to+"/cgroup.procs",String(process.pid));const now=fs.readFileSync("/proc/self/cgroup","utf8").trim().split("\\n").map(l=>l.split("::")[1]).find(Boolean);process.stdout.write("/sys/fs/cgroup"+now===to?"ok":"stayed:"+now)}catch(e){process.stdout.write(String(e.code))}';

/**
 * The positive control of a cgroup-refusal case: the same write the sandbox refuses (a process writing itself into another cgroup's `cgroup.procs`), done where it is allowed, from one transient user scope into another that THIS call creates (the supervisor's own kind of
 * scope, so it needs only the user's cgroup delegation, not the layout of the session the tests run in). Resolves `{ ok: true }` when the write succeeded and the process really moved, else `{ ok: false, reason }` (no delegation, systemd refused, the write was refused).
 */
export async function moveBetweenOwnScopes(): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (tools === undefined || XDG === undefined) return { ok: false, reason: "no systemd user scope tools" };
  const env = { XDG_RUNTIME_DIR: XDG, PATH: process.env["PATH"] ?? "" };
  const tag = Math.random().toString(36).slice(2, 10);
  const target = `b21x-ctl-target-${tag}`;
  const sleeper = spawn(tools.systemdRun, ["--user", "--scope", "--quiet", "--collect", `--unit=${target}`, "--", tools.env, "sleep", "60"], { env, stdio: "ignore" });
  try {
    const group = await until("the control's target scope", async () => {
      const shown = await run(tools.systemctl, ["--user", "show", `${target}.scope`, "-p", "ControlGroup"], env, 5_000);
      const g = /^ControlGroup=(\S+)/m.exec(shown.stdout)?.[1];
      return g !== undefined && existsSync(path.join("/sys/fs/cgroup", g, "cgroup.procs")) ? g : undefined;
    }, 10_000).catch(() => undefined);
    if (group === undefined) return { ok: false, reason: "a transient user scope could not be created (no cgroup delegation for this user?)" };
    const out = await new Promise<{ stdout: string; stderr: string }>((resolve) =>
      execFile(tools.systemdRun, ["--user", "--scope", "--quiet", "--collect", `--unit=b21x-ctl-mover-${tag}`, "--", process.execPath, "-e", MOVER, path.join("/sys/fs/cgroup", group)], { env, timeout: 15_000 }, (_e, stdout, stderr) => resolve({ stdout, stderr })));
    return out.stdout === "ok" ? { ok: true } : { ok: false, reason: `the write between two scopes of this user gave "${out.stdout.trim() || out.stderr.trim().slice(0, 200)}"` };
  } finally {
    sleeper.kill();
  }
}

