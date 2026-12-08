/**
 * Forge FA-12b3a: what the runner does with an app backend job once it is verified and not stale: admit it against the desired list, refuse it locally, fetch its bundle and secrets, hand it to a supervisor, and stop, delete or
 * reconcile installs. One host per runner process; it owns the table of installs that have a service now.
 *
 * Order and locks: every operation on one install runs under that install's keyed lock, so a delete that arrives while the service is still stopping waits for the stop and removes nothing before the scope is confirmed empty
 * (`removeTree` and `deleteInstall` run only after `stop()` answered `empty`). Bundle fetches run one at a time across ALL installs (FU-640), so eight starts never hold eight bundles at once.
 *
 * What it reports are closed states and codes only; a secret value, a path or the cloud's own text is never in a report, a log line or an error.
 */
import { APP_BACKEND_CEILINGS, AppBackendRefusal, parseAppBackendDesired, parseAppBackendSecrets, type AppBackendDesiredReply, type AppBackendJob, type AppBackendStateReport } from "@fulcrumaxe/runner-protocol";
import { existsSync } from "node:fs";
import type { ServiceSecret } from "../sandbox/serviceSandbox.js";
import { serviceDirs } from "../sandbox/serviceSandbox.js";
import type { SandboxEngine } from "../vm/limits.js";
import { appBackendLocalRefusal, type AppBackendGenerations } from "./appBackendGate.js";
import { BundleRefusal, deleteInstall, installBundle, installDir, markUninstalled, readRunnerRecordState, removeOldBundles, removeTree, verifyBundleOnDisk, writeRunnerRecord } from "./appBackendFiles.js";
import type { ServiceSupervisor } from "./appBackendSupervisor.js";
import type { RunnerClient } from "./client.js";
import { withKeyLock } from "./keyedLock.js";

/** At most this many services at once on one runner. */
export const MAX_BACKENDS = 8;
/**
 * Why a job could not be finished here, as a closed local reason (it goes in the runner's log line, never the cloud's text). The cloud's own code enum has no word for these, so each is reported as `failed` / `start_failed`;
 * the local reason is what tells an operator apart a stuck stop from a stuck delete or a damaged record.
 */
export type LocalReason = "stop_stuck" | "delete_stuck" | "replace_stuck" | "record_unreadable" | "jwks_unavailable";
type StartJob = Extract<AppBackendJob, { kind: "app_backend_start" }>;
const FETCH_KEY = "app-backend:bundle-fetch";
const installKey = (id: string): string => `app-backend:${id}`;

export interface SuperviseInput {
  job: StartJob;
  secrets: readonly ServiceSecret[];
  report(report: AppBackendStateReport): void;
  /** The checks that must hold again before each restart; a report back ends the service with it. */
  beforeRestart(signal: AbortSignal): Promise<AppBackendStateReport | undefined>;
}

export interface AppBackendHostDeps {
  stateDir: string;
  client: Pick<RunnerClient, "appBackendState" | "appBackendFile" | "appBackendDesired" | "appBackendSecrets">;
  generations: AppBackendGenerations;
  engine(): SandboxEngine;
  engineBusy(): boolean;
  /** The service-limit probe's answer now (the limits are enforced on this machine). */
  limitsEnforced(): boolean;
  totalMemoryMb(): number;
  now(): number;
  say(line: string): void;
  /** Builds the supervisor and starts it; the real one wraps `createServiceSupervisor`. */
  supervise(input: SuperviseInput): ServiceSupervisor;
  /** FA-13d: true when a valid JWKS snapshot exists (refreshed first when it is over an hour old). The runtime always passes it; a start with no snapshot is refused. Absent only in a test of something else. */
  ensureJwks?(): Promise<boolean>;
}

