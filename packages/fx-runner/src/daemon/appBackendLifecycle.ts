/**
 * Forge FA-12b2: the two ways every service on this machine ends together: the runner is asked to stop, or the cloud has not been heard from for too long.
 *
 * A runner that is killed outright needs no code here: bubblewrap dies with its parent and takes the whole namespace with it (the real-bubblewrap suite pins that).
 */
import type { ServiceSupervisor } from "./appBackendSupervisor.js";

export const SHUTDOWN_BUDGET_MS = 15_000;
export const SHUTDOWN_REPORT_MS = 5_000;
export const LEASE_MS = 6 * 60 * 60 * 1000;
const LEASE_CHECK_MS = 60_000;

type Wait = (ms: number, signal: AbortSignal) => Promise<void>;

/** Resolves `"late"` when `ms` pass first; the wait is cancelled as soon as the work is done. */
async function within<T>(work: Promise<T>, ms: number, wait: Wait): Promise<{ value: T } | "late"> {
  const cancel = new AbortController();
  try {
    return await Promise.race([work.then((value) => ({ value })), wait(ms, cancel.signal).then(() => "late" as const)]);
  } finally {
    cancel.abort();
  }
}

/**
 * The runner was asked to stop: every service is ended whole, all at once, within `SHUTDOWN_BUDGET_MS`. Then the stop reports each one queued get `SHUTDOWN_REPORT_MS` to leave (best effort: the
 * cloud's tombstone and desired-list logic never depend on them). `empty` is true only when every service confirmed an empty scope inside the budget.
 */
export async function shutdownServices(services: Iterable<ServiceSupervisor>, deps: { wait: Wait; flushReports(): Promise<void>; budgetMs?: number; reportMs?: number }): Promise<{ empty: boolean }> {
  const stops = [...services].map((service) => service.stop().then((r) => r.empty, () => false));
  const ended = await within(Promise.all(stops), deps.budgetMs ?? SHUTDOWN_BUDGET_MS, deps.wait);
  await within(deps.flushReports().catch(() => undefined), deps.reportMs ?? SHUTDOWN_REPORT_MS, deps.wait);
  return { empty: ended !== "late" && ended.value.every(Boolean) };
}

export interface OfflineLease {
  /** Called for every verified claim or heartbeat reply from the cloud. */
  verified(): void;
  /** Ends the watch (the runner is stopping). */
  close(): void;
  readonly done: Promise<void>;
}

/**
 * The offline lease: when no verified reply has come from the cloud for `LEASE_MS` (counted from the runner's start until the first), `stopAll` runs, with no report, until it succeeds. Nothing starts a service again but a
 * fresh signed start, so a takedown that cannot reach a cut-off machine still takes effect there within 6 hours. A later verified reply re-arms the lease.
 */
export function startOfflineLease(deps: { now(): number; wait: Wait; stopAll(): Promise<void>; say(line: string): void; leaseMs?: number; checkMs?: number }): OfflineLease {
  const closing = new AbortController();
  let heard = deps.now();
  let tripped = false;
  const done = (async () => {
    while (!closing.signal.aborted) {
      await deps.wait(deps.checkMs ?? LEASE_CHECK_MS, closing.signal);
      if (closing.signal.aborted || tripped || deps.now() - heard < (deps.leaseMs ?? LEASE_MS)) continue;
      deps.say("fx-runner: app backends: no verified reply from the cloud within the lease; stopping every service");
      // Counted as done only once the stop has succeeded: a failed stop is tried again at the next check.
      tripped = await deps.stopAll().then(() => true, () => false);
    }
  })();
  return {
    verified() {
      heard = deps.now();
      tripped = false;
    },
    close: () => closing.abort(),
    done,
  };
}
