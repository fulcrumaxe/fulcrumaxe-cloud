/**
 * D#845 ON-13a1: the runner's side of an engine session on the microVM tier: the handlers of `engine_session_start`, `_stop` and `_delete` (the dispatcher's, ON-8c). One persistent microVM per repository,
 * named `fx-engine-<repo_gh_id>`, made through the VM factory with `persistent: true` so a stop keeps a snapshot (B-3) and a later start wakes the same disk.
 *
 *   start:  admission -> session_create -> seed -> session_boot -> [credentials, supervisor: ON-13b1, skipped here] -> done
 *   stop:   admission -> session_stop -> snapshot -> done
 *   delete: admission -> session_delete -> done
 *
 * A start ends at `done` once the VM has booted: the session outlives the job, so the runner's one job slot is free for the next stop. Its `done` carries `start_mode`: `created` (no resume was asked, an old sandbox
 * of the name is replaced), `resumed` (the kept disk woke) or `fresh` (a resume was asked but nothing was kept, so a new VM was seeded again at `at_sha`).
 *
 * THREAT MODEL. The adversary is a compromised cloud or a replayed job; at risk is this machine's memory and a person's repository copy. A job is verified before it reaches here. Admission raises the persisted
 * operate mark first and refuses a start below it (`operate_stale`); a stop or delete is never refused for staleness. Admission then refuses a second engine on the machine (`machine_single_project`) and a host with
 * too little memory (`vm_memory_low`), and never queues. The guest starts `deny-all` and is given `engineSessionPolicy()` and awaited before anything is sent into it. The repository goes in as the host's own
 * archive of `at_sha`, through the setup's crossing, and the host never reads the guest's files. Everything reported or kept about a session is the closed words of the protocol and the sandbox's own name (an id).
 */
import { createHash } from "node:crypto";
import { STATE_CARRY_CHUNK_BYTES, stateCarryChunkCount, stateCarryChunkSize, type MachineJobOf, type SessionJobKind, type SessionJobProgressBody } from "@fulcrumaxe/runner-protocol";
import { createChannelClient, type SessionChannel } from "../engineHost/channelClient.js";
import { ENGINE_STATE_SUBDIR, type ChannelStopReason } from "../engineHost/guestSession.js";
import type { JobHandlerDeps } from "../daemon/jobHandler.js";
import type { MachineJobHandler, SessionReporter } from "../daemon/machineJobs.js";
import { SandboxNotFoundError, type SandboxComputeState, type SandboxHandle } from "../sandbox/port.js";
import type { SdkSandbox } from "../vm/sandboxd/sdkSlice.js";
import { pullStateTar, sendStateTar, StateOutError } from "../vm/workspace/stateOut.js";
import type { StateCarryClient } from "./carryClient.js";
import type { SetupRepoCopy, SetupRepos } from "../setup/projectSetup.js";
import { admitVm } from "../vm/limits.js";
import { DEFAULT_GUEST_PATHS, GuestWorkspaceError, runInGuest, sendWorkspace, type GuestPaths } from "../vm/workspace/guestWorkspace.js";
import type { ResumableVmPort } from "../vm/sandboxd/vmPort.js";
import type { OperateMark } from "./operateMark.js";
import type { SudoDropMarks } from "./sudoDropMarks.js";
import type { SessionRegistry } from "./registry.js";
import type { RepoTokenRefresher } from "./repoToken.js";
import type { ModelRelay } from "./modelRelay.js";
import { engineSessionPolicy } from "./sessionPolicy.js";
import { APPARMOR_BWRAP_PROFILE } from "../sandbox/nestedProbe.js";

type FailureCode = NonNullable<SessionJobProgressBody["failure_code"]>;
type StartMode = NonNullable<SessionJobProgressBody["start_mode"]>;

/** The sandbox name of a repository's session: an id and a number, nothing a person typed. */
export const SESSION_PREFIX = "fx-engine-";
export const sessionNameOf = (repoGhId: number): string => `${SESSION_PREFIX}${repoGhId}`;
/** A session VM's wall-clock limit; the supervisor (ON-13b1) extends it while the engine runs. */
export const SESSION_VM_LIMIT_MS = 7 * 24 * 3_600_000;
/** The guest RAM a start needs the host to be able to give (B-6's guard adds its own headroom on top); a smaller template does not lower it. */
export const SESSION_MIN_GUEST_MB = 4096;

/** Where the guest's supervisor keeps its state (`engine-bridge.py`'s `FX_ENGINE_DIR`): the session config goes here, as the supervisor's own user. */
export const GUEST_ENGINE_DIR = "/vercel/sandbox/.fx-engine";
export const SYNC_MS = 60_000;
/** How long, and how often, a stop looks for the old supervisor program to be gone after it answered `stop` (it answers first and exits after). */
export const SUPERVISOR_EXIT_MS = 10_000;
export const SUPERVISOR_EXIT_POLL_MS = 250;
/** What the guest's shells (dash, bash, busybox) print for a `kill -0` of a pid that is gone (ESRCH). */
const NO_SUCH_PROCESS = /No such process/;
/**
 * FU-412: an engine session's guest does not keep the image's passwordless sudo. Dropping it narrows what a compromised tool shell can do as root: it can no longer use sudo to replace the
 * guest agent, forge channel frames or read the root-only secret directory. It is a narrowing, not a wall between the engine host and the supervisor: both run as the same unprivileged user
 * (uid 1000), so what that user can do to one it can still do to the other. The image is shared with a job's own VM (which keeps sudo), so the session start takes it away, once, with the
 * last sudo it will ever have: an empty root-owned file is bound over the image's sudoers file (the root disk is read-only, so it cannot be edited). It runs before the credential, the config
 * and the supervisor's first tick, and a start does not go on unless the next `sudo -n` is refused with exit 1 (sudo's own "a password is required") and the guest's mount table shows the bind.
 */
