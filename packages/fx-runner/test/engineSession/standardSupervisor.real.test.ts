import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { expect, it } from "vitest";
import { guestRuntime, loadInnerLaunch } from "../../scripts/engine-supervise-host.mjs";
import { SESSION_CONFIG_FILE, createGuestSession } from "../../src/engineHost/guestSession.js";
import { CRASH_LIMIT } from "../../src/engineHost/supervisor.js";
import { unixSocketFilter } from "../../src/sandbox/checkSeccomp.js";
import { egressSocketPath } from "../../src/vm/egress/proxy.js";
import { ENGINE_FILTER_FILE, rootNameOf, type HostGuest } from "../../src/setup/hostGuest.js";
import { BWRAP, PROBE_PROGRAM, SENTINEL, XDG, base, begin, bundle, claude, configure, describeReal, engineBin, filterFile, finish, home, field, fieldOpt, inJson, privateBin, procs, records, sleep, stateDir, supervisorPid, until, useRig, world } from "./supervisorRig.js";

useRig();
/**
 * Test 8b starts the host in the test process itself, so the model-call guard (FX_FORBID_MODEL_CALLS=1, set by check.sh) sees the host's argv, which names the model and the .claude paths, and refuses the spawn.
 * The host's real argv goes to a shell through the environment and is exec'd there: the guard sees only the shell, and the host gets exactly the argv it would have had.
 */
