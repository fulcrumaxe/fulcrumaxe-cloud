import { createModelRelay, type ModelRelay } from "../../src/engineSession/modelRelay.js";
import { SandboxInventory, type MachineJob, type SandboxInventoryRow } from "@fulcrumaxe/runner-protocol";
import type { MachineJobClaimResult, MachineJobProgressResult } from "../../src/daemon/client.js";
import { createMachineJobDispatcher, type MachineJobEvent } from "../../src/daemon/machineJobs.js";
import path from "node:path";
import { createSessionRegistry, type SessionRegistry } from "../../src/engineSession/registry.js";
import { createEngineSessionHandlers, sessionNameOf, type EngineSessionDeps, type SessionStopReport } from "../../src/engineSession/lifecycle.js";
import type { StateCarryClient } from "../../src/engineSession/carryClient.js";
import type { RepoTokenRefresher } from "../../src/engineSession/repoToken.js";
import type { FakeChannel } from "../helpers/fakeChannel.js";
import { createOperateMark, type OperateMarkEvent } from "../../src/engineSession/operateMark.js";
import { createSudoDropMarks, type SudoDropMarks } from "../../src/engineSession/sudoDropMarks.js";
import { SandboxNotFoundError, type SandboxComputeState } from "../../src/sandbox/port.js";
import { buildWorkspaceArchive } from "../../src/daemon/vmArchive.js";
import { VmRegistry } from "../../src/vm/jobLifecycle.js";
import type { ResumableVmPort } from "../../src/vm/sandboxd/vmPort.js";
import { JOB_KEYRING, RUNNER_ID, jobOf, signedJob } from "../helpers/machineJobFixture.js";
import { tempDir } from "../helpers/tempTree.js";
import { fixtureRepo, hostDeps, localGuest, scratchDir, type LocalGuest } from "../vm/workspace/helpers.js";

/**
 * A machine of fakes for the session handlers: a VM factory whose disks are real directories (a stop keeps the directory, an eviction removes it), a guest that really runs the workspace
 * unpack, the real operate mark on a temporary state directory, the real dispatcher over signed jobs, and a cloud that records every report (strict on the body).
 */
export const GIB = 1024 ** 3;
export interface Machine {
  state: "running" | "stopped";
  root: string;
  guest: LocalGuest;
}
export interface Rig {
  log: string[];
  machines: Map<string, Machine>;
  snapshots: Map<string, number>;
  reports: Array<Record<string, unknown> & { job_id: string }>;
  events: MachineJobEvent[];
  markEvents: OperateMarkEvent[];
  factoryOptions: Array<{ timeoutMs: number; runId: string; persistent: true }>;
  registry: VmRegistry;
  repo: ReturnType<typeof fixtureRepo>;
  markDir: string;
  /** Names `state` answers wrongly, to model a disk that vanished between the state read and the wake. */
  lie: Map<string, SandboxComputeState>;
  fail: { stop?: boolean; delete?: boolean; create?: boolean; repoOf?: boolean; repoOpen?: boolean; guestOf?: boolean; waitGuest?: Error };
  freeBytes: { value: number };
  inventory(): SandboxInventoryRow[];
  evict(name: string): void;
  /** A runner restart: the process forgets every VM it held (the port's entries and the table), the VMs stay up. */
  restart(): void;
  /** Runs the jobs in order through the real dispatcher, one claim each; answers what the handler's reports left. */
  run(...jobs: MachineJob[]): Promise<void>;
  makeDeps(): EngineSessionDeps;
  /** ON-13b2: set one and every VM the factory makes has a channel to it, and the deps carry the runner's credential source (`token`) and a stop report sink. */
  channel: FakeChannel | undefined;
  token: string | undefined;
  /** ON-18: the repo token refresh loop the deps carry (a spy in the tests). */
  repoToken: RepoTokenRefresher | undefined;
  /** MC-9b2: the state carry's signed calls the deps carry (a fake cloud in the tests). */
  carry: StateCarryClient | undefined;
  /** FU-412: each guest `sudo` call by VM name (the drop is `drop`), the guest's sudo state per VM, and a switch that leaves sudo working after the drop. */
  /** FU-421 S3: the real stamp store, on the rig's own state directory (a test unstamps or stamps a name through it). */
  sudoMarks: SudoDropMarks;
  /** Hands the lifecycle no stamp store at all (a build that has none). */
  noMarkStore: boolean;
  sudoCalls: string[];
  guestSudo: Map<string, "present" | "dropped">;
  sudoStays: boolean;
  /** FU-421: an exit code `sudo -n true` answers with whatever the state (126 and 127 are "not executable" and "not found"), and a guest whose mount table never shows the sudoers bind. */
  sudoExit: number | undefined;
  mountMissing: boolean;
  /** PH-4.1 F7: the lines the lifecycle logged through its `log` dep. */
  lines: string[];
  /** Every buffer the credential source handed out, to see each one zeroed. */
  issued: Buffer[];
  tier: "vm_stop" | "unit" | undefined;
  /** D#587 bug 21: the unit tier's model relay (left undefined: the credentials step refuses). */
  standardRelay: EngineSessionDeps["standardRelay"];
  /** D#587 bug 21: the unit tier's repo token file put (a spy). */
  putRepoToken: EngineSessionDeps["putRepoToken"];
  /** Names whose port says the daemon's snapshot write timed out (the helper has stopped the VM on its own). */
  writeTimedOut: Set<string>;
  stopReports: SessionStopReport[];
  /** ON-14a: the registry the lifecycle fills. */
  sessions: SessionRegistry;
}