const SUDOERS_FILE = "/etc/sudoers.d/sandbox";
const MOUNTINFO = "/proc/self/mountinfo";
export const DROP_SUDO_SCRIPT = 'f=$(mktemp /run/fx-nosudo.XXXXXX) && chmod 0440 "$f" && mount --bind "$f" /etc/sudoers.d/sandbox';
async function dropGuestSudo(guest: SdkSandbox): Promise<boolean> {
  // the drop's own result is not trusted either way (on a woken disk the sudo may already be gone): only the check after it decides
  await runInGuest(guest, { cmd: "sudo", args: ["-n", "sh", "-c", DROP_SUDO_SCRIPT] }, 10_000).catch(() => undefined); // fx-swallow-ok: the check below is the verdict
  const check = await runInGuest(guest, { cmd: "sudo", args: ["-n", "true"] }, 10_000).catch(() => undefined); // fx-swallow-ok: no answer is "not dropped"
  // only exit 1 is sudo refusing; 126 and 127 (not executable, not found) or a signal say nothing about the sudoers file
  if (check === undefined || check.timedOut || check.exitCode !== 1) return false;
  const mounts = await runInGuest(guest, { cmd: "cat", args: [MOUNTINFO] }, 10_000).catch(() => undefined); // fx-swallow-ok: no answer is "not dropped"
  return mounts !== undefined && !mounts.timedOut && mounts.exitCode === 0 && isMountPoint(mounts.stdout, SUDOERS_FILE);
}
/** True when `mountinfo` (the text of the guest's mount table) lists `target` as a mount point: field 5 of a line, with the kernel's octal escapes (space, tab, newline, backslash) undone. */
export function isMountPoint(mountinfo: string, target: string): boolean {
  for (const line of mountinfo.split("\n")) {
    const point = line.split(" ")[4];
    if (point !== undefined && point.replace(/\\([0-7]{3})/g, (_m, o: string) => String.fromCharCode(parseInt(o, 8))) === target) return true;
  }
  return false;
}

/**
 * What a stop of a running session leaves for the cloud's park (MC-6a's step 1) and for a halt: how the session was ended (`vm_stop`: the VM was stopped, `unit`: the systemd scope was ended), how many processes of the engine host's tree
 * were still alive after the supervisor's own kill path (a stop that finds one fails and reports nothing), and the report `paused {synced}`: the guest's file systems were flushed to disk before the VM stopped (always false on the
 * unit tier, where there is no guest disk to flush). The wire form of this report belongs to the park row, which adds its stop reason; the runner only produces it here.
 */
export interface SessionStopReport {
  repo_gh_id: number;
  job_id: string;
  reason: MachineJobOf<"engine_session_stop">["args"]["reason"];
  method: "vm_stop" | "unit";
  survivors: number;
  paused: { synced: boolean };
  /** Files the state carry left out because their contents held a secret shape (a count, never a name or a value); absent when the stop named no carry. */
  carryDropped?: number;
}

export interface EngineSessionDeps {
  vm: Pick<NonNullable<JobHandlerDeps["vm"]>, "guestOf" | "quiesce" | "lifecycle">;
  /** The persistent VM factory for one job (`live.vmPort({ ..., persistent: true })`). */
  port: (options: { timeoutMs: number; runId: string; persistent: true }) => ResumableVmPort;
  /** The compute state of a sandbox by name: `gone` for a name the daemon does not hold. */
  state: (name: string) => Promise<SandboxComputeState>;
  /** The standard tier only: empties the session's token file when a stop finds nothing running (the running path wipes it through `vm.quiesce`). */
  wipeToken?: (name: string) => Promise<void>;
  /** The host copy of the repository at a commit, as a setup makes it (ON-8d). */
  repos: SetupRepos;
  /** Who a repository id is on this machine (from the mirror this machine made for it); undefined when it is not known. */
  repoOf: (repoGhId: number) => Promise<{ owner: string; name: string } | undefined>;
  mark: OperateMark;
  /**
   * FU-421 S3: which session disks were started by a build that drops the guest's sudo. Where a start drops it (the microVM tier with a model relay), a resume of a disk with no stamp, or an older one, is refused and the
   * session starts fresh: a RAM snapshot from before the drop can hold a root process the drop does not remove. Left out, no disk counts as stamped, so such a resume is always refused (never the other way round).
   */
  sudoMarks?: SudoDropMarks;
  paths?: GuestPaths;
  minGuestMb?: number;
  /**
   * PH-4.1-F3: how the model credential stays on the host. With it and a port that has a channel (the microVM tier), a start enrolls the session's VM before its policy goes in force, hands the guest only a placeholder
   * (the reverse relay attaches the real credential to calls for the model host, host-side) and starts the engine host (`credentials`, `supervisor`), and every stop sends a channel `stop` (the host ended) before anything
   * is snapshotted. Left out, a start ends at `session_boot` as before.
   */
  modelRelay?: ModelRelay;
  /** D#845 ON-18: the refresh loop of the session's repo-scoped token. A start that handed the credential in begins it (after `done`, with this start job's id as the session id); a stop and a delete end it. Left out: no token is asked for. */
  repoToken?: RepoTokenRefresher;
  /** D#845 ON-18b: the standard tier's way to hand the repo token over (it has no channel): it replaces the session's token file. A start on a port with no channel begins the same loop through it. */
  putRepoToken?: (name: string, token: Buffer) => Promise<void>;
  /** The runner's id and the cloud address its keys are pinned for: `session.json`, which tells the guest which pinned key re-verifies a signed command and whose command it is. */
  runnerId: string;
  cloudOrigin?: string;
  /** Where the guest's supervisor keeps its state (the session config goes here); the image's own by default, a test's own directory in tests. */
  engineDir?: string;
  /**
   * D#587 bug 21: the unit tier's model credential, which runs only when the port has a channel: `check()` that the runner has a token to attach, then the channel `token_put` of `placeholder()` and nothing else. The real token stays in
   * the runner (`standardRelay.ts` attaches it host-side). Left out, the start refuses `vm_token_delivery_failed` at the credentials step, so a flag turned on without a relay fails closed.
   */
  standardRelay?: Pick<ModelRelay, "check" | "placeholder">;
  /** How a stop ends the session: `vm_stop` (default) or, on the standard tier, `unit`. */
  tier?: "vm_stop" | "unit";
  /** How long a stop waits for the old supervisor program to be gone, and how often it looks (defaults `SUPERVISOR_EXIT_MS`, `SUPERVISOR_EXIT_POLL_MS`; a test's own, short). */
  supervisorExit?: { totalMs: number; pollMs: number };
  /** D#845 ON-14a: the sessions the bridge reads. A start that ran its supervisor registers its repository, job and channel once it is `done`; a stop or a delete clears it as it begins. */
  sessions?: SessionRegistry;
  /**
   * D#845 MC-9b2: the signed calls of a state carry. With it a stop that names a carry exports the session's state directory (`<engineDir>/team`) and uploads it, and a start that names one fetches it, checks it against the
   * signed bundle sha256 and unpacks it before the session boots. Left out, a stop that names a carry reports `export_failed` and a start that names one fails its `seed` step: a carry is never silently skipped.
   */
  carry?: StateCarryClient;
  /** Told once when a stop of a RUNNING session ended well (never for a stop that found nothing up, and never for a failed one). */
  stopped?: (report: SessionStopReport) => void;
  /** One fixed-text line at a time (never a name or a value); used to say how many files a carry left out. */
  log?: (line: string) => void;
}

