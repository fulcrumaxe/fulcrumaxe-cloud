import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { createMachineJobDispatcher } from "../../src/daemon/machineJobs.js";
import { buildWorkspaceArchive } from "../../src/daemon/vmArchive.js";
import type { StateCarryClient } from "../../src/engineSession/carryClient.js";
import { createEngineSessionHandlers } from "../../src/engineSession/lifecycle.js";
import { createOperateMark } from "../../src/engineSession/operateMark.js";
import { sessionHandlersFor } from "../../src/engineSession/standardTier.js";
import { rootNameOf, type HostGuest } from "../../src/setup/hostGuest.js";
import { JOB_KEYRING, RUNNER_ID, signedJob } from "../helpers/machineJobFixture.js";
import { fixtureRepo, hostDeps } from "../vm/workspace/helpers.js";
import { guestRuntime, loadInnerLaunch } from "../../scripts/engine-supervise-host.mjs";
import { BWRAP, PROBE_PROGRAM, base, begin, claude, filterFile, privateBin, configure, describeReal, engineBin, finish, field, inJson, moveBetweenOwnScopes, procs, requireReal, records, until, useRig, world, type World } from "./supervisorRig.js";
import { compactSession, sessionJob, start } from "./sessionRig.js";

/**
 * D#587 bug 21, the hardening cases of the Ruling 115 proof (real bubblewrap, real systemd user scope; the stand-in CLI and the rig are the ones of `standardSupervisor.real.test.ts`): the engine level cannot rearrange the directories the
 * supervisor resolves its launch from, a restarted host still runs under the filter, no process can leave the scope's cgroup, and a stop that names a state carry exports after the supervisor has ended.
 */
useRig();