export interface AppBackendHost {
  /** Works one verified, non-stale job to its end. Nothing is recorded as applied unless its effect is done. */
  handle(job: AppBackendJob): Promise<void>;
  /** R12: a start for a generation this runner already has answers with the state it has, and returns true; it starts nothing. */
  repeat(job: AppBackendJob): Promise<boolean>;
  /** FA-12.5: when the digest differs from the last applied one, reads the list over the signed route and stops what it no longer wants. Outside the job slot. */
  reconcile(digest: string): Promise<void>;
  /** The installs with a service running or starting (the sweeper's `busy` set). */
  busyIds(): ReadonlySet<string>;
  /** Forge FA-15: the installs this runner started and has running now (last report `running`), with the generation each runs at: the only ones the relay forwarder serves. */
  servable(): ReadonlyMap<string, number>;
  /** The memory limits of those services and of starts admitted but not yet running, summed: what admission must see as already taken. */
  reservedMemoryMb(): number;
  /** The supervisors of the services running or starting now (for the runner's shutdown and the offline lease). */
  supervisors(): ServiceSupervisor[];
  /** Resolves once every state report queued so far has been sent (or failed). */
  flushReports(): Promise<void>;
}

interface Entry {
  generation: number;
  memoryMb: number;
  supervisor: ServiceSupervisor;
  last: AppBackendStateReport | undefined;
  ended: boolean;
  /** A stop could not confirm the scope empty: the service may still be running, so the install stays busy and is never swept or deleted. */
  stuck: boolean;
  queue: Promise<void>;
}