/** What the guest's supervisor records as the reason its host ended: a halt and an operate-off say so; a person's own stop is theirs; the cloud's other causes are the machine's. */
const CHANNEL_REASON: Readonly<Record<MachineJobOf<"engine_session_stop">["args"]["reason"], ChannelStopReason>> = { person: "stopped_by_person", halt: "halted", operate_off: "operate_off", move: "machine_shutdown", remove: "machine_shutdown", plan: "machine_shutdown", token_refresh_failed: "machine_shutdown", park: "machine_shutdown" };

/** A failure already reported: it unwinds the handler and nothing more is said. */
class Reported extends Error {}
const handleOf = (name: string): SandboxHandle => ({ runId: "", sandboxName: name, sessionId: "" });
const FALLBACK: Readonly<Record<string, FailureCode>> = { session_create: "vm_boot_failed", seed: "vm_workspace_failed", session_boot: "vm_boot_failed", session_stop: "vm_teardown_incomplete", snapshot: "snapshot_failed", session_delete: "vm_teardown_incomplete" };

export function createEngineSessionHandlers(deps: EngineSessionDeps): { engine_session_start: MachineJobHandler<"engine_session_start">; engine_session_stop: MachineJobHandler<"engine_session_stop">; engine_session_delete: MachineJobHandler<"engine_session_delete"> } {
  const life = deps.vm.lifecycle;
  const request = () => ({ vcpus: life.request.vcpus, memoryMb: Math.max(life.request.memoryMb, deps.minGuestMb ?? SESSION_MIN_GUEST_MB) });
  const stateOf = (id: string) => life.registry.get(id)?.state;

  /** One job's shared parts: the step reports (a failure reports itself and unwinds) and the guard every kind begins with. */
  function run(job: MachineJobOf<SessionJobKind>, reporter: SessionReporter, signal: AbortSignal, body: (it: Parts) => Promise<void>): Promise<void> {
    const name = sessionNameOf(job.repo_gh_id);
    let current: SessionJobProgressBody["step"] = "admission";
    const port = deps.port({ timeoutMs: SESSION_VM_LIMIT_MS, runId: job.job_id, persistent: true });
    const say = async (step: SessionJobProgressBody["step"], state: SessionJobProgressBody["state"], more: { start_mode?: StartMode } = {}): Promise<void> => {
      current = step;
      await reporter.report({ step, state, ...more });
    };
    const fail = async (step: SessionJobProgressBody["step"], code: FailureCode, reason?: string): Promise<never> => {
      await reporter.report({ step, state: "failed", failure_code: code, ...(reason === undefined ? {} : { failure_reason: reason }) });
      throw new Reported();
    };
    return (async () => {
      try {
        const channel = port.channel === undefined ? undefined : createChannelClient(() => (port.channel as NonNullable<typeof port.channel>)(name));
        await body({ name, port, signal, say, fail, channel });
      } catch (error) {
        // fx-swallow-ok: a failure already reported ends here; any other error (its text could hold a path) is reported as a failure of the current step in that step's one word, unless the job is already over
        if (!(error instanceof Reported) && !reporter.closed && !signal.aborted) await reporter.report({ step: current, state: "failed", failure_code: FALLBACK[current] ?? "vm_boot_failed" });
      }
    })();
  }

  const stateDir = (): string => `${deps.engineDir ?? GUEST_ENGINE_DIR}/${ENGINE_STATE_SUBDIR}`;
  const stage = (): string => (deps.paths ?? DEFAULT_GUEST_PATHS).stage;
  const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

  /**
   * The stop's export, after the host has ended and while the guest is still up (or woken with no way out). Never throws and never fails the stop (the session did stop): whatever goes wrong is told to the cloud on the carry's own `fail`
   * route, which keeps the carry open so a person decides. No guest to ask is `export_failed`.
   */
  async function exportCarry(guest: SdkSandbox | undefined, jobId: string, onDropped?: (count: number) => void): Promise<void> {
    const carry = deps.carry;
    const failed = async (code: "too_large" | "link" | "export_failed"): Promise<void> => void (await carry?.fail(jobId, code).catch(() => false)); // fx-swallow-ok: a report that failed leaves the carry unsealed, which is the same refusal
    if (carry === undefined || guest === undefined) return failed("export_failed");
    let tar: Buffer;
    try {
      tar = await pullStateTar(guest, stateDir(), {
        stage: stage(),
        onDropped: (count) => {
          deps.log?.(`state carry: ${count} file(s) left out because their contents held a secret`);
          onDropped?.(count);
        },
      });
    } catch (error) {
      // fx-swallow-ok: reported as the closed code; the error's text is never kept
      return failed(error instanceof StateOutError ? error.code : "export_failed");
    }
    const chunks = stateCarryChunkCount(tar.length);
    let ok = await carry.begin(jobId, { bytes: tar.length, chunks, sha256: sha256(tar) });
    for (let i = 0; ok && i < chunks; i++) ok = await carry.putChunk(jobId, i, tar.subarray(i * STATE_CARRY_CHUNK_BYTES, i * STATE_CARRY_CHUNK_BYTES + stateCarryChunkSize(tar.length, i)));
    if (ok) ok = await carry.seal(jobId);
    if (!ok) await failed("export_failed");
  }

  /** The start's import, in `seed`: every chunk, then the whole bundle against the SIGNED size and sha256, then the host's own parse, then the unpack. Any failure ends the start (`seed` failed, one closed reason). */
  async function importCarry(p: Parts, guest: SdkSandbox, job: MachineJobOf<"engine_session_start">): Promise<void> {
    const wanted = job.args.carry;
    if (wanted === undefined) return;
    const carry = deps.carry;
    if (carry === undefined) await p.fail("seed", "vm_workspace_failed", "carry_fetch");
    const parts: Buffer[] = [];
    for (let i = 0; i < wanted.chunks; i++) {
      const part = await (carry as StateCarryClient).take(job.job_id, i);
      if (part === undefined || part.length !== stateCarryChunkSize(wanted.bytes, i)) await p.fail("seed", "vm_workspace_failed", "carry_fetch");
      parts.push(part as Buffer);
    }
    const bundle = Buffer.concat(parts);
    if (bundle.length !== wanted.bytes || sha256(bundle) !== wanted.sha256) await p.fail("seed", "vm_workspace_failed", "carry_hash");
    try {
      // `sendStateTar` parses the bundle again and sends a rebuilt archive, never these bytes
      await sendStateTar(guest, stateDir(), bundle, stage());
    } catch {
      // fx-swallow-ok: replaced by the one closed reason; the bundle's own words could name a path
      await p.fail("seed", "vm_workspace_failed", "carry_unpack");
    }
  }

  /** A stop that finds the session already stopped: the kept disk is woken with NO egress (the guest has no way out), exported, and stopped again. A name nothing is kept under has nothing to read: `export_failed`. */
  async function exportStopped(p: Parts, jobId: string, known: SandboxComputeState): Promise<void> {
    if (known !== "stopped") return exportCarry(undefined, jobId);
    // FU-421 S3: where a start drops the guest's sudo, a kept disk no stamped start made is not woken either: it may hold a root process from before the drop. No guest is the closed `export_failed`; the disk is left as it is and the next start discards it.
    if (p.channel !== undefined && deps.modelRelay !== undefined && deps.sudoMarks?.has(p.name) !== true) {
      deps.log?.("engine session export refused: the kept disk was not taken by a build that drops sudo (snapshot_predates_sudo_drop)");
      return exportCarry(undefined, jobId);
    }
    track(p.name);
    let guest: SdkSandbox | undefined;
    let woken = false;
    try {
      await p.port.resume(p.name);
      woken = true;
      guest = await deps.vm.guestOf(handleOf(p.name));
    } catch {
      // fx-swallow-ok: a disk that would not wake has nothing to read; it is reported as the closed `export_failed`
      guest = undefined;
    }
    try {
      await exportCarry(guest, jobId);
    } finally {
      if (!woken) life.registry.remove(p.name);
      else {
        await p.port.stop(p.name).catch(() => undefined); // fx-swallow-ok: a VM that will not stop stays in the table for the reaper and the next stop job
        await p.port.releaseEgress(p.name).catch(() => undefined); // fx-swallow-ok: as above
        life.registry.markStopped(p.name);
      }
    }
  }

  async function tellImported(jobId: string): Promise<void> {
    for (let tries = 0; tries < 2; tries++) if (await deps.carry?.imported(jobId)) return;
  }

  interface Parts {
    name: string;
    port: ResumableVmPort;
    signal: AbortSignal;
    /** The channel to the session's supervisor; undefined on a port that has none (the standard tier), where no credential or tick goes in. */
    channel: SessionChannel | undefined;
    say(step: SessionJobProgressBody["step"], state: SessionJobProgressBody["state"], more?: { start_mode?: StartMode }): Promise<void>;
    fail(step: SessionJobProgressBody["step"], code: FailureCode, reason?: string): Promise<never>;
  }

  /** D#587 bug 21: a unit (standard tier) session. It takes the supervisor's steps only when its port has a channel, which it has only when the supervise flag is on; otherwise a unit start is as it always was. */
  const unitTier = deps.tier === "unit";
  /** True when this start runs the supervisor's steps (credentials, session.json, the first tick, register): the microVM with a model relay, or a unit with a channel. */
  const viaChannel = (p: Parts): p is Parts & { channel: SessionChannel } => p.channel !== undefined && (unitTier || deps.modelRelay !== undefined);

  /** Puts the VM's name in the table as running (a replaced entry is the same VM, woken or made again). */
  function track(name: string): void {
    if (life.registry.get(name) !== undefined) life.registry.remove(name);
    life.registry.add(name, "agent", request());
  }
  /** Ends a VM and every snapshot of it, its egress listeners first; a VM that is not fully gone stays in the table as a leftover for the reaper. */
  async function endVm(port: ResumableVmPort, name: string): Promise<boolean> {
    let ok = true;
    for (const end of [() => port.releaseEgress(name), () => port.delete(name)]) {
      try {
        await end();
      } catch {
        // fx-swallow-ok: reported as an incomplete teardown by the caller; the leftover is retried by the reaper
        ok = false;
      }
    }
    if (ok) {
      life.registry.remove(name);
      deps.sudoMarks?.clear(name); // the disk and its snapshots are gone: the stamp that vouched for them goes too
    } else if (life.registry.get(name) !== undefined) life.registry.markLeftover(name);
    return ok;
  }

  /**
   * D#587 bug 21: the unit tier's stop. The supervisor's pid is from its own pid namespace, so a `kill -0` of it from the host's shell proves nothing; and the engine can remove `channel.sock`, so the channel may be
   * unreachable. A unit's end is therefore the scope's own: the channel `stop` is asked once for a graceful end (its answer is not judged), then the scope is killed and the manager's word is taken (the port's stop
   * returns only when the scope is gone, and so is its `cgroup.procs`). A person's own stop always ends the unit; only a scope that will not end fails it.
   */
  async function unitEnded(p: Parts, reason: ChannelStopReason): Promise<{ ok: true; survivors: number } | { ok: false; why: "exit" }> {
    await (p.channel as SessionChannel).stop(reason).catch(() => undefined); // fx-swallow-ok: the scope's end below is the judgement, whatever the supervisor said or whether it was reachable
    try {
      await p.port.stop(p.name);
    } catch {
      // fx-swallow-ok: reported as the one closed word `exit`
      return { ok: false, why: "exit" };
    }
    const after = await deps.state(p.name).catch(() => "unknown");
    return after === "stopped" || after === "gone" ? { ok: true, survivors: 0 } : { ok: false, why: "exit" };
  }
  /**
   * The channel stop of a session that may hold the credential, judged: the guest said the credential is wiped, no process of the host's tree survived, and the SUPERVISOR PROGRAM ITSELF is gone. The guest answers `stop` before
   * it exits, and Node's copies of the credential (the latin1 string, the environment object, libuv's envp copy) are freed only when the program ends, so the reply is not enough: its pid is looked up through the guest agent
   * (the guest shell's own `kill -0` of the pid, which signals nothing: exit 1 AND the words "No such process" when none is left (an exit 1 for "Operation not permitted" is a live process), a zombie not yet reaped counting as there; anything else, a timeout included, is "not confirmed") until it is gone or `supervisorExit` is up. A reply with no pid is not confirmed either.
   */
  async function channelEnded(p: Parts, reason: ChannelStopReason): Promise<{ ok: true; survivors: number } | { ok: false; why: "channel" | "survivors" | "exit" }> {
    if (unitTier) return unitEnded(p, reason);
    const ended = await (p.channel as SessionChannel).stop(reason).catch(() => undefined); // fx-swallow-ok: judged just below, as one closed word
    if (ended === undefined || !ended.tokenWiped) return { ok: false, why: "channel" };
    if (ended.survivors > 0) return { ok: false, why: "survivors" };
    if (ended.pid === undefined) return { ok: false, why: "exit" };
    const wait = deps.supervisorExit ?? { totalMs: SUPERVISOR_EXIT_MS, pollMs: SUPERVISOR_EXIT_POLL_MS };
    const guest = await deps.vm.guestOf(handleOf(p.name)).catch(() => undefined); // fx-swallow-ok: a guest that cannot be asked is "not confirmed"
    if (guest === undefined) return { ok: false, why: "exit" };
    const until = Date.now() + wait.totalMs;
    for (;;) {
      const look = await runInGuest(guest, { cmd: "sh", args: ["-c", `kill -0 ${String(ended.pid)}`] }, Math.max(1_000, Math.min(wait.totalMs, 5_000))).catch(() => undefined); // fx-swallow-ok: a look that failed is a look that did not see it gone
      // gone only when the shell says so in words (ESRCH): `kill -0` exits 1 for "Operation not permitted" (EPERM, a live process of another user) as well, and that must never count as gone
      if (look !== undefined && look.exitCode === 1 && !look.timedOut && NO_SUCH_PROCESS.test(`${look.stderr}\n${look.stdout}`)) return { ok: true, survivors: ended.survivors };
      if (Date.now() >= until) return { ok: false, why: "exit" };
      await new Promise<void>((resolve) => setTimeout(resolve, wait.pollMs));
    }
  }

  /** Ends a VM that may hold the credential WITHOUT a snapshot (the daemon's no-snapshot teardown; the snapshots kept earlier stay). A VM that is not fully gone stays in the table as a leftover for the reaper. */
  async function endWithoutSnapshot(port: ResumableVmPort, name: string): Promise<boolean> {
    let ok = true;
    for (const end of [() => port.destroy(name), () => port.releaseEgress(name)]) {
      try {
        await end();
      } catch {
        // fx-swallow-ok: reported as an incomplete teardown by the caller; the leftover is retried by the reaper
        ok = false;
      }
    }
    if (life.registry.get(name) !== undefined) {
      if (ok) life.registry.markStopped(name);
      else life.registry.markLeftover(name);
    }
    return ok;
  }

  async function admit(job: MachineJobOf<SessionJobKind>, p: Parts): Promise<void> {
    await p.say("admission", "started");
    // the mark is raised first, by every verified job; only a start is refused for being below it
    const seen = deps.mark.observe(deps.runnerId, job.args.operate_epoch);
    if (job.kind === "engine_session_start") {
      if (!seen.ok || job.args.operate_epoch < seen.prior) await p.fail("admission", "operate_stale", seen.ok ? undefined : "mark_unsafe");
      const others = life.registry.ids().filter((id) => id !== p.name && id.startsWith(SESSION_PREFIX) && stateOf(id) === "running");
      if (others.length > 0) await p.fail("admission", "machine_single_project");
      const running = life.registry.ids().filter((id) => id !== p.name && stateOf(id) === "running").map((id) => (life.registry.get(id) as NonNullable<ReturnType<typeof life.registry.get>>).request);
      const verdict = admitVm({ caps: life.caps, running, request: request(), readMemAvailableBytes: life.readMemAvailableBytes });
      if (!verdict.admit) {
        const memory = verdict.code === "mem_low" || verdict.code === "mem_unreadable" || verdict.code === "memory_cap_exceeded";
        await p.fail("admission", memory ? "vm_memory_low" : "vm_admission_refused", memory ? undefined : verdict.code);
      }
    }
    await p.say("admission", "ok");
  }

  const start: MachineJobHandler<"engine_session_start"> = ({ job, reporter, signal }) =>
    run(job, reporter, signal, async (p) => {
      const { name, port } = p;
      let made: "none" | "new" | "woken" = "none";
      let copy: SetupRepoCopy | undefined;
      let slug: string | undefined; // D#587 bug 113: the repository's own `owner/name`, from the runner's lookup (never from the model), for the session config
      deps.sessions?.clear(job.repo_gh_id); // a start that does not reach `done` leaves no registered session behind (the disk it replaces is gone or stopped)
      try {
        await admit(job, p);
        await p.say("session_create", "started");
        let mode: StartMode = job.args.resume ? "fresh" : "created";
        const known = await deps.state(name);
        if (known === "unknown") await p.fail("session_create", "vm_boot_failed", "state");
        // FU-421 S3: where this start drops the guest's sudo, a kept disk that no stamped start made is not resumed: a snapshot from before the drop may hold a root process the drop does not remove. It is refused in one fixed
        // line and discarded as a start that asks for no resume discards it, and the session starts fresh.
        let resume = job.args.resume;
        if (resume && known !== "gone" && p.channel !== undefined && deps.modelRelay !== undefined && deps.sudoMarks?.has(name) !== true) {
          deps.log?.("engine session snapshot refused: it was not taken by a build that drops sudo (snapshot_predates_sudo_drop); the session starts fresh");
          resume = false;
        }
        // a start that asks for no resume replaces whatever the name kept: the disk it kept is not wanted
        if (!resume && known !== "gone" && !(await endVm(port, name))) await p.fail("session_create", "vm_teardown_incomplete");
        if (resume && (known === "running" || known === "stopped")) {
          // a VM that is already up is taken into the port too: the wake is what makes this process hold it (after a runner restart it holds nothing), and a later stop acts only on what the port holds
          track(name);
          made = known === "stopped" ? "woken" : "none";
          try {
            await port.resume(name);
            mode = "resumed";
          } catch (error) {
            // fx-swallow-ok: only a name the daemon no longer holds means nothing was kept; any other failure ends the start below
            made = "none";
            life.registry.remove(name);
            if (!(error instanceof SandboxNotFoundError)) await p.fail("session_create", "vm_boot_failed");
          }
        }
        if (mode !== "resumed") {
          // a disk made now is stamped only once its own drop has been checked; an old stamp that cannot be removed must not vouch for it, so the start ends here, before any disk is made
          if (deps.sudoMarks?.clear(name) === false) await p.fail("session_create", "vm_boot_failed", "sudo_stamp");
          track(name);
          made = "new";
          await port.create(name, "agent");
        }
        deps.modelRelay?.enroll(name); // before the policy goes in force: the relay attaches the credential only for a VM enrolled here
        await port.startEgress(name).catch(() => p.fail("session_create", "vm_egress_unavailable", "egress"));
        const guest = await deps.vm.guestOf(handleOf(name));
        // the closed template goes in force, and is awaited, before a byte is sent in
        await guest.updateNetworkPolicy(engineSessionPolicy()).catch(() => p.fail("session_create", "vm_egress_unavailable", "policy"));
        await p.say("session_create", "ok");

        if (mode === "resumed") {
          // a kept checkout may predate its origin: the slug is looked up again, and a lookup that fails only leaves the config without one (the supervisor then logs that it set no origin)
          const known = await deps.repoOf(job.repo_gh_id).catch(() => undefined);
          if (known !== undefined) slug = `${known.owner}/${known.name}`;
          await p.say("seed", "skipped");
        } else {
          await p.say("seed", "started");
          const who = await deps.repoOf(job.repo_gh_id);
          if (who === undefined) await p.fail("seed", "vm_workspace_failed", "repo");
          slug = `${(who as { owner: string }).owner}/${(who as { name: string }).name}`;
          copy = await deps.repos.open({ repoId: job.repo_gh_id, owner: (who as { owner: string }).owner, name: (who as { name: string }).name, baseSha: job.args.at_sha, mode: "pr", signal }).catch(() => p.fail("seed", "vm_workspace_failed", "repo"));
          await sendWorkspace(guest, (copy as SetupRepoCopy).archive, deps.paths ?? DEFAULT_GUEST_PATHS).catch((error: unknown) => p.fail("seed", "vm_workspace_failed", error instanceof GuestWorkspaceError ? error.code : (error as { code?: unknown } | null)?.code === APPARMOR_BWRAP_PROFILE ? APPARMOR_BWRAP_PROFILE : "workspace"));
          await importCarry(p, guest, job);
          await p.say("seed", "ok");
        }

        await p.say("session_boot", "started");
        // A refusal that names its cause (Ubuntu's bubblewrap profile) is told in that closed word; any other failure keeps the plain one (neither carries a path or the error's text).
        await port.waitGuest(name, signal).catch((error: unknown) => p.fail("session_boot", "vm_boot_failed", (error as { code?: unknown } | null)?.code === APPARMOR_BWRAP_PROFILE ? APPARMOR_BWRAP_PROFILE : "guest"));
        await p.say("session_boot", "ok");
        if (viaChannel(p)) {
          // the sudo drop and its disk stamp are the microVM's: a unit has no guest sudo. The model credential path of a unit is the standard relay's (`standardRelay`).
          if (!unitTier) {
            if (!(await dropGuestSudo(guest))) await p.fail("session_boot", "vm_boot_failed", "sudo");
            if (deps.sudoMarks?.stamp(name) !== true) deps.log?.("engine session sudo-drop stamp not written; a later resume of this disk will be refused");
          }
          // the guest gets a placeholder over the channel; the real credential never leaves the host (the reverse relay attaches it). The runner must still have one to attach, or the start fails here, as before.
          await p.say("credentials", "started");
          let token: Buffer | undefined;
          try {
            const relay = unitTier ? deps.standardRelay : deps.modelRelay;
            if (relay === undefined) throw new Error("no_relay");
            relay.check();
            token = relay.placeholder();
            await p.channel.tokenPut(token);
          } catch {
            // fx-swallow-ok: replaced by the one closed code; nothing about the token or the cause may travel
            await p.fail("credentials", "vm_token_delivery_failed");
          } finally {
            token?.fill(0);
          }
          await p.say("credentials", "ok");
          await p.say("supervisor", "started");
          const config = { repo_gh_id: String(job.repo_gh_id), repo_checkout: (deps.paths ?? DEFAULT_GUEST_PATHS).workspace, runner_id: deps.runnerId, ...(slug === undefined ? {} : { repo_slug: slug }), ...(deps.cloudOrigin === undefined ? {} : { cloud_origin: deps.cloudOrigin }) };
          await guest.writeFiles([{ path: `${deps.engineDir ?? GUEST_ENGINE_DIR}/session.json`, content: JSON.stringify(config), mode: 0o600 }]).catch(() => p.fail("supervisor", "vm_boot_failed", "config"));
          await p.channel.tick("loop").catch(() => p.fail("supervisor", "vm_boot_failed", "supervisor"));
          await p.say("supervisor", "ok");
        }
        // the session now outlives this job
        await p.say("done", "ok", { start_mode: mode });
        made = "none";
        // the memory is in and the session is up: the cloud may delete its copy now (a call that fails twice leaves the rows to the 24 h sweep)
        if (job.args.carry !== undefined) await tellImported(job.job_id);
        // the bridge now reads the session's events and forwards its commands; the repository is the signed job's own
        if (viaChannel(p)) deps.sessions?.register({ repo_gh_id: job.repo_gh_id, job_id: job.job_id, engine_version: job.args.engine_version, fresh: mode !== "resumed", channel: p.channel });
        // the guest holds the model credential and runs the host: the repo token comes next, at the start job's own id, which the cloud takes as the session's
        const channel = p.channel;
        if (channel !== undefined && !unitTier && deps.modelRelay !== undefined) deps.repoToken?.begin(job.repo_gh_id, job.job_id, (token) => channel.tokenPut(token, "github"));
        else if ((channel === undefined || unitTier) && deps.putRepoToken !== undefined) {
          const put = deps.putRepoToken;
          deps.repoToken?.begin(job.repo_gh_id, job.job_id, (token) => put(name, token));
        }
      } finally {
        await copy?.release().catch(() => undefined); // fx-swallow-ok: a host copy that cannot be removed now is swept with the runner's other workspaces
        // a start that did not reach `done` leaves nothing running: a VM it made is ended, a kept one it woke is stopped again (its snapshot is the disk it woke from)
        if (made === "new") await endVm(port, name);
        else if (made === "woken") {
          // a credential handed in is wiped, and the supervisor that held it gone, BEFORE the snapshot; a channel that stays silent, does not confirm the wipe, leaves a survivor or whose program does not exit means the guest may
          // still hold the credential, so the VM ends with NO snapshot (the one it woke from is kept)
          const clean = p.channel === undefined || (await channelEnded(p, "machine_shutdown")).ok;
          if (clean) {
            await port.stop(name).catch(() => undefined); // fx-swallow-ok: a VM that will not stop stays in the table; the reaper and the next stop job handle it
            await port.releaseEgress(name).catch(() => undefined); // fx-swallow-ok: as above
            life.registry.markStopped(name);
          } else await endWithoutSnapshot(port, name);
        }
      }
    });

  const stop: MachineJobHandler<"engine_session_stop"> = ({ job, reporter, signal }) =>
    run(job, reporter, signal, async (p) => {
      const { name, port } = p;
      deps.sessions?.clear(job.repo_gh_id); // before anything is asked of the guest: the bridge stops reading a session that is going down
      deps.repoToken?.end(job.repo_gh_id); // a session that is being stopped asks for no more tokens
      await admit(job, p);
      const known = await deps.state(name);
      if (known === "unknown") await p.fail("session_stop", "vm_teardown_incomplete", "state");
      if (known !== "running") {
        // nothing is up: already stopped, or never kept (the next start takes the fresh path). A tier that keeps a secret beside the session wipes it here too: a scope that ended on its own
        // (a crash, a reboot of the user manager) must not leave the token behind just because there was nothing to stop.
        await deps.wipeToken?.(name).catch(() => p.fail("session_stop", "vm_teardown_incomplete", "token"));
        await p.say("session_stop", "skipped");
        await p.say("snapshot", "skipped");
        if (job.args.carry !== undefined) await exportStopped(p, job.job_id, known);
      } else {
        await p.say("session_stop", "started");
        // the credential is wiped and the host ended through the supervisor BEFORE anything else touches the VM, so no snapshot is taken of a guest that holds either
        let survivors = 0;
        let vmDown = false;
        if (p.channel !== undefined) {
          const ended = await channelEnded(p, CHANNEL_REASON[job.args.reason]);
          if (!ended.ok && ended.why === "channel" && port.writeTimedOut?.(name) === true) {
            // the daemon's last snapshot write of this VM timed out and the helper has since stopped the VM: nothing answers on the channel and no credential is live in it (it was wiped before that snapshot). The stop goes on to the no-snapshot teardown.
            vmDown = true;
          } else if (!ended.ok) {
            // no snapshot of a guest that may hold the credential. A supervisor that did not exit, and a halt or an operate-off whose channel failed, end the VM (the earlier snapshot is kept): they must not be left running.
            // A person's own stop whose channel failed leaves it up for the next stop job
            if (ended.why === "exit" || job.args.reason === "halt" || job.args.reason === "operate_off" || job.args.reason === "token_refresh_failed") await endWithoutSnapshot(port, name);
            return p.fail("session_stop", "vm_teardown_incomplete", ended.why);
          }
          else survivors = ended.survivors;
        }
        if (!vmDown) await deps.vm.quiesce(handleOf(name));
        // the guest's file systems are flushed while it still runs: what a park's snapshot reads is not a half-written file
        let carryDropped = 0;
        const synced = p.channel === undefined || vmDown || unitTier ? false : await runInGuest(await deps.vm.guestOf(handleOf(name)), { cmd: "sync", args: [] }, SYNC_MS).then((r) => r.exitCode === 0 && !r.timedOut, () => false);
        // the host has ended and nothing is writing: the state directory goes to the cloud while the guest is still up (a VM that went down has nothing to read)
        if (job.args.carry !== undefined) await exportCarry(vmDown ? undefined : await deps.vm.guestOf(handleOf(name)).catch(() => undefined), job.job_id, (count) => (carryDropped = count)); // fx-swallow-ok: no guest is the closed `export_failed`
        await p.say("session_stop", "ok");
        await p.say("snapshot", "started");
        if (vmDown) {
          // never a snapshot on this path, whatever the predicate said: the VM is ended with the no-snapshot teardown, so a wrong answer can only cost the stop's snapshot, never put a credential in one
          if (!(await endWithoutSnapshot(port, name))) await p.fail("snapshot", "vm_teardown_incomplete", "teardown");
        } else {
          await port.stop(name).catch(() => p.fail("snapshot", "snapshot_failed"));
          // a stop the port did not act on (it holds no entry for the VM) answers ok too: only the daemon's own word says the VM is down
          if ((await deps.state(name).catch(() => "unknown")) !== "stopped") await p.fail("snapshot", "snapshot_failed", "state");
          life.registry.markStopped(name);
          await port.releaseEgress(name).catch(() => p.fail("snapshot", "vm_teardown_incomplete", "egress"));
        }
        await p.say("snapshot", "ok");
        deps.stopped?.({ repo_gh_id: job.repo_gh_id, job_id: job.job_id, reason: job.args.reason, method: deps.tier ?? "vm_stop", survivors, paused: { synced }, ...(job.args.carry === undefined ? {} : { carryDropped }) });
      }
      if (life.registry.get(name) !== undefined) life.registry.markStopped(name);
      await p.say("done", "ok");
    });

  const del: MachineJobHandler<"engine_session_delete"> = ({ job, reporter, signal }) =>
    run(job, reporter, signal, async (p) => {
      deps.sessions?.clear(job.repo_gh_id);
      deps.repoToken?.end(job.repo_gh_id);
      deps.modelRelay?.unenroll(p.name); // first of all, as the token's refresh ends: a delete that goes on to fail still leaves no credential attached for the VM
      await admit(job, p);
      await p.say("session_delete", "started");
      // the VM, its egress listeners and every snapshot go; the job says `ok` only when the daemon no longer holds the name
      if (!(await endVm(p.port, p.name)) || (await deps.state(p.name)) !== "gone") await p.fail("session_delete", "vm_teardown_incomplete");
      await p.say("session_delete", "ok");
      await p.say("done", "ok");
    });

  return { engine_session_start: start, engine_session_stop: stop, engine_session_delete: del };
}