export function sessionRig(): Rig {
  const log: string[] = [];
  const machines = new Map<string, Machine>();
  const snapshots = new Map<string, number>();
  const reports: Rig["reports"] = [];
  const events: MachineJobEvent[] = [];
  const markEvents: OperateMarkEvent[] = [];
  const factoryOptions: Rig["factoryOptions"] = [];
  const registry = new VmRegistry();
  const repo = fixtureRepo();
  const host = hostDeps();
  const markDir = tempDir("fx-mark-");
  const sudoMarks = createSudoDropMarks({ stateDir: markDir, uid: process.getuid!() });
  const lie = new Map<string, SandboxComputeState>();
  const fail: Rig["fail"] = {};
  const freeBytes = { value: 16 * GIB };
  const newest: { current?: Machine } = {};
  /** The ids this process's port holds: only a create or a wake puts one in, and a stop of any other id does nothing (as the real port). */
  const held = new Set<string>();

  /** The guest, with every effect noted in the one call log in the order it happened. */
  const noted = (name: string, guest: LocalGuest): LocalGuest => {
    const g = guest.guest as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    for (const method of ["updateNetworkPolicy", "writeFiles", "runCommand"] as const) {
      const original = g[method] as (...a: unknown[]) => Promise<unknown>;
      g[method] = (...a: unknown[]) => (log.push(`guest.${method} ${name}`), original.apply(guest.guest, a));
    }
    // FU-412: the guest's `sudo` is never run on this machine (it could be a passwordless one): the rig answers for it, and notes each call as `sudo <args>`.
    const real = g["runCommand"] as (...a: unknown[]) => Promise<unknown>;
    g["runCommand"] = (...a: unknown[]) => {
      const params = a[0] as { cmd: string; args?: string[] };
      const args = params.args ?? [];
      // the guest's mount table: the sudoers bind is there once the drop ran (unless a test says the mount never happened)
      if (params.cmd === "cat" && args[0] === "/proc/self/mountinfo") {
        const mounted = rig.guestSudo.get(name) === "dropped" && !rig.mountMissing;
        const text = `22 1 0:20 / / rw - ext4 /dev/vda rw\n${mounted ? "99 22 0:30 / /etc/sudoers.d/sandbox rw - tmpfs tmpfs rw\n" : ""}`;
        return Promise.resolve({ async *logs() { yield { stream: "stdout", data: text }; }, wait: async () => ({ exitCode: 0 }), async kill() {} });
      }
      if (params.cmd !== "sudo") return real.apply(guest.guest, a);
      log.push(`sudo ${args[1] === "sh" ? "drop" : args.slice(1).join(" ")} ${name}`);
      rig.sudoCalls.push(`${name} sudo ${args[0] === "-n" && args[1] === "sh" ? "drop" : args.slice(1).join(" ")}`);
      if (args[1] === "sh") rig.guestSudo.set(name, rig.sudoStays ? "present" : "dropped");
      const code = args[1] === "sh" ? 0 : rig.sudoExit !== undefined ? rig.sudoExit : rig.guestSudo.get(name) === "dropped" ? 1 : 0;
      return Promise.resolve({ async *logs() {}, wait: async () => ({ exitCode: code }), async kill() {} });
    };
    return guest;
  };
  const port = (options: { timeoutMs: number; runId: string; persistent: true }): ResumableVmPort => {
    factoryOptions.push(options);
    return {
      async create(id) {
        log.push(`create ${id}`);
        if (fail.create === true) throw new Error("boom");
        if (machines.has(id)) throw new Error("sandbox_exists");
        const root = scratchDir("fx-session-vm-");
        const made: Machine = { state: "running", root, guest: noted(id, localGuest(root)) };
        machines.set(id, made);
        held.add(id);
        newest.current = made;
      },
      async resume(id) {
        log.push(`resume ${id}`);
        const m = machines.get(id);
        if (m === undefined) throw new SandboxNotFoundError(id);
        m.state = "running";
        held.add(id);
      },
      ...(rig.channel === undefined ? {} : { channel: () => (rig.channel as FakeChannel).connect() }),
      writeTimedOut: (id) => rig.writeTimedOut.has(id),
      async startEgress(id) {
        log.push(`startEgress ${id}`);
        if (machines.get(id)?.state !== "running") throw new Error("egress_down");
      },
      async waitGuest(id) {
        log.push(`waitGuest ${id}`);
        if (fail.waitGuest !== undefined) throw fail.waitGuest;
        if (machines.get(id)?.state !== "running") throw new Error("guest_not_ready");
      },
      async releaseEgress(id) {
        log.push(`releaseEgress ${id}`);
      },
      async stop(id) {
        log.push(`stop ${id}`);
        if (fail.stop === true) throw new Error("snapshot_refused");
        const m = machines.get(id);
        if (m === undefined || !held.has(id)) return;
        m.state = "stopped";
        snapshots.set(id, (snapshots.get(id) ?? 0) + 1);
      },
      async destroy(id) {
        log.push(`destroy ${id}`);
        machines.delete(id);
      },
      async delete(id) {
        log.push(`delete ${id}`);
        if (fail.delete === true) throw new Error("helper_failed");
        machines.delete(id);
        snapshots.delete(id);
      },
    };
  };
  /** FU-412: the relay with its enrolments noted in the one call log, in order with the VM's own calls. */
  const noteRelay = (relay: ModelRelay): ModelRelay => ({
    ...relay,
    enroll: (name) => (log.push(`enroll ${name}`), relay.enroll(name)),
    unenroll: (name) => (log.push(`unenroll ${name}`), relay.unenroll(name)),
  });
  const makeDeps = (): EngineSessionDeps => ({
    vm: {
      guestOf: async (handle) => {
        if (fail.guestOf === true) throw new Error("guest_unreachable");
        const m = machines.get(handle.sandboxName);
        if (m === undefined) throw new SandboxNotFoundError(handle.sandboxName);
        if (m.state !== "running") throw new Error("not_running");
        return m.guest.guest;
      },
      quiesce: async (handle) => void log.push(`quiesce ${handle.sandboxName}`),
      lifecycle: { port: undefined as never, registry, caps: { maxVms: 2, maxVcpus: 2, maxMemoryMb: 16384, snapshotDir: "/srv/fixture-snaps", snapshotQuotaBytes: 1 }, request: { vcpus: 1, memoryMb: 512 }, readMemAvailableBytes: () => freeBytes.value },
    },
    port,
    state: async (name) => lie.get(name) ?? (machines.get(name)?.state ?? "gone"),
    repos: {
      async open({ baseSha, repoId }) {
        log.push(`repos.open ${String(repoId)} ${baseSha === repo.commit ? "at_sha" : "other"}`);
        if (fail.repoOpen === true) throw new Error("mirror_failed");
        return { mirrorDir: repo.mirror, workspace: "/srv/fixture-host-copy", archive: await buildWorkspaceArchive(host, repo.mirror, baseSha), release: async () => void log.push("repos.release") };
      },
    },
    repoOf: async () => (fail.repoOf === true ? undefined : { owner: "acme", name: "widgets" }),
    mark: createOperateMark({ stateDir: markDir, uid: process.getuid!(), log: (e) => markEvents.push(e) }),
    ...(rig.noMarkStore ? {} : { sudoMarks }),
    runnerId: RUNNER_ID,
    supervisorExit: { totalMs: 300, pollMs: 10 }, // short: a test that never sees the program go waits this long
    cloudOrigin: "https://cloud.fictional.invalid",
    ...(rig.token === undefined
      ? {}
      : {
          modelRelay: noteRelay(
            createModelRelay({
              readToken: () => {
                const fresh = Buffer.from(rig.token as string, "latin1");
                rig.issued.push(fresh);
                return fresh;
              },
              idOf: (name) => name,
            }),
          ),
        }),
    ...(rig.repoToken === undefined ? {} : { repoToken: rig.repoToken }),
    ...(rig.carry === undefined ? {} : { carry: rig.carry }),
    ...(rig.tier === undefined ? {} : { tier: rig.tier }),
    ...(rig.standardRelay === undefined ? {} : { standardRelay: rig.standardRelay }),
    ...(rig.putRepoToken === undefined ? {} : { putRepoToken: rig.putRepoToken }),
    stopped: (report) => void rig.stopReports.push(report),
    log: (line) => void rig.lines.push(line),
    sessions: rig.sessions,
    get engineDir() {
      return path.join((newest.current as Machine).root, "sandbox", ".fx-engine");
    },
    // the guest's paths are directories of the test's own (the real unpack runs there); a machine's are its own root's, so every machine is given its guest's
    get paths() {
      return (newest.current as Machine).guest.paths;
    },
  });

  const rig: Rig = {
    log, machines, snapshots, reports, events, markEvents, factoryOptions, registry, repo, markDir, lie, fail, freeBytes,
    inventory: () => [...machines].map(([name, m]) => ({ name, state: m.state, created_at: "2026-11-23T10:00:00Z", last_used_at: null, disk_bytes: 1, snapshot_count: snapshots.get(name) ?? 0, snapshot_age_s: (snapshots.get(name) ?? 0) > 0 ? 5 : null })),
    evict: (name) => void (machines.delete(name), snapshots.delete(name)),
    restart: () => {
      held.clear();
      for (const id of registry.ids()) registry.remove(id);
    },
    async run(...jobs) {
      const claims: MachineJobClaimResult[] = jobs.map((j) => ({ kind: "job", signedJob: signedJob(j) }));
      const client = {
        async machineJobClaim(): Promise<MachineJobClaimResult> {
          return claims.shift() ?? { kind: "none", retryAfter: 60 };
        },
        async setupProgress(): Promise<never> {
          throw new Error("a session job never reports on a setup");
        },
        async machineJobProgress(jobId: string, body: unknown): Promise<MachineJobProgressResult> {
          reports.push({ ...(body as object), job_id: jobId });
          return { kind: "recorded" };
        },
      };
      const deps = makeDeps();
      const dispatcher = createMachineJobDispatcher({ client, keyring: JOB_KEYRING, runnerId: RUNNER_ID, now: () => new Date(), handlers: createEngineSessionHandlers(deps), sandboxEngine: () => "microvm", log: (e) => events.push(e) });
      for (let i = 0; i < jobs.length; i++) expect_handled(await dispatcher.run());
    },
    makeDeps,
    channel: undefined,
    writeTimedOut: new Set<string>(),
    token: undefined,
    repoToken: undefined,
    carry: undefined,
    lines: [],
    sudoMarks,
    noMarkStore: false,
    sudoCalls: [],
    guestSudo: new Map<string, "present" | "dropped">(),
    sudoStays: false,
    sudoExit: undefined,
    mountMissing: false,
    issued: [],
    tier: undefined,
    standardRelay: undefined,
    putRepoToken: undefined,
    stopReports: [],
    sessions: createSessionRegistry(),
  };
  return rig;
}