export function createAppBackendHost(deps: AppBackendHostDeps): AppBackendHost {
  const entries = new Map<string, Entry>();
  /** The memory of each start that passed admission and has no entry yet; counted with the entries so concurrent starts cannot together pass the cap or the headroom. */
  const reserved = new Map<string, number>();
  /** Stops a desired-list read set off from inside a start: run beside the start, never under its lock (two starts waiting on each other's lock would deadlock). */
  const pending = new Set<Promise<void>>();
  let listReadAt: number | undefined;
  let lastDigest: string | undefined;
  let restartReported = false;
  const closed = (event: string, id: string, detail = ""): void => deps.say(`fx-runner: app backend ${id}: ${event}${detail}`);
  const send = (id: string, report: AppBackendStateReport): Promise<void> => deps.client.appBackendState(id, report).then(() => undefined, () => undefined);
  const say = (id: string, report: AppBackendStateReport): Promise<void> => {
    const entry = entries.get(id);
    if (entry === undefined) return send(id, report);
    entry.last = report;
    entry.queue = entry.queue.then(() => send(id, report));
    return entry.queue;
  };
  const live = (): Entry[] => [...entries.values()].filter((e) => !e.ended || e.stuck);

  /**
   * Stops the service of an install (under its lock already). `none`: there was no service (the caller says `stopped`); `empty`: it ended, its scope is confirmed empty and the supervisor has already reported `stopped`;
   * `stuck`: the scope could not be confirmed empty, so nothing may be removed.
   */
  async function stopEntry(id: string): Promise<"none" | "empty" | "stuck"> {
    const entry = entries.get(id);
    if (entry === undefined) return "none";
    const { empty } = await entry.supervisor.stop();
    entry.stuck = !empty;
    await entry.queue;
    if (empty) entries.delete(id);
    return empty ? "empty" : "stuck";
  }
  /** The `stopped` report, for an install whose service was not running (a running one already said so). */
  const stoppedAfter = async (id: string, was: "none" | "empty"): Promise<void> => (was === "none" ? send(id, { state: "stopped", code: "none" }) : undefined);

  /**
   * Notes the list at once (so the admission that follows sees it), then stops what it no longer wants, one install lock at a time and never while holding another. What it walks: the installs recorded as started, and every
   * install that has a service or an admitted start now (`starting` is only kept out of the restart report: its own start is about to run), so a start still in flight when the list drops it (or a lower generation left running by a start that was then dropped) is stopped once it holds its lock again.
   */
  async function applyList(list: AppBackendDesiredReply, starting?: string): Promise<void> {
    listReadAt = deps.now();
    lastDigest = list.digest;
    const stale = deps.generations.setDesired(list);
    const wanted = new Map(list.installs.map((i) => [i.install_id.toLowerCase(), i.generation]));
    for (const id of new Set([...stale, ...entries.keys(), ...reserved.keys()])) {
      await withKeyLock(installKey(id), async () => {
        // A service that a start has since brought up at the generation the list names is what the list wants: it stays. An install that was only walked for an admitted start that ended without a service has nothing to stop.
        if (entries.get(id)?.generation === wanted.get(id)) return;
        if (!stale.includes(id) && !entries.has(id)) return;
        const was = await stopEntry(id);
        if (was === "stuck") return closed("failed", id, " (local: stop_stuck)");
        deps.generations.markStopped(id);
        if (!wanted.has(id) && existsSync(installDir(deps.stateDir, id))) markUninstalled(deps.stateDir, id, deps.now());
        await stoppedAfter(id, was);
      });
    }
    if (!restartReported) {
      restartReported = true;
      for (const id of wanted.keys()) if (id !== starting && !entries.has(id) && !reserved.has(id)) await send(id, { state: "stopped", code: "none" });
    }
  }

  /** Runs `work` beside the caller; `handle` waits for it after its own lock is released. */
  function detach(work: Promise<void>): void {
    const task: Promise<void> = work
      .then(
        () => undefined,
        (error: unknown) => closed("failed", "list", ` (local: ${(error as Error).name})`),
      )
      .finally(() => void pending.delete(task));
    pending.add(task);
  }

  async function readList(): Promise<AppBackendDesiredReply | undefined> {
    const reply = await deps.client.appBackendDesired().catch(() => undefined);
    if (reply?.kind !== "body") return undefined;
    try {
      return parseAppBackendDesired(reply.body);
    } catch (error) {
      // fx-swallow-ok: a list that does not check out is refused with its closed code only; nothing of it is kept
      deps.say(`fx-runner: app backend desired list refused (${error instanceof AppBackendRefusal ? error.code : "error"})`);
      return undefined;
    }
  }

  /** The gates that must hold at admission, again at spawn time and before every restart. */
  function refusal(job: StartJob): AppBackendStateReport["code"] | undefined {
    if (appBackendLocalRefusal(job, { engine: deps.engine(), engineBusy: deps.engineBusy() }) !== undefined) return "start_failed";
    if (!deps.limitsEnforced()) return "start_failed";
    return undefined;
  }

  async function pullSecrets(job: StartJob): Promise<ServiceSecret[]> {
    if (job.secret_names.length === 0) return [];
    const reply = await deps.client.appBackendSecrets(job.job_id).catch(() => undefined);
    if (reply?.kind !== "body") throw new AppBackendRefusal("bad_secrets");
    const values = parseAppBackendSecrets(reply.body, job);
    const secrets = job.secret_names.map((name) => ({ name, value: values.get(name) as string }));
    if (secrets.some((s) => s.value.includes("\u0000"))) throw new AppBackendRefusal("bad_secrets");
    return secrets;
  }

  async function start(job: StartJob): Promise<void> {
    const id = job.install_id.toLowerCase();
    const fail = async (code: AppBackendStateReport["code"]): Promise<void> => void (await send(id, { state: "failed", code }));
    let admitted = deps.generations.admit(job);
    // A list read in the same millisecond the job was issued may have been read before it was, so it does not cover it: read again (`<=`, not `<`).
    if (admitted === "not_desired" && (listReadAt === undefined || listReadAt <= Date.parse(job.issued_at))) {
      const list = await readList();
      if (list !== undefined) detach(applyList(list, id));
      admitted = deps.generations.admit(job);
    }
    // A second `not_desired` (or a job that went stale meanwhile) is dropped: nothing is reported or recorded.
    if (admitted !== "ok") return void closed("start dropped", id, ` (${admitted})`);
    const refused = refusal(job);
    if (refused !== undefined) return fail(refused);
    if (job.egress_hosts.length > 0 || job.egress_from_secret.length > 0) return fail("unsupported");
    const l = job.limits;
    if (l.memory_mb > APP_BACKEND_CEILINGS.memory_mb || l.tasks > APP_BACKEND_CEILINGS.tasks || l.cpu_percent > APP_BACKEND_CEILINGS.cpu_percent || l.disk_mb > APP_BACKEND_CEILINGS.disk_mb) return fail("start_failed");
    // The cap and the headroom are checked and taken in one step, with no await between: another start admitted a moment later sees this one. The install's own running service (a lower generation) is replaced, so it is not counted.
    if (!room(id, l.memory_mb)) return fail("start_failed");
    reserved.set(id, l.memory_mb);
    try {
      await run(job, id, fail);
    } finally {
      reserved.delete(id);
    }
  }

  /** What the cap and the headroom leave for a start of this install: every other service running or starting, and every other admitted start, counted. */
  function room(id: string, memoryMb: number): boolean {
    let count = 0;
    let mb = 0;
    for (const [other, e] of entries) {
      if (other === id || (e.ended && !e.stuck)) continue;
      count += 1;
      mb += e.memoryMb;
    }
    for (const [other, m] of reserved) {
      if (other === id) continue;
      count += 1;
      mb += m;
    }
    return count < MAX_BACKENDS && mb + memoryMb <= deps.totalMemoryMb() / 2;
  }

  async function run(job: StartJob, id: string, fail: (code: AppBackendStateReport["code"]) => Promise<void>): Promise<void> {
    const l = job.limits;
    let secrets: ServiceSecret[];
    // No snapshot has ever been obtained: nothing is fetched or written for a service that could not check a token.
    if (deps.ensureJwks !== undefined && !(await deps.ensureJwks().catch(() => false))) {
      closed("failed", id, " (local: jwks_unavailable)");
      return fail("start_failed");
    }
    try {
      await withKeyLock(FETCH_KEY, () => installBundle(deps.stateDir, job, (path, max) => deps.client.appBackendFile(job.job_id, path, max)));
      secrets = await pullSecrets(job);
    } catch (error) {
      // fx-swallow-ok: mapped to a closed code only; the error's own text could hold a path, the cloud's words or a secret value
      await removeTree(serviceDirs(deps.stateDir, job).bundleDir).catch(() => undefined);
      return fail(error instanceof BundleRefusal ? error.code : error instanceof AppBackendRefusal ? "secret_unavailable" : "start_failed");
    }
    // The engine may have become busy since admission: refuse again right before the process starts (TODO 3).
    const late = refusal(job);
    if (late !== undefined) {
      await removeTree(serviceDirs(deps.stateDir, job).bundleDir).catch(() => undefined);
      return fail(late);
    }
    if ((await stopEntry(id)) === "stuck") {
      // The new bundle was written for a service that will not start: it is removed, and the running one is left to the stop that is stuck.
      await removeTree(serviceDirs(deps.stateDir, job).bundleDir).catch(() => undefined);
      closed("failed", id, " (local: replace_stuck)");
      return fail("start_failed");
    }

    const first = defer<AppBackendStateReport>();
    const supervisor = deps.supervise({
      job,
      secrets,
      report: (report) => {
        void say(id, report);
        if (report.state !== "starting") first.resolve(report);
      },
      beforeRestart: async (signal) => {
        const again = refusal(job);
        if (again !== undefined) return { state: "failed", code: again };
        // The bundle on disk is hashed again against the signed list; a stop that lands meanwhile ends the hashing.
        return (await verifyBundleOnDisk(deps.stateDir, job, signal)) === "changed" ? { state: "failed", code: "bundle_mismatch" } : undefined;
      },
    });
    const entry: Entry = { generation: job.generation, memoryMb: l.memory_mb, supervisor, last: undefined, ended: false, stuck: false, queue: Promise.resolve() };
    entries.set(id, entry);
    reserved.delete(id);
    void supervisor.done.then(() => {
      entry.ended = true;
      first.resolve({ state: "failed", code: "start_failed" });
    });
    const outcome = await first.promise;
    if (outcome.state === "running") {
      // The list may have moved while this start ran: a service the current list does not name at this generation is not kept.
      if (deps.generations.admit(job) === "not_desired") {
        if ((await stopEntry(id)) === "stuck") closed("failed", id, " (local: stop_stuck)");
        await removeTree(serviceDirs(deps.stateDir, job).bundleDir).catch(() => undefined);
        return void closed("start dropped", id, " (the list moved on while it started)");
      }
      writeRunnerRecord(deps.stateDir, id, { generation: job.generation });
      deps.generations.record(job);
      await removeOldBundles(deps.stateDir, id, job.generation);
      return;
    }
    // Never ran: the supervisor ended with its report. Nothing is recorded, so the same generation may be tried again.
    await supervisor.done;
    entries.delete(id);
    await removeTree(serviceDirs(deps.stateDir, job).bundleDir).catch(() => undefined);
  }

  async function stop(job: Extract<AppBackendJob, { kind: "app_backend_stop" }>): Promise<void> {
    const id = job.install_id.toLowerCase();
    const own = entries.get(id);
    if (own !== undefined && job.generation < own.generation) return void closed("stop dropped", id, " (older than the service)");
    const was = await stopEntry(id);
    if (was === "stuck") return void (closed("failed", id, " (local: stop_stuck)"), await send(id, { state: "failed", code: "start_failed" }));
    if ((job.reason === "uninstall" || job.reason === "takedown") && existsSync(installDir(deps.stateDir, id))) markUninstalled(deps.stateDir, id, deps.now());
    await stoppedAfter(id, was);
    deps.generations.record(job);
  }

  async function remove(job: Extract<AppBackendJob, { kind: "app_backend_delete" }>): Promise<void> {
    const id = job.install_id.toLowerCase();
    const own = entries.get(id);
    const record = readRunnerRecordState(deps.stateDir, id);
    // A record that cannot be read says nothing about the generation, so it cannot be taken as 0: a delete for an older generation would pass. The install is kept until the record is put right.
    if (record.kind === "unreadable" && existsSync(installDir(deps.stateDir, id))) return void (closed("failed", id, " (local: record_unreadable)"), await send(id, { state: "failed", code: "start_failed" }));
    const persisted = record.kind === "ok" ? record.record.generation : undefined;
    if ((own !== undefined && job.generation < own.generation) || (persisted !== undefined && job.generation < persisted)) return void closed("delete dropped", id, " (older than the install's own)");
    // The directory is removed only once the service is confirmed gone: a service still running would race the walk.
    const was = await stopEntry(id);
    if (was === "stuck") return void (closed("failed", id, " (local: delete_stuck)"), await send(id, { state: "failed", code: "start_failed" }));
    await deleteInstall(deps.stateDir, id);
    await stoppedAfter(id, was);
    deps.generations.record(job);
  }

  return {
    async handle(job) {
      const id = job.install_id.toLowerCase();
      try {
        await withKeyLock(installKey(id), async () => {
          if (job.kind === "app_backend_start") await start(job);
          else if (job.kind === "app_backend_stop") await stop(job);
          else await remove(job);
        });
      } catch (error) {
        // fx-swallow-ok: only the error's name is logged; the message could hold a path or a value
        closed("failed", id, ` (local: ${(error as Error).name})`);
        await send(id, { state: "failed", code: "start_failed" });
      }
      // Outside the lock now: whatever a desired-list read in this job set off is finished before the job is.
      await Promise.all([...pending]);
    },
    async repeat(job) {
      const own = entries.get(job.install_id.toLowerCase());
      if (job.kind !== "app_backend_start" || own === undefined || own.generation !== job.generation) return false;
      await send(job.install_id.toLowerCase(), own.last ?? { state: "starting", code: "none" });
      return true;
    },
    async reconcile(digest) {
      if (digest === lastDigest) return;
      const list = await readList();
      if (list !== undefined) await applyList(list);
    },
    servable: () => new Map([...entries].filter(([, e]) => !e.ended && !e.stuck && e.last?.state === "running").map(([id, e]) => [id, e.generation] as const)),
    busyIds: () => new Set([...entries].filter(([, e]) => !e.ended || e.stuck).map(([id]) => id)),
    reservedMemoryMb: () => live().reduce((sum, e) => sum + e.memoryMb, 0) + [...reserved.values()].reduce((sum, m) => sum + m, 0),
    supervisors: () => live().map((e) => e.supervisor),
    flushReports: async () => void (await Promise.all([...entries.values()].map((e) => e.queue))),
  };
}

function defer<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
