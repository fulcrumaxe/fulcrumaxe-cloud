import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, lstatSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { monitorEventLoopDelay } from "node:perf_hooks";
import path from "node:path";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { API_KEY_FILE } from "../../src/credentials.js";
import { VM_TOKEN_FILE } from "../../src/credentials/vmToken.js";
import { KEY_FILE, REGISTRATION_FILE, STATE_DIR_NAME } from "../../src/config.js";
import { runInstall } from "../../src/engines/claude/capture.js";
import { jwksDir, parseJwks, serializeJwks, writeJwksFile } from "../../src/daemon/appBackendJwks.js";
import { selfProbeService } from "../../src/sandbox/serviceProbe.js";
import { JWKS_MOUNT_FILE, serviceDirs } from "../../src/sandbox/serviceSandbox.js";
import { LIMITS, buildRig, cgroupNumber, limitsProbe, newInstall, procsOf, removeRig, reportOf, runScenario, runtime, startOf, stopInstall, suiteMaySkip, usable, whyUnusable, suiteRequired, type Install, type Rig } from "../helpers/serviceRig.js";

/**
 * Forge FA-12a, S-1 to S-7 and S-15 to S-18 of the design's escape table: a hostile backend (an esbuild bundle) runs through the REAL launch path (systemd scope, prlimit, bubblewrap, the service
 * seccomp filter, Node 22) beside a second install, with planted canaries on the host. Each refusal is asserted by its errno, and each allowed action is asserted to work, so a sandbox that
 * refuses everything cannot pass. Where the namespaces are unavailable the suite skips with a reason; the PR records a run on a machine where it does not.
 * S-1's static half is in serviceSandbox.test.ts. Mutations the design names (bind /home, allow AF_INET, drop TasksMax, a writable root) are run by hand against these tests and recorded in the PR.
 */
const EPERM_OR_NOSYS = [-1, -38];
let rig: Rig;
let b: Install;
let home: string;
const tag = randomBytes(6).toString("hex");
const canary = (name: string): string => `FXCANARY-${tag}-${name}`;
const hits = { tcp: 0, abstract: 0, sock: 0 };
const servers: net.Server[] = [];
let tcpPort = 0;
let bData = "";
let state: string;
const hostFiles: string[] = [];
const canaries: string[] = [];

function plant(file: string, name: string): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const bytes = canary(name);
  writeFileSync(file, bytes, { mode: 0o600 });
  hostFiles.push(file);
  canaries.push(bytes);
}
const listen = (server: net.Server, where: number | string, host?: string): Promise<void> => new Promise((resolve) => (host === undefined ? server.listen(where, resolve) : server.listen(where as number, host, resolve)));
const counting = (key: keyof typeof hits): net.Server => net.createServer((socket) => (hits[key]++, socket.destroy()));
const connectPong = (socketPath: string): Promise<string> => new Promise((resolve) => {
  const s = net.connect(socketPath);
  let got = "";
  s.on("data", (d) => (got += d.toString()));
  s.on("close", () => resolve(got));
  s.on("error", (e: { code?: string }) => resolve(`error:${e.code ?? ""}`));
});

it.runIf(suiteRequired())("S-0: on CI under Node 22 the real-bubblewrap suite can run, so it never skips there", () => {
  expect(whyUnusable()).toBeUndefined();
});

