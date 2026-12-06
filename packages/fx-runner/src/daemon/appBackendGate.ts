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
  /** Takes the latest desired list (already verified by `parseAppBackendDesired`) and returns the installs this runner started that the list no longer names: those are to be stopped without waiting for a job. */
  setDesired(list: AppBackendDesiredReply): string[];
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
      return [...applied].filter(([id, a]) => a.started && !desired?.has(id)).map(([id]) => id);
    },
  };
}

/**
 * C5, runner half: a start whose app came from the marketplace (anything but `authored` counts, so an unknown value fails closed) runs here only if this machine's live engine is a microVM or it holds no engine session or project.
 * `engineBusy` is read fresh for each job by the caller; a caller that cannot tell passes `true`.
 */
export function appBackendLocalRefusal(job: AppBackendJob, state: { engine: SandboxEngine; engineBusy: boolean }): "marketplace_needs_microvm" | undefined {
  if (job.kind !== "app_backend_start" || job.origin === "authored") return undefined;
  return state.engine === "microvm" || !state.engineBusy ? undefined : "marketplace_needs_microvm";
}