/** How long past its `until` a lease may go unrenewed before the runner stops its own session, and how often the guard looks. */
export const LEASE_GRACE_MS = 60_000;
export const LEASE_CHECK_MS = 30_000;

/** The id the runner's own stop carries: it names no job of the cloud's, and the stop reports to no one. */
const SELF_STOP_JOB_ID = "00000000-0000-4000-8000-000000000000";

/** The runner's own stop of a session: true when the stop job's steps all ended well (a session that was not up counts: nothing is left running). `still` is asked once the session's turn comes; false skips the stop (it counts as ended well). */
export type SessionStopper = (repoGhId: number, still?: () => boolean) => Promise<boolean>;

/** Runs the work of one session name after the work already queued for it: a stop and a start (or two stops) of the same `fx-engine-<gh>` never overlap, and two names never wait on each other. */
export type SessionLock = <T>(repoGhId: number, work: () => Promise<T>) => Promise<T>;

export function createSessionLock(): SessionLock {
  const tails = new Map<number, Promise<unknown>>();
  return (repoGhId, work) => {
    const before = tails.get(repoGhId) ?? Promise.resolve();
    const turn = before.then(work, work);
    const tail = turn.then(() => undefined, () => undefined); // fx-swallow-ok: the tail only orders the next turn; the caller of this turn gets its real result or error through its own promise
    tails.set(repoGhId, tail);
    void tail.then(() => {
      if (tails.get(repoGhId) === tail) tails.delete(repoGhId);
    });
    return turn;
  };
}