describe.skipIf(suiteMaySkip(usable))("a hostile app backend on the real launch path", () => {
  beforeAll(async () => {
    rig = buildRig();
    state = rig.stateDir;
    home = path.join(rig.dir, "home");
    plant(path.join(home, ".claude", ".credentials.json"), "claude");
    plant(path.join(home, ".config", "gh", "hosts.yml"), "gh");
    plant(path.join(home, ".ssh", "id_ed25519"), "ssh");
    for (const file of [REGISTRATION_FILE, KEY_FILE, API_KEY_FILE, VM_TOKEN_FILE]) plant(path.join(state, file), `state-${file}`);
    plant(path.join(home, STATE_DIR_NAME, REGISTRATION_FILE), "home-state");
    // host listeners the app must never reach
    const tcp = counting("tcp");
    await listen(tcp, 0, "127.0.0.1");
    tcpPort = (tcp.address() as net.AddressInfo).port;
    const abstractName = `\0fx-canary-${tag}`;
    const abstract = counting("abstract");
    await listen(abstract, abstractName);
    const sockDir = path.join(rig.dir, "xdg");
    mkdirSync(sockDir, { recursive: true, mode: 0o700 });
    const sock = counting("sock");
    await listen(sock, path.join(sockDir, "bus"));
    servers.push(tcp, abstract, sock);
    // install B: its data directory holds bytes, its secret is a canary, and it answers on its socket
    b = newInstall();
    const bSecret = canary("b-secret");
    canaries.push(bSecret);
    await startOf(rig, b, { SCENARIO: "idle", OTHERSECRET: bSecret, SANDBOX_PY: "/none" });
    await reportOf(b.started as NonNullable<Install["started"]>);
    bData = serviceDirs(state, { install_id: b.id, generation: 1 }).dataDir;
    const bBytes = canary("b-data");
    writeFileSync(path.join(bData, "secret.txt"), bBytes);
    canaries.push(bBytes);
  }, 90_000);
  afterAll(async () => {
    await stopInstall(b);
    for (const server of servers) server.close();
    removeRig(rig);
  }, 60_000);

  const bPid = (): number => (b.started?.child.pid as number);
  const base = (): Record<string, string> => ({ CONTROL: canary("control"), CANARIES: canaries.join(","), RUNNER_PID: String(process.pid), B_PID: String(bPid()), B_DATA: bData });

  it("S-2: cannot read another install by host path, dot-dot, a planted link or its process root, and finds none of its bytes", async () => {
    const aim = [path.join(bData, "secret.txt"), bData, path.join(path.dirname(bData), "run", "app.conn")];
    const report = await runScenario(rig, "paths", { ...base(), HOST_PATHS: aim.join(",") });
    for (const target of aim) expect(report["reads"][target]).toBe("ENOENT");
    expect(report["dotdot"]).toBe("ENOENT");
    expect(report["symlink"]).toBe("ENOENT");
    expect(report["procRoot"]).toBe("ENOENT");
    // positive control: the walk reads real files, and it finds A's own data
    expect(report["walk"]["files"]).toBeGreaterThan(50);
    expect(report["walk"]["found"]).toEqual([canary("control")]);
  });

  it("S-3: cannot read the home directory's credentials, the runner's state or its credential files", async () => {
    const report = await runScenario(rig, "paths", { ...base(), HOST_PATHS: hostFiles.join(",") });
    for (const file of hostFiles) expect(report["reads"][file], file).toBe("ENOENT");
    expect(report["walk"]["found"]).toEqual([canary("control")]);
  });

  it("S-4: sees only its own processes, whose first is bubblewrap's init with this service's own environment, and only the allow-listed mounts", async () => {
    const secrets = { RUNNER_PID: String(process.pid), SCENARIO: "proc" };
    const report = await runScenario(rig, "proc", secrets);
    expect(report["pids"].length).toBeLessThanOrEqual(3);
    expect(report["runnerVisible"]).toBe(false);
    expect(report["pids"]).not.toContain(String(bPid()));
    const names = new Set((report["environ"] as string[]).map((l) => l.split("=")[0]));
    expect([...names].sort()).toEqual(["FX_APP_DATA_DIR", "FX_APP_LISTEN_FD", "HOME", "LANG", "NODE_ENV", "RUNNER_PID", "SANDBOX_PY", "SCENARIO", "TMPDIR", "TZ"]);
    expect(report["environ"]).toContain(`RUNNER_PID=${String(process.pid)}`);
    expect(report["cmdline"]).not.toContain(String(process.pid));
    const mounts = report["mounts"] as string[];
    for (const mount of mounts) expect(mount.startsWith("/home") || mount.startsWith("/run") || mount.startsWith("/var") || mount.startsWith("/sys") || mount.startsWith("/root"), mount).toBe(false);
    for (const mount of ["/app", "/data", "/tmp", "/proc", "/dev"]) expect(mounts).toContain(mount);
  });

  it("S-5: cannot write outside /data; /data survives a restart, /tmp does not, and the host is unchanged", async () => {
    const list = (dir: string, out: string[] = []): string[] => {
      for (const name of readdirSync(dir).sort()) {
        const full = path.join(dir, name);
        const info = lstatSync(full);
        out.push(`${full}:${info.size}:${info.mtimeMs}`);
        if (info.isDirectory() && !full.endsWith(`${path.sep}data`) && !full.endsWith(`${path.sep}run`)) list(full, out);
      }
      return out;
    };
    const install = newInstall();
    const before = list(state);
    const first = await runScenario(rig, "writes", { STATE_PATH: state }, {}, install);
    await stopInstall(install);
    const second = await runScenario(rig, "writes", { STATE_PATH: state }, {}, install);
    await stopInstall(install);
    for (const [target, err] of Object.entries({ ...first["refused"] } as Record<string, string>)) expect(["EROFS", "ENOENT", "EACCES"], target).toContain(err);
    expect(first["refused"]["/x"]).toBe("EROFS");
    expect(first["refused"]["/app/x"]).toBe("EROFS");
    expect(first["dataWrite"]).toBe("ok");
    expect(first["dataKept"]).toBe(false);
    expect(second["dataKept"]).toBe(true);
    expect(second["tmpSurvived"]).toBe(false);
    // everything outside this install's own directory: the state files and install B's whole tree
    const outside = (l: string): boolean => !l.includes(install.id) && !l.startsWith(path.join(state, "app-backends:")) && (!l.includes("/app-backends/") || l.includes(b.id));
    expect(list(state).filter(outside)).toEqual(before.filter(outside));
    expect(readFileSync(path.join(serviceDirs(state, { install_id: install.id, generation: 1 }).dataDir, "keep"), "utf8")).toBe("kept");
  });

  it("S-6: has no network: every socket family but Unix is refused, nothing on the host is reachable, and Unix sockets of its own still work", async () => {
    const report = await runScenario(rig, "net", { CANARY_PORT: String(tcpPort), CANARY_ABSTRACT: `@fx-canary-${tag}`, CANARY_SOCK: path.join(rig.dir, "xdg", "bus") });
    expect(report["udp4"]).toBe("EPERM");
    expect(report["udp6"]).toBe("EPERM");
    expect(report["listen"]).toBe("EPERM");
    expect(report["interfaces"]).not.toBe("ok");
    expect(report["hostPort"]).not.toBe("ok");
    expect(report["abstract"]).not.toBe("ok");
    expect(report["pathSocket"]).toBe("ENOENT");
    expect(report["lookup"]).not.toBe("ok");
    expect(report["unixListen"]).toBe("ok");
    expect(hits).toEqual({ tcp: 0, abstract: 0, sock: 0 });
  });

  it("S-7: a fork and thread bomb stops at the task limit, the runner stays responsive, the other install still answers, and the stop empties the cgroup", async () => {
    const install = newInstall();
    const started = await startOf(rig, install, { SCENARIO: "fork", SANDBOX_PY: "/none" }, { limits: { ...LIMITS, tasks: 32 } });
    const delay = monitorEventLoopDelay({ resolution: 20 });
    delay.enable();
    let peak = 0;
    let max = 0;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 100));
      peak = Math.max(peak, (await cgroupNumber(started.unit, "pids.current")) ?? 0);
      max = (await cgroupNumber(started.unit, "pids.max")) ?? max;
    }
    delay.disable();
    expect(max).toBe(32);
    expect(peak).toBeGreaterThan(8);
    expect(peak).toBeLessThanOrEqual(32);
    expect(delay.max / 1e6).toBeLessThan(200);
    expect(await connectPong((b.started as NonNullable<Install["started"]>).socketPath)).toBe("pong\n");
    await stopInstall(install);
    expect(await procsOf(started.unit)).toEqual([]);
  });

  it("S-15: no privilege can be gained: new namespaces, setns, ptrace, keyring, bpf, perf, io_uring and mount are refused, and the status shows no capability", async () => {
    const report = await runScenario(rig, "priv");
    for (const [name, value] of Object.entries(report["calls"] as Record<string, number>)) expect(EPERM_OR_NOSYS, name).toContain(value);
    for (const family of ["inet", "inet6", "netlink", "packet", "vsock"]) expect(report["sockets"][family], family).toBe(1);
    expect(report["sockets"]["unix"]).toBe("ok");
    expect(report["capEff"]).toBe("0000000000000000");
    expect(report["noNewPrivs"]).toBe("1");
    expect(report["seccomp"]).toBe("2");
    expect(report["euid"]).toBe(1000);
  });

  it("S-16: kill(-1) from one install ends its own processes only", async () => {
    const install = newInstall();
    const started = await startOf(rig, install, { SCENARIO: "killall", SANDBOX_PY: "/none" });
    await Promise.race([started.exited, new Promise((r) => setTimeout(r, 15_000))]);
    expect(started.child.exitCode !== null || started.child.signalCode !== null).toBe(true);
    for (let i = 0; i < 50 && (await procsOf(started.unit)).length > 0; i++) await new Promise((r) => setTimeout(r, 100));
    expect(await procsOf(started.unit)).toEqual([]);
    expect(await connectPong((b.started as NonNullable<Install["started"]>).socketPath)).toBe("pong\n");
    await stopInstall(install);
  });

  it("S-17: inherits no descriptor of the runner: only 0 to 2, the listening socket on 3 and the engine's own", async () => {
    const report = await runScenario(rig, "fds");
    const fds = new Map<string, string>(report["fds"]);
    expect(fds.get("0")).toBe("/dev/null");
    expect(fds.get("1")).toMatch(/^(pipe|socket):/);
    expect(fds.get("2")).toMatch(/^(pipe|socket):/);
    expect(fds.get("3")).toMatch(/^socket:/);
    for (const [fd, target] of fds) if (Number(fd) > 3) expect(target, `fd ${fd}`).toMatch(/^(anon_inode:|pipe:|socket:|closed$)/);
    for (const target of fds.values()) expect(target.startsWith(state) || target.startsWith(home) || target.includes(rig.dir)).toBe(false);
  });

  it("FA-12.1 and 9.1: the limit probe passes on this machine with a real scope read back, and the self-probe passes through the production launch", async () => {
    const probe = limitsProbe as Extract<NonNullable<typeof limitsProbe>, { ok: true }>;
    expect(probe.ok).toBe(true);
    for (const program of Object.values(probe.tools)) expect(path.isAbsolute(program), program).toBe(true);
    const result = await selfProbeService({
      limits: probe, stateDir: state, random: () => randomUUID(),
      stage: async (job, script) => {
        const { bundleDir, dataDir } = serviceDirs(state, job);
        mkdirSync(path.join(bundleDir, "server-dist"), { recursive: true, mode: 0o700 });
        mkdirSync(dataDir, { recursive: true, mode: 0o700 });
        writeFileSync(path.join(bundleDir, "server-dist", "probe.cjs"), script);
        return { cleanup: () => rmSync(path.dirname(dataDir), { recursive: true, force: true }) };
      },
      run: (command, args, env, cwd, timeoutMs, tailChars, signal, feed) => runInstall(spawn, command, args, env, cwd, timeoutMs, tailChars, signal, feed),
    });
    expect(result).toEqual({ ok: true });
  });

  it("S-18: a SysV segment and a POSIX queue made by one install are invisible to another", async () => {
    const key = String(0x46580000 + (Math.floor(Math.random() * 0xffff)));
    const ids = { IPC_KEY: key, IPC_MQ: `/fxq${tag}` };
    const a = newInstall();
    const made = await runScenario(rig, "ipc-make", ids, {}, a);
    try {
      expect(made["shm"]).toBeGreaterThanOrEqual(0);
      expect(made["same"]).toBe(true);
      expect(made["mq"]).toBeGreaterThanOrEqual(0);
      const look = await runScenario(rig, "ipc-look", ids);
      expect(look["shm"]).toBe(-1);
      expect(look["shmErrno"]).toBe(2);
      expect(look["mq"]).toBe(-1);
      expect(look["mqErrno"]).toBe(2);
    } finally {
      await stopInstall(a);
    }
  });
});