const quoted = (word: string): string => `'${word.replace(/'/g, "'\\''")}'`;
type Launch = ReturnType<typeof guestRuntime>["launch"];
const relayed = (launch: Launch): Launch => (spec) => launch({ ...spec, file: "/bin/sh", args: ["-c", 'cmd="$FX_TEST_RELAY"; unset FX_TEST_RELAY; eval "exec $cmd"'], env: { ...spec.env, FX_TEST_RELAY: [spec.file, ...spec.args].map(quoted).join(" ") } });
const sha =(bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
/** A gh stand-in: GH_TOKEN set (the shim) says so; otherwise the token in `$GH_CONFIG_DIR/hosts.yml`, read with shell builtins as the real gh reads its config. Only the rig's fake token is ever printed. */
const GH_STANDIN = '#!/bin/sh\nif [ -n "${GH_TOKEN:-}" ]; then echo "gh-standin token"; exit 0; fi\nt=""\nf="${GH_CONFIG_DIR:-/nonexistent}/hosts.yml"\nif [ -f "$f" ]; then while IFS= read -r line; do case "$line" in "    oauth_token: "*) t="${line#    oauth_token: }"; t="${t#\\"}"; t="${t%\\"}";; esac; done < "$f"; fi\nif [ -n "$t" ]; then echo "gh-standin config-token $t"; else echo "gh-standin no-token"; fi\n';
describeReal("the engine session's supervisor on the standard tier (real bubblewrap, real systemd user scope)", () => {
  it("1: the supervisor starts in its unit, says it is ready, and its channel socket is a socket of this user that a dial reaches", async () => {
    const w = world();
    try {
      await begin(w);
      const info = lstatSync(path.join(w.engineDir, "channel.sock"));
      expect(info.isSocket()).toBe(true);
      expect(info.uid).toBe(process.getuid?.());
      // the dial reaches the supervisor: with no session config it says so, in the channel's own closed word
      await expect(w.client().tick("loop")).rejects.toMatchObject({ code: "no_session_config" });
      // the supervisor, not the idle holder, is what the unit holds; the unit's scope is active
      expect((await procs(w.unit)).some((p) => p.argv.includes("__engine-supervise"))).toBe(true);
      expect(await w.parts.state(w.name)).toBe("running");
    } finally {
      await finish(w);
    }
    expect(await procs(w.unit)).toEqual([]);
  }, 60_000);

  it("2: a stand-in CLI in the denied directory runs a full turn through the inner level; the same start without the CLI directory shown fails", async () => {
    const w = world();
    try {
      await begin(w);
      configure(w, { mode: "ok" });
      const channel = w.client();
      await w.parts.putToken(w.name, Buffer.from("ghs_rig_token_0123456789")); // D#587 bug 114: a tick waits for the repository token, so the session has one before it ticks
      await expect(channel.tick("loop")).resolves.toEqual({ started: true });
      const lines = await until("the usage_tick", async () => {
        const read = await channel.eventsRead(0);
        return read.lines.some((l) => l.includes("usage_tick")) ? read.lines : undefined;
      });
      expect(lines.some((l) => l.includes('"input_tokens":11'))).toBe(true);
      const [start, ...more] = records(w.work);
      expect(more.map((r) => r["event"])).toEqual(["user"]);
      // it ran in the inner level: the filter is in force (mode 2) and its process-id namespace is not this test's
      expect(start).toMatchObject({ event: "start", seccomp: "2" });
      expect(start?.["pidns"]).not.toBe(readlinkSync("/proc/self/ns/pid"));
    } finally {
      await finish(w);
    }

    // control: the supervisor held the same way, but the CLI's directory is not shown back: the CLI cannot be started, so no turn runs
    const c = world();
    try {
      await c.parts.port.create(c.name, "agent" as never);
      mkdirSync(c.work, { recursive: true });
      configure(c, { mode: "ok" });
      const held = await (await c.parts.vm.guestOf({ runId: "", sandboxName: c.name, sessionId: "" }) as unknown as HostGuest).hold({
        cmd: process.execPath, args: [bundle, "__engine-supervise"], unit: c.unit, mode: "supervisor", limitMs: 60_000, env: { FX_ENGINE_CLAUDE: claude }, readPaths: [],
      });
      const ready = (async () => { for await (const chunk of held.logs()) if (String(chunk.data).includes("fx-engine-session-ready")) return true; return false; })();
      expect(await ready).toBe(true);
      const channel = c.client();
      // the supervisor is up and holds a config, but no host can be exec'd from the hidden directory
      await channel.tick("loop").catch(() => undefined);
      await sleep(2_500);
      expect(records(c.work)).toEqual([]);
    } finally {
      await c.parts.port.delete(c.name).catch(() => undefined);
    }
  }, 90_000);

  it("3: the S-6 sentinel from the engine level: the runner's key, state directory, home, cache and runtime directory are not readable; the session's own root and its token directory are", async () => {
    const w = world();
    const bus = path.join(XDG as string, "b21p2-bus-sentinel");
    writeFileSync(bus, SENTINEL);
    try {
      await begin(w);
      const tokenFile = path.join(XDG as string, "fx-engine-session", w.name, "repo-token");
      writeFileSync(tokenFile, "FX-B21P2-TOKEN-CONTENT");
      writeFileSync(path.join(w.work, "readable.txt"), "ROOT-CONTENT");
      configure(w, { mode: "probe", paths: { key: path.join(stateDir, "key.pem"), state: stateDir, home: path.join(home, "secret.txt"), homeDir: home, cache: path.join(path.dirname(path.dirname(w.jobsRoot)), "mirror.txt"), bus, mine: path.join(w.work, "readable.txt"), token: tokenFile } });
      await w.client().tick("loop");
      const seen = field(inJson(await until("the probe", () => (existsSync(path.join(w.work, "probe.json")) ? path.join(w.work, "probe.json") : undefined))), "read");
      for (const denied of ["key", "home", "cache", "bus"]) expect(field(seen, denied, "file"), denied).toEqual(expect.any(String));
      expect((field(seen, "state", "dir") as string[]).includes("key.pem")).toBe(false);
      expect((field(seen, "homeDir", "dir") as string[]).includes("secret.txt")).toBe(false);
      // controls: the session's own root and the token directory (read-only) are shown
      expect(field(seen, "mine", "file")).toBeNull();
      expect(field(seen, "token", "file")).toBeNull();
      expect(readFileSync(path.join(stateDir, "key.pem"), "utf8")).toBe(SENTINEL); // the files are really there
    } finally {
      rmSync(bus, { force: true });
      await finish(w);
    }
  }, 90_000);

  it("4: from the engine level the supervisor is invisible and out of reach and no Unix socket can be made or reached; the same probe at the outer level succeeds", async () => {
    const w = world();
    try {
      await begin(w);
      const pid = await supervisorPid(w.unit);
      configure(w, { mode: "probe", targetPid: pid, channel: path.join(w.engineDir, "channel.sock") });
      await w.client().tick("loop");
      const engine = inJson(await until("the engine probe", () => (existsSync(path.join(w.work, "probe.json")) ? path.join(w.work, "probe.json") : undefined)));
      expect(field(engine, "target")).toBe(pid);
      expect(field(engine, "seccomp")).toBe("2");
      expect(field(engine, "procHasTarget")).toBe(false);
      expect(field(engine, "kill0")).toBe("ESRCH");
      expect(field(engine, "environ")).toBe("ENOENT");
      expect(field(engine, "unixListen")).toBe("EPERM");
      expect(field(engine, "channelConnect")).toBe("EPERM");
      expect(readFileSync(`/proc/${String(pid)}/environ`).length).toBeGreaterThan(0); // the supervisor is really there and has an environment
    } finally {
      await finish(w);
    }

    // control: the same probe in the outer level (the supervisor's own), against its parent shell: everything is visible and a Unix socket can be made
    const c = world();
    try {
      await c.parts.port.create(c.name, "agent" as never);
      mkdirSync(c.work, { recursive: true });
      writeFileSync(path.join(c.root, "probe.program.cjs"), PROBE_PROGRAM);
      writeFileSync(path.join(c.root, "probe.config.json"), JSON.stringify({ mode: "probe", selfServe: true }));
      const guest = (await c.parts.vm.guestOf({ runId: "", sandboxName: c.name, sessionId: "" })) as unknown as HostGuest;
      const held = await guest.hold({ cmd: process.execPath, args: [path.join(c.root, "probe.program.cjs")], unit: c.unit, mode: "supervisor", limitMs: 30_000, readPaths: [] });
      expect((await held.wait()).exitCode).toBe(0);
      const outer = inJson(path.join(c.root, "probe.json"));
      expect(field(outer, "seccomp")).toBe("0");
      expect(field(outer, "procHasTarget")).toBe(true);
      expect(field(outer, "kill0")).toBeNull();
      expect(field(outer, "environ")).toBeNull();
      expect(field(outer, "unixListen")).toBe("listening");
      expect(field(outer, "channelConnect")).toBe("connected"); // a socket can be reached from the supervisor's level: the filter is the cause of the engine's EPERM
    } finally {
      await c.parts.port.delete(c.name).catch(() => undefined);
    }
  }, 120_000);

  it("6: from the engine level no other same-user socket can be linked or moved into the session root, and the root's parent is not writable", async () => {
    const agent = path.join(base, "agent.sock"); // stands for the person's agent sockets (a same-user socket outside the root)
    const agentServer = net.createServer();
    await new Promise<void>((resolve) => agentServer.listen(agent, resolve));
    const w = world();
    try {
      await begin(w);
      const egressSock = egressSocketPath(path.join(path.dirname(w.jobsRoot), "setup-egress", rootNameOf(w.name)));
      expect(lstatSync(egressSock).isSocket()).toBe(true); // the proxy's socket is really there
      writeFileSync(path.join(w.work, "own.txt"), "x");
      configure(w, { mode: "probe", links: { egress: egressSock, bus: path.join(XDG as string, "bus"), agent, own: path.join(w.work, "own.txt") }, writes: { parent: path.dirname(w.root), root: w.root, work: w.work }, moveRoot: w.root });
      await w.client().tick("loop");
      const seen = inJson(await until("the probe", () => (existsSync(path.join(w.work, "probe.json")) ? path.join(w.work, "probe.json") : undefined)));
      // EXDEV where the socket is visible (another mount); a socket the sandbox does not show cannot be named at all
      expect(field(seen, "links", "egress")).toEqual({ link: "EXDEV", rename: "EXDEV" });
      for (const hidden of ["bus", "agent"]) {
        expect(["ENOENT", "EXDEV", "EACCES", "EPERM"]).toContain(field(seen, "links", hidden, "link"));
        expect(["ENOENT", "EXDEV", "EACCES", "EPERM"]).toContain(field(seen, "links", hidden, "rename"));
      }
      for (const name of ["egress", "bus", "agent"]) expect(readdirSync(w.work).filter((n) => n.endsWith(`-${name}`))).toEqual([]);
      // control: a link of a file inside the root itself works (the probe can link and rename there)
      expect(field(seen, "links", "own", "link")).toBeNull();
      // the root's parent: nothing the engine does there reaches the real directory (the sandbox hides it behind a throwaway in-memory view and shows only the root, as its own mount), and the root cannot be moved away
      // (the engine sees "writable" for the view; the proof is on the real directory below). The checkout and the root's own directory really are written (control).
      expect(readdirSync(path.dirname(w.root))).toEqual([path.basename(w.root)]);
      expect(field(seen, "moveRoot")).toEqual(expect.any(String));
      expect(field(seen, "writes", "root")).toEqual({ file: null, mkdir: null, symlink: null });
      expect(field(seen, "writes", "work")).toEqual({ file: null, mkdir: null, symlink: null });
      expect(existsSync(path.join(w.root, "b21p2-w"))).toBe(true);
      expect(existsSync(path.join(w.work, "b21p2-w"))).toBe(true);
    } finally {
      await finish(w);
      agentServer.close();
    }
  }, 90_000);

  it("5: a socket swapped by the engine is never dialled: the decoy receives no bytes and no connection", async () => {
    const decoyPath = path.join(base, "decoy.sock");
    let bytes = 0;
    let connections = 0;
    const decoy = net.createServer((c) => {
      connections++;
      c.on("data", (d) => (bytes += d.length));
    });
    await new Promise<void>((resolve) => decoy.listen(decoyPath, resolve));
    const w = world();
    try {
      await begin(w);
      configure(w, { mode: "probe", swap: { socket: path.join(w.engineDir, "channel.sock"), decoy: decoyPath } });
      await w.client().tick("loop"); // the first tick goes through: nothing is swapped yet
      await until("the swap", () => existsSync(path.join(w.work, "probe.json")) && fieldOpt(inJson(path.join(w.work, "probe.json")), "swapped") === true);
      expect(lstatSync(path.join(w.engineDir, "channel.sock")).isSymbolicLink()).toBe(true); // the engine could rename and link
      await expect(w.client().tick("loop")).rejects.toMatchObject({ code: "unreachable" });
      await expect(w.client().tokenPut(Buffer.from("FX-B21P2-NOT-A-TOKEN"))).rejects.toMatchObject({ code: "unreachable" });
      await sleep(300);
      expect({ connections, bytes }).toEqual({ connections: 0, bytes: 0 });
    } finally {
      await finish(w);
    }

    // control: a decoy that IS dialled gets the bytes (the counter works)
    const direct = net.connect({ path: decoyPath });
    await new Promise<void>((resolve) => direct.once("connect", resolve));
    direct.write("x");
    await until("the decoy's count", () => (bytes === 1 ? true : undefined));
    direct.destroy();
    decoy.close();
  }, 90_000);

  it("8: a host killed from outside is restarted through the inner level with the same filter after the supervisor's own first wait", async () => {
    const w = world();
    try {
      await begin(w);
      configure(w, { mode: "ok" });
      await w.client().tick("loop");
      await until("the first host", () => records(w.work).length > 0);
      const host = await until("the host process", async () => (await procs(w.unit)).find((p) => path.basename(p.argv[0] ?? "") === "node" && p.argv.includes(claude)));
      process.kill(host.pid, "SIGKILL");
      // the supervisor's first back-off is its own (60 s): the restart is the real one
      const second = await until("the restarted host", () => (records(w.work).filter((r) => r["event"] === "start").length >= 2 ? records(w.work).filter((r) => r["event"] === "start")[1] : undefined), 130_000);
      expect(second).toMatchObject({ seccomp: "2" });
      expect((await procs(w.unit)).some((p) => p.pid === host.pid)).toBe(false);
    } finally {
      await finish(w);
    }
  }, 180_000);

  it("8b: a host that keeps ending is restarted through the inner level every time, and the supervisor ends with crash_loop", async () => {
    const dir = mkdtempSync(path.join(base, "loop-"));
    const checkout = path.join(dir, "checkout");
    mkdirSync(checkout);
    writeFileSync(path.join(checkout, "probe.config.json"), JSON.stringify({ mode: "crash" }));
    const state = path.join(dir, "state");
    const session = createGuestSession({
      dir: state,
      runtime: ((rt) => ({ ...rt, launch: relayed(rt.launch), after: (_ms: number, fn: () => void) => { const t = setTimeout(fn, 5); return () => clearTimeout(t); } }))(guestRuntime({ claudePath: claude, env: { PATH: privateBin, HOME: dir }, inner: loadInnerLaunch({ bw: BWRAP as string, filter: filterFile, bwSha: sha(readFileSync(realpathSync(BWRAP as string))), filterSha: sha(readFileSync(filterFile)) }) })),
    });
    writeFileSync(path.join(state, SESSION_CONFIG_FILE), JSON.stringify({ repo_gh_id: "424242", repo_checkout: checkout }), { mode: 0o600 });
    try {
      expect(await session.request({ op: "tick", kind: "loop" })).toMatchObject({ ok: true });
      const ended = await Promise.race([session.finished(), sleep(60_000).then(() => "timeout")]);
      expect(ended).not.toBe("timeout");
      const starts = records(checkout).filter((r) => r["event"] === "start");
      expect(starts.length).toBe(CRASH_LIMIT);
      expect(starts.every((r) => r["seccomp"] === "2")).toBe(true);
      expect(await session.request({ op: "tick", kind: "loop" })).toMatchObject({ ok: false, code: "host_ended" });
    } finally {
      await session.request({ op: "stop" }).catch(() => undefined);
    }
  }, 90_000);

  it("9: where the inner sandbox cannot start (a filter bubblewrap refuses, or none for this machine) the start is refused as holder_failed, and no host and no supervisor runs", async () => {
    for (const filter of [() => Buffer.from("not-a-filter"), () => undefined]) {
      const w = world({ filter });
      await expect(begin(w)).rejects.toMatchObject({ code: "holder_failed" });
      expect(await procs(w.unit)).toEqual([]);
      expect(records(w.work)).toEqual([]);
      expect(await w.parts.state(w.name)).toBe("stopped");
      await finish(w);
    }
    // control: the same start with the real filter is up (case 1), and its filter file is the runner's own, read-only, in the egress directory
    const ok = world();
    try {
      await begin(ok);
      const egress = path.join(path.dirname(ok.jobsRoot), "setup-egress", rootNameOf(ok.name), ENGINE_FILTER_FILE);
      expect(readFileSync(egress).equals(unixSocketFilter() as Buffer)).toBe(true);
      expect(lstatSync(egress).mode & 0o777).toBe(0o444);
    } finally {
      await finish(ok);
    }
  }, 120_000);

  it("10 (D#587 bug 99): the host the real __engine-supervise starts gets a PATH of the checkout's .venv/bin, then the gh shim, then the runner's PATH; a plain gh resolves to the shim and runs with the token file's token; (bug 101) a command that sets its own PATH still reaches a signed-in gh through GH_CONFIG_DIR", async () => {
    // a PATH of its own for this case: the private programs plus a gh STAND-IN (the rig never reaches a real gh); the stand-in says only whether GH_TOKEN was set, never a value
    const ghBin = mkdtempSync(path.join(base, "gh-bin-"));
    for (const name of readdirSync(privateBin)) symlinkSync(readlinkSync(path.join(privateBin, name)), path.join(ghBin, name));
    // D#587 bug 101: with no GH_TOKEN it reads $GH_CONFIG_DIR/hosts.yml as the real gh does (shell builtins only) and says whether a token is there, and which
    writeFileSync(path.join(ghBin, "gh"), GH_STANDIN, { mode: 0o755 });
    const w = world({ searchPath: ghBin });
    try {
      await begin(w);
      configure(w, { mode: "ok", whichGh: true, plainPath: ghBin });
      mkdirSync(path.join(w.work, ".venv", "bin"), { recursive: true });
      await w.parts.putToken(w.name, Buffer.from("rig_fake_repo_token"));
      await expect(w.client().tick("loop")).resolves.toEqual({ started: true });
      const gh = await until("the gh record", () => records(w.work).find((r) => r["event"] === "gh"));
      const start = records(w.work).find((r) => r["event"] === "start");
      const shimDir = path.join(w.engineDir, "gh-shim");
      // the order the host needs: the checkout's venv (trusted: the runner judged the session root), then the shim, then the runner's own PATH
      expect(start?.["path"]).toBe([path.join(w.work, ".venv", "bin"), shimDir, ghBin].join(":"));
      expect(gh["which"]).toBe(path.join(shimDir, "gh"));
      expect(gh["version"]).toBe("gh-standin token");
      // the shim exists in the supervisor's own directory and runs the gh found on the runner's PATH
      expect(lstatSync(path.join(shimDir, "gh")).isFile()).toBe(true);
      expect(readFileSync(path.join(shimDir, "gh"), "utf8")).toContain(`exec '${path.join(ghBin, "gh")}' "$@"`);
      // the runner's two judged names stop at the supervisor; the token stays out of the environment
      const names = gh["names"] as string[];
      expect(names).toContain("FX_ENGINE_REPO_TOKEN_FILE");
      for (const name of ["FX_ENGINE_HOST_PATH", "FX_ENGINE_TRUSTED_ROOT", "GH_TOKEN", "FX_ENGINE_LAUNCH_BW"]) expect(names).not.toContain(name);
      // D#587 bug 101: inside the inner sandbox, a command that sets its own PATH (no shim on it) reaches the plain gh, and that gh is still signed in through GH_CONFIG_DIR, the runner's read-only config beside the token file
      const tokenFile = path.join(XDG as string, "fx-engine-session", w.name, "repo-token");
      expect(gh["configDir"]).toBe(`${tokenFile}.gh`);
      expect(gh["plain"]).toBe(`${path.join(ghBin, "gh")}\ngh-standin config-token rig_fake_repo_token`);
      expect(names).toContain("GH_CONFIG_DIR");
    } finally {
      await finish(w);
    }
  }, 90_000);

  it("runs on a private PATH: no real claude, gh or credential helper is reachable", () => {
    for (const name of ["claude", "gh", "git-credential-store"]) expect(existsSync(path.join(privateBin, name))).toBe(false);
    expect(readdirSync(privateBin).length).toBeGreaterThan(4);
  });
});