type SessionHandlerSet = { engine_session_start: MachineJobHandler<"engine_session_start">; engine_session_stop: MachineJobHandler<"engine_session_stop">; engine_session_delete: MachineJobHandler<"engine_session_delete"> };

/** The dispatcher's three handlers, each taking its session's turn on the shared lock (the same one the runner's own stop takes). */
export function lockSessionHandlers(handlers: SessionHandlerSet, lock: SessionLock): SessionHandlerSet {
  return {
    engine_session_start: (context) => lock(context.job.repo_gh_id, () => handlers.engine_session_start(context)),
    engine_session_stop: (context) => lock(context.job.repo_gh_id, () => handlers.engine_session_stop(context)),
    engine_session_delete: (context) => lock(context.job.repo_gh_id, () => handlers.engine_session_delete(context)),
  };
}

/**
 * D#845 ON-13c3: the stop the runner issues to itself, through the very handler a signed stop job runs, so the stop, the snapshot and the token wipe are one path. The job is unsigned and local, and carries operate epoch 0: it can
 * never raise the operate mark (a stop is never refused for staleness), and its reason is the closest closed word, `operate_off` (ON-18: `token_refresh_failed` for the stop the repo-token loop asks for); the runner's own reason, `lease_expired`, is the one it logs.
 * With a `lock` it takes the session's turn, so it never overlaps a cloud stop, start or delete of the same session (the unlocked handler goes here, the locked ones to the dispatcher).
 */
