/**
 * Forge workspace apps FA-11c: the two things this runner decides about an app backend job on its own, before any handler: whether the job is stale (C6, the per-install generation memory) and whether a marketplace app may start here
 * at all (C5, the runner's half). The cloud decides the same from its own facts; this is the second lock, for a cloud that is wrong or a job that is replayed.
 */
import type { AppBackendDesiredReply, AppBackendJob } from "@fulcrumaxe/runner-protocol";
import type { SandboxEngine } from "../vm/limits.js";

export type AppBackendAdmission = "ok" | "stale" | "not_desired";

export interface AppBackendGenerations {
  /** `stale`: the job's generation is at or below the highest applied for its install. `not_desired` (a start only): the latest desired list omits the install, or lists it at another generation, or no list has been read. */
  admit(job: AppBackendJob): AppBackendAdmission;
  /** True when the job's generation is at or below the highest applied for its install: such a job (a replay, or one that arrived after a later stop) is ignored. */
  stale(job: AppBackendJob): boolean;
  /** Remembers that a job was applied. The caller does this only once the job's effect is done; a refused or unsupported job is never recorded. */
  record(job: AppBackendJob): void;
  /**
   * Takes the latest desired list (already verified by `parseAppBackendDesired`) and returns the installs this runner started (and has not stopped) that the list no longer names, or names at a different generation
   * than the one started: the runner runs exactly what the list names, so those are to be stopped without waiting for a job.
   */
  setDesired(list: AppBackendDesiredReply): string[];
  /** The installs the latest list names (lower case), or undefined when none has been read. */
  desiredIds(): ReadonlySet<string> | undefined;
  /** Notes that an install's service was stopped outside a job (a desired-list stop), so the next list does not name it again. */
  markStopped(installId: string): void;
}

/** Memory of the highest generation applied per install, and of the latest desired list. Held in the process: a restart forgets it, and a start is then admitted only against a desired list read after the restart. */
export function createAppBackendGenerations(): AppBackendGenerations {
  const applied = new Map<string, { generation: number; started: boolean }>();
  let desired: Map<string, number> | undefined;
  const stale = (job: AppBackendJob): boolean => job.generation <= (applied.get(job.install_id.toLowerCase())?.generation ?? 0);
  return {
    stale,
    admit(job) {
      const id = job.install_id.toLowerCase();
      if (stale(job)) return "stale";
      if (job.kind === "app_backend_start" && desired?.get(id) !== job.generation) return "not_desired";
      return "ok";
    },
    record(job) {
      const id = job.install_id.toLowerCase();
      if (job.generation > (applied.get(id)?.generation ?? 0)) applied.set(id, { generation: job.generation, started: job.kind === "app_backend_start" });
    },
    setDesired(list) {
      desired = new Map(list.installs.map((i) => [i.install_id.toLowerCase(), i.generation]));
      return [...applied].filter(([id, a]) => a.started && desired?.get(id) !== a.generation).map(([id]) => id);
    },
    desiredIds: () => (desired === undefined ? undefined : new Set(desired.keys())),
    markStopped(installId) {
      const entry = applied.get(installId.toLowerCase());
      if (entry !== undefined) entry.started = false;
    },
  };
}

/**
 * C5, runner half, as tightened by the FA-12 design (9.3): a marketplace start (anything but `authored` counts, so an unknown value fails closed) runs here only if this machine holds no engine session or project. Whatever the sandbox
 * engine: a service runs under host bubblewrap beside the runner's own state, so a microVM host gets no exemption until a microVM service runtime exists. `engineBusy` is read fresh for each job by the caller; a caller that cannot tell passes `true`.
 */
export function appBackendLocalRefusal(job: AppBackendJob, state: { engine: SandboxEngine; engineBusy: boolean }): "marketplace_needs_microvm" | undefined {
  if (job.kind !== "app_backend_start" || job.origin === "authored") return undefined;
  return state.engineBusy ? "marketplace_needs_microvm" : undefined;
}