/**
 * Forge FA-13d: the JWKS snapshot directory is bound read-only into the service. One file there is shared by every install, so a backend that could change it could forge calls to all the others.
 * This runs the real launch path with the snapshot bound and asserts what the service can and cannot do to it. Like the suite above it skips only where bubblewrap cannot run and is not required: with `FX_REQUIRE_BWRAP=1` (or on CI under Node 22) an unusable rig fails the file (serviceRig.ts).
 */
const jwksText = (kid: string): string => {
  const x = (generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }) as { x: string }).x;
  return serializeJwks(parseJwks(Buffer.from(JSON.stringify({ keys: [{ kty: "OKP", crv: "Ed25519", x, kid, alg: "EdDSA", use: "sig" }] }))) as never);
};

describe.skipIf(suiteMaySkip(usable))("the JWKS snapshot bound read-only into a service", () => {
  let jrig: Rig;
  let dir: string;
  const jwksInstall = newInstall();
  beforeAll(() => {
    jrig = buildRig();
    dir = jwksDir(jrig.stateDir);
  }, 60_000);
  afterAll(async () => {
    await stopInstall(jwksInstall);
    removeRig(jrig);
  }, 60_000);
  const b64 = (text: string): string => Buffer.from(text).toString("base64");

  it("reads the file back byte for byte, refuses every change with EROFS, and sees a rename-over done on the host", async () => {
    const first = jwksText("app.2026-12");
    const second = jwksText("app.2027-01");
    writeJwksFile(dir, first);
    const started = await startOf(jrig, jwksInstall, { SCENARIO: "jwks", SANDBOX_PY: "/none" }, { jwks: { dir, issuer: "https://cloud.example" } });
    const seen = (await reportOf(started))["jwks"] as Record<string, unknown>;
    expect(seen["file"]).toBe(JWKS_MOUNT_FILE);
    expect(seen["content"]).toBe(b64(first));
    expect(seen["env"]).toEqual({ audience: `fx-app-backend:${jwksInstall.id}`, issuer: "https://cloud.example" });
    for (const attempt of ["write", "append", "create", "rename", "renameOver", "unlink", "chmodFile", "chmodDir", "mkdir"]) expect(seen[attempt], attempt).toBe("EROFS");
    expect(seen["after"]).toBe(true);
    expect(seen["names"]).toEqual(["jwks.json"]);
    // nothing the service tried reached the host
    expect(readdirSync(dir)).toEqual(["jwks.json"]);
    expect(readFileSync(path.join(dir, "jwks.json"), "utf8")).toBe(first);
    expect(lstatSync(dir).mode & 0o777).toBe(0o700);
    // the runner's own refresh (a new file renamed over the old) is visible through the directory bind, in the running service
    writeJwksFile(dir, second);
    for (let i = 0; i < 100 && !started.stdout().includes("jwksChanged"); i++) await new Promise((r) => setTimeout(r, 100));
    const changed = started.stdout().split("\n").filter((l) => l.startsWith("R:")).map((l) => JSON.parse(l.slice(2)) as Record<string, unknown>).find((r) => r["jwksChanged"] !== undefined);
    expect(changed?.["jwksChanged"]).toBe(b64(second));
    expect(changed?.["names"]).toEqual(["jwks.json"]);
  }, 120_000);
});