describeReal("the engine session's supervisor on the standard tier: hardening (real bubblewrap, real systemd user scope)", () => {
  it("7: the engine level cannot rename or make entries above the binds, plant a filter or move the session's directories; after a crash the restarted host still cannot listen on a Unix socket (control: the session's own directory can be renamed)", async () => {
    const w = world();
    try {
      await begin(w);
      const cache = path.dirname(path.dirname(w.jobsRoot));
      const egressRoot = path.join(path.dirname(w.jobsRoot), "setup-egress");
      const egressDir = path.join(egressRoot, rootNameOf(w.name));
      mkdirSync(path.join(w.work, "own-dir"));
      configure(w, {
        mode: "probe",
        attack: {
          renames: { sessionsDir: path.dirname(w.jobsRoot), egressRoot, jobsRoot: w.jobsRoot },
          mkdirs: { cache, sessionsDir: path.dirname(w.jobsRoot), egressRoot, runUser: path.dirname(String(process.env["XDG_RUNTIME_DIR"])), cliParent: path.dirname(engineBin) },
          egressDir,
          control: path.join(w.work, "own-dir"),
        },
      });
      await w.client().tick("loop");
      const attack = inJson(await until("the attack", () => (existsSync(path.join(w.work, "attack.json")) ? path.join(w.work, "attack.json") : undefined)));
      for (const [name, code] of Object.entries(field(attack, "renames") as Record<string, unknown>)) expect(code, `rename ${name}`).toBe("EROFS");
      for (const [name, code] of Object.entries(field(attack, "mkdirs") as Record<string, unknown>)) expect(code, `mkdir in ${name}`).toBe("EROFS");
      expect(field(attack, "plant")).toBe("EROFS"); // no filter of the engine's own can be put where the supervisor reads one
      expect(field(attack, "control")).toBeNull(); // control: the same rename on a directory of the session's own root works
      expect(readFileSync(path.join(egressDir, "seccomp.bpf")).length).toBeGreaterThan(8); // the real filter on the host is untouched
      const first = inJson(path.join(w.work, "probe.json"));
      expect(field(first, "unixListen")).toBe("EPERM");

      // the host crashes (killed from outside): after the supervisor's own back-off the restarted host is filtered again
      const host = await until("the host process", async () => (await procs(w.unit)).find((p) => path.basename(p.argv[0] ?? "") === "node" && p.argv.some((a) => a.endsWith("/claude"))));
      const killedAt = Date.now();
      process.kill(host.pid, "SIGKILL");
      await until("the restarted host", () => (records(w.work).filter((r) => r["event"] === "start").length >= 2 ? true : undefined), 130_000);
      const again = await until("the restarted host's probe", () => {
        return statSync(path.join(w.work, "probe.json")).mtimeMs > killedAt ? inJson(path.join(w.work, "probe.json")) : undefined; // written again by the restarted host (its pid number alone could repeat: it is a new namespace)
      });
      expect(field(again, "seccomp")).toBe("2");
      expect(field(again, "unixListen")).toBe("EPERM");
    } finally {
      await finish(w);
    }
  }, 200_000);

  it("2: no process can write itself into another cgroup: from the engine level and from the supervisor's, its own scope's, its parent's and a sibling's cgroup.procs refuse; the same write between two scopes outside the sandbox works", async (ctx) => {
    const uid = String(process.getuid?.());
    const sibling = `/user.slice/user-${uid}.slice/user@${uid}.service/app.slice`;
    const w = world();
    try {
      await begin(w);
      configure(w, { mode: "probe", cgroup: { sibling } });
      await w.client().tick("loop");
      const inner = inJson(await until("the probe", () => (existsSync(path.join(w.work, "probe.json")) ? path.join(w.work, "probe.json") : undefined)));
      expect(field(inner, "seccomp")).toBe("2");
      for (const where of ["same", "parent", "sibling"]) expect(field(inner, "cgroup", where), `engine level, ${where}`).toEqual(expect.any(String));
    } finally {
      await finish(w);
    }
    const c = world();
    try {
      await c.parts.port.create(c.name, "agent" as never);
      mkdirSync(c.work, { recursive: true });
      writeFileSync(path.join(c.root, "probe.program.cjs"), PROBE_PROGRAM);
      writeFileSync(path.join(c.root, "probe.config.json"), JSON.stringify({ mode: "probe", cgroup: { sibling } }));
      const guest = (await c.parts.vm.guestOf({ runId: "", sandboxName: c.name, sessionId: "" })) as unknown as HostGuest;
      const held = await guest.hold({ cmd: process.execPath, args: [path.join(c.root, "probe.program.cjs")], unit: c.unit, mode: "supervisor", limitMs: 30_000, readPaths: [] });
      expect((await held.wait()).exitCode).toBe(0);
      const outer = inJson(path.join(c.root, "probe.json"));
      expect(field(outer, "seccomp")).toBe("0");
      for (const where of ["same", "parent", "sibling"]) expect(field(outer, "cgroup", where), `supervisor level, ${where}`).toEqual(expect.any(String));
    } finally {
      await c.parts.port.delete(c.name).catch(() => undefined);
    }
    // control: the same write, where it is allowed (from one transient user scope into another this case creates), moves a process: the "refused" results above mean something
    const control = await moveBetweenOwnScopes();
    if (!control.ok) {
      const message = `positive control could not run: ${control.reason}`;
      if (requireReal) throw new Error(message);
      process.stderr.write(`${message}\n`); // this vitest's skip() takes no note
      ctx.skip();
    }
  }, 120_000);

  it("a stop that names a state carry, with a real supervisor: the export runs once no process is left in the scope, and begin, the chunks and the seal carry the exported tar's own sha256", async () => {
    const w: World = world();
    const repo = fixtureRepo();
    const held = new Map<number, Buffer>();
    let begun: { bytes: number; chunks: number; sha256: string } | undefined;
    let sealed = false;
    const failed: string[] = [];
    let inScopeAtBegin: number | undefined;
    const carry: StateCarryClient = {
      async begin(_id, body) {
        inScopeAtBegin = (await procs(w.unit)).length;
        begun = body;
        return true;
      },
      async putChunk(_id, index, bytes) {
        held.set(index, Buffer.from(bytes));
        return true;
      },
      async seal() {
        sealed = true;
        return true;
      },
      async fail(_id, code) {
        failed.push(code);
        return true;
      },
      async imported() {
        return true;
      },
      async take() {
        return undefined;
      },
    };
    const reports: Array<Record<string, unknown> & { job_id: string }> = [];
    const host = hostDeps();
    const handlers = createEngineSessionHandlers({
      vm: w.parts.vm, port: () => w.parts.port, state: w.parts.state, wipeToken: w.parts.wipeToken, tier: "unit", minGuestMb: 1, carry,
      standardRelay: { check: () => undefined, placeholder: () => Buffer.from("placeholder-not-a-token") }, // a stand-in relay: this case only needs the credentials step to pass
      get paths() {
        return w.parts.paths();
      },
      get engineDir() {
        return path.join(path.dirname(w.parts.paths().workspace), ".fx-engine");
      },
      repos: { async open({ baseSha }) { return { mirrorDir: repo.mirror, workspace: "/srv/unused", archive: await buildWorkspaceArchive(host, repo.mirror, baseSha), release: async () => undefined }; } },
      repoOf: async () => ({ owner: "acme", name: "widgets" }),
      mark: createOperateMark({ stateDir: path.join(base, `mark-${String(w.id)}`), uid: process.getuid?.() as number, log: () => undefined }),
      runnerId: RUNNER_ID,
    });
    async function go(...list: Parameters<typeof signedJob>[0][]): Promise<void> {
      const claims = list.map((job) => ({ kind: "job" as const, signedJob: signedJob(job) }));
      const client = {
        machineJobClaim: async () => claims.shift() ?? { kind: "none" as const, retryAfter: 60 },
        setupProgress: async (): Promise<never> => {
          throw new Error("no setup");
        },
        machineJobProgress: async (id: string, body: unknown) => (reports.push({ ...(body as object), job_id: id }), { kind: "recorded" as const }),
      };
      const dispatcher = createMachineJobDispatcher({ client, keyring: JOB_KEYRING, runnerId: RUNNER_ID, now: () => new Date(), handlers: sessionHandlersFor({ microvm: undefined, standard: handlers }, () => "os_sandbox") ?? {}, sandboxEngine: () => "os_sandbox", log: () => undefined });
      for (let i = 0; i < list.length; i++) expect(await dispatcher.run()).toBe("handled");
    }
    const over = { requires_engine: "any", repo_gh_id: w.id };
    try {
      await go(start(repo.commit, false, 1, over));
      expect(compactSession(reports.splice(0)).at(-1)).toBe("done:ok@created");
      expect((await procs(w.unit)).some((p) => p.argv.includes("__engine-supervise"))).toBe(true);
      const team = path.join(w.engineDir, "team");
      mkdirSync(team, { recursive: true });
      writeFileSync(path.join(team, "note.txt"), "B21P2-CARRY-NOTE");
      await go(sessionJob("engine_session_stop", { reason: "move", operate_epoch: 1, carry: { id: "7a1d2c3e-4b5f-4a6b-8c7d-9e0f1a2b3c4d" } }, over));
      expect(compactSession(reports.splice(0)).at(-1)).toBe("done:ok");
      expect(failed).toEqual([]);
      expect(sealed).toBe(true);
      const tar = Buffer.concat([...held.keys()].sort((a, b) => a - b).map((i) => held.get(i) as Buffer));
      expect(begun?.chunks).toBe(held.size);
      expect(begun?.bytes).toBe(tar.length);
      expect(begun?.sha256).toBe(createHash("sha256").update(tar).digest("hex"));
      expect(tar.includes(Buffer.from("B21P2-CARRY-NOTE"))).toBe(true); // it is the session's state that was exported
      expect(inScopeAtBegin).toBe(0); // the supervisor, its host and the forwarder were all gone before the export began
      expect(await procs(w.unit)).toEqual([]);
    } finally {
      await finish(w).catch(() => undefined);
    }
  }, 120_000);

  // the host kill path reaches every process of an inner launch (outer bubblewrap, inner bubblewrap, host) even when the host ignores SIGTERM, and counts what is really left; the direct launch is the control
  for (const viaInner of [true, false]) {
    it(`killHost ends a host that ignores SIGTERM, ${viaInner ? "through the inner launch: the outer bubblewrap, the inner one and the host" : "control, started directly"}`, async () => {
      const dir = mkdtempSync(path.join(base, "kill-"));
      mkdirSync(path.join(dir, "co"));
      writeFileSync(path.join(dir, "co", "probe.config.json"), JSON.stringify({ mode: "ok", ignoreTerm: true }));
      const sha = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
      const innerLaunch = viaInner ? loadInnerLaunch({ bw: BWRAP as string, filter: filterFile, bwSha: sha(readFileSync(realpathSync(BWRAP as string))), filterSha: sha(readFileSync(filterFile)) }) : undefined;
      const env = { PATH: privateBin, HOME: dir };
      const rt = guestRuntime({ claudePath: claude, env, inner: innerLaunch });
      const handle = rt.launch({ file: claude, args: ["-p"], cwd: path.join(dir, "co"), env });
      await until("the host's start record", () => records(path.join(dir, "co"))[0]);
      const below = (pid: number): number[] => {
        const found: number[] = [];
        for (const name of readdirSync("/proc").filter((n) => /^[0-9]+$/.test(n))) {
          try {
            const stat = readFileSync(`/proc/${name}/stat`, "utf8");
            if (Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]) === pid) found.push(Number(name), ...below(Number(name)));
          } catch {
            // a process that ended while the table was read
          }
        }
        return found;
      };
      const alive = (pid: number): boolean => {
        try {
          return !/^State:\s*Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8"));
        } catch {
          return false;
        }
      };
      const tree = [handle.pid as number, ...below(handle.pid as number)];
      expect(tree.length).toBe(viaInner ? 3 : 1); // outer bubblewrap, inner bubblewrap and the host; or the host alone
      const result = (await rt.killHost({ pid: handle.pid as number, unit: "" })) as { survivors: number };
      expect(tree.filter(alive)).toEqual([]);
      expect(result.survivors).toBe(0);
      handle.closeStdin();
    }, 60_000);
  }
});