export function sessionStopperOf(stop: MachineJobHandler<"engine_session_stop">, lock?: SessionLock, reason: MachineJobOf<"engine_session_stop">["args"]["reason"] = "operate_off"): SessionStopper {
  const once = async (repoGhId: number): Promise<boolean> => {
    let ok = true;
    const reporter: SessionReporter = {
      closed: false,
      report: async (step) => {
        if (step.state === "failed") ok = false;
        return "recorded";
      },
    };
    const job = { v: 1, kind: "engine_session_stop", job_id: SELF_STOP_JOB_ID, repo_gh_id: repoGhId, args: { reason, operate_epoch: 0 } } as unknown as MachineJobOf<"engine_session_stop">;
    await stop({ job, reporter, signal: new AbortController().signal });
    return ok;
  };
  return (repoGhId, still) => {
    const turn = async (): Promise<boolean> => (still !== undefined && !still() ? true : once(repoGhId));
    return lock === undefined ? turn() : lock(repoGhId, turn);
  };
}

export interface EngineLeaseGuard {
  /** What the latest answered hello said: true when it echoed `engine_lease` (Ruling 15, the two-way handshake). Leases are taken and acted on only then; an answer without the echo clears every lease held. */
  echoed(on: boolean): void;
  /** True while a lease is held that has not been stopped for: the inventory then goes on every claim and heartbeat, so each one renews. */
  holding(): boolean;
  /** What a claim or heartbeat reply carried. Ignored unless the latest answered hello echoed, so a cloud that never does never stops a session here. */
  receive(lease: { repo_gh_id: number; operate_epoch: number; until: string }): void;
  /** Gives the guard the stop path; with none it stops nothing. */
  bind(stop: SessionStopper | undefined): void;
  /** Stops every session whose lease ended more than `LEASE_GRACE_MS` ago. A stop that did not end well is tried again on the next look. */
  check(): Promise<void>;
  /** Looks every `LEASE_CHECK_MS` until `signal` aborts. */
  run(clock: { now(): Date; sleep(ms: number, signal: AbortSignal): Promise<void> }, signal: AbortSignal): Promise<void>;
}