function expect_handled(result: "handled" | "none"): void {
  if (result !== "handled") throw new Error("the dispatcher took no job");
}

export const SESSION_REPO = 77;
export const NAME = sessionNameOf(SESSION_REPO);
type Kind = "engine_session_start" | "engine_session_stop" | "engine_session_delete";
export function sessionJob(kind: Kind, args: Record<string, unknown>, over: Record<string, unknown> = {}): MachineJob {
  return { ...jobOf({ kind, setup_id: undefined, requires_engine: "microvm", repo_gh_id: SESSION_REPO, ...over }), args } as MachineJob;
}
export const start = (at_sha: string, resume: boolean, operate_epoch = 1, over: Record<string, unknown> = {}): MachineJob => sessionJob("engine_session_start", { at_sha, resume, operate_epoch }, over);
export const stop = (operate_epoch = 1, reason = "person", over: Record<string, unknown> = {}): MachineJob => sessionJob("engine_session_stop", { reason, operate_epoch }, over);
export const del = (operate_epoch = 1, over: Record<string, unknown> = {}): MachineJob => sessionJob("engine_session_delete", { operate_epoch }, over);

/** `step:state[:code][/reason][@mode]` per report. */
export const compactSession = (reports: Rig["reports"]): string[] =>
  reports.map((r) => `${String(r["step"])}:${String(r["state"])}${r["failure_code"] === undefined ? "" : `:${String(r["failure_code"])}`}${r["failure_reason"] === undefined ? "" : `/${String(r["failure_reason"])}`}${r["start_mode"] === undefined ? "" : `@${String(r["start_mode"])}`}`);

export const inventoryOk = (rows: SandboxInventoryRow[]): boolean => SandboxInventory.safeParse(rows).success;