export function createEngineLeaseGuard(deps: { now: () => Date; log: (line: string) => void }): EngineLeaseGuard {
  const until = new Map<number, number>();
  /** The `until` of a lease already stopped for: a later reply that still says it (the cloud answers a lease until its own clock ends it) is not waited for again. */
  const stoppedFor = new Map<number, number>();
  let stop: SessionStopper | undefined;
  let busy = false;
  let echo = false;
  const guard: EngineLeaseGuard = {
    echoed(on) {
      echo = on;
      if (!on) {
        until.clear();
        stoppedFor.clear();
      }
    },
    holding: () => echo && until.size > 0,
    receive(lease) {
      if (!echo) return;
      const end = Date.parse(lease.until);
      if (!Number.isFinite(end) || end <= (stoppedFor.get(lease.repo_gh_id) ?? 0)) return;
      until.set(lease.repo_gh_id, Math.max(until.get(lease.repo_gh_id) ?? 0, end));
    },
    bind(next) {
      stop = next;
    },
    async check() {
      if (busy || stop === undefined || !echo) return;
      busy = true;
      try {
        for (const [repo, end] of [...until]) {
          const due = (): boolean => echo && until.get(repo) === end && deps.now().getTime() > end + LEASE_GRACE_MS;
          if (!due()) continue;
          deps.log(`fx-runner: engine lease for repository ${repo} ended and was not renewed; stopping its session (lease_expired)`);
          // `due` is asked again when the session's turn comes: a renewal, or a hello that withdrew the lease, that arrived while a cloud job held the session cancels the stop
          if (await stop(repo, due).catch(() => false)) { // fx-swallow-ok: a stop that threw ended nothing, so the lease stays and the next look tries again
            if (until.get(repo) === end) {
              until.delete(repo);
              stoppedFor.set(repo, end);
            }
          }
        }
      } finally {
        busy = false;
      }
    },
    async run(clock, signal) {
      while (!signal.aborted) {
        await clock.sleep(LEASE_CHECK_MS, signal);
        if (!signal.aborted) await guard.check();
      }
    },
  };
  return guard;
}
