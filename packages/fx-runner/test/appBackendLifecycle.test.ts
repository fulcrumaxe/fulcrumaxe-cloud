import { describe, expect, it } from "vitest";
import { SHUTDOWN_BUDGET_MS, SHUTDOWN_REPORT_MS, shutdownServices, startOfflineLease } from "../src/daemon/appBackendLifecycle.js";
import type { ServiceSupervisor } from "../src/daemon/appBackendSupervisor.js";

const LEASE_MS = 6 * 60 * 60 * 1000;
/** Forge FA-12b2: the 6-hour offline lease and the graceful shutdown, under a virtual clock. */
function clock() {
  let now = 1_000_000;
  const timers: Array<{ at: number; fire: () => void }> = [];
  const wait = (ms: number, signal: AbortSignal): Promise<void> =>
    new Promise((resolve) => {
      if (signal.aborted) return resolve();
      const entry = { at: now + ms, fire: resolve };
      timers.push(entry);
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
  const flush = (): Promise<void> => new Promise((r) => setImmediate(r));
  return {
    now: () => now,
    wait,
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        await flush();
        const next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (next === undefined) break;
        timers.splice(timers.indexOf(next), 1);
        now = Math.max(now, next.at);
        next.fire();
      }
      now = end;
      await flush();
    },
  };
}

describe("the offline lease", () => {
  it("stops every service once, with a log line and no report, after 6 hours without a verified reply", async () => {
    const c = clock();
    let stops = 0;
    const said: string[] = [];
    const lease = startOfflineLease({ now: c.now, wait: c.wait, stopAll: async () => void stops++, say: (l) => void said.push(l) });
    await c.advance(LEASE_MS - 120_000);
    expect(stops).toBe(0);
    await c.advance(180_000);
    expect(stops).toBe(1);
    await c.advance(3 * 3600_000);
    expect(stops).toBe(1);
    expect(said).toHaveLength(1);
    lease.close();
    await lease.done;
  });
  it("a verified reply restarts the 6 hours, and after a stop re-arms the lease", async () => {
    const c = clock();
    let stops = 0;
    const lease = startOfflineLease({ now: c.now, wait: c.wait, stopAll: async () => void stops++, say: () => undefined });
    for (let i = 0; i < 5; i++) {
      await c.advance(LEASE_MS - 600_000);
      lease.verified();
    }
    expect(stops).toBe(0);
    await c.advance(LEASE_MS + 120_000);
    expect(stops).toBe(1);
    lease.verified();
    await c.advance(LEASE_MS + 120_000);
    expect(stops).toBe(2);
    lease.close();
    await lease.done;
  });
  it("a stop that fails is tried again at every check until it succeeds, and then not again", async () => {
    const c = clock();
    let tries = 0;
    const lease = startOfflineLease({ now: c.now, wait: c.wait, stopAll: async () => void (++tries < 3 && (await Promise.reject(new Error("x")))), say: () => undefined });
    await c.advance(LEASE_MS + 30_000);
    expect(tries).toBe(1);
    await c.advance(60_000);
    expect(tries).toBe(2);
    await c.advance(60_000);
    expect(tries).toBe(3);
    await c.advance(3 * 3600_000);
    expect(tries).toBe(3);
    lease.close();
    await lease.done;
  });
});

describe("graceful shutdown", () => {
  const service = (takes: number, c: ReturnType<typeof clock>, empty = true, log: string[] = [], name = "s"): ServiceSupervisor =>
    ({ stop: async () => (log.push(`${name}:start`), takes > 0 && (await c.wait(takes, new AbortController().signal)), log.push(`${name}:end`), { empty }) }) as unknown as ServiceSupervisor;

  it("stops every service at the same time, then gives the reports their own 5 seconds", async () => {
    const c = clock();
    const log: string[] = [];
    let flushed = false;
    const done = shutdownServices([service(4000, c, true, log, "a"), service(9000, c, true, log, "b")], { wait: c.wait, flushReports: async () => (await c.wait(60_000, new AbortController().signal), void (flushed = true)) });
    await c.advance(1);
    expect(log.slice(0, 2).sort()).toEqual(["a:start", "b:start"]);
    await c.advance(9_000);
    expect(log.filter((l) => l.endsWith("end"))).toHaveLength(2);
    await c.advance(SHUTDOWN_REPORT_MS);
    expect(await done).toEqual({ empty: true });
    expect(flushed).toBe(false);
  });
  it("gives up on a service that does not end inside 15 seconds, and says the scopes are not empty", async () => {
    const c = clock();
    let flushedAt = -1;
    const start = c.now();
    const done = shutdownServices([service(60_000, c), service(100, c)], { wait: c.wait, flushReports: async () => void (flushedAt = c.now() - start) });
    await c.advance(SHUTDOWN_BUDGET_MS + 10);
    expect(await done).toEqual({ empty: false });
    expect(flushedAt).toBeGreaterThanOrEqual(SHUTDOWN_BUDGET_MS);
  });
  it("reports whether any scope was left non-empty, and a service whose stop throws counts as not empty", async () => {
    const c = clock();
    const broken = { stop: () => Promise.reject(new Error("x")) } as unknown as ServiceSupervisor;
    expect(await shutdownServices([service(0, c, false), service(0, c)], { wait: c.wait, flushReports: async () => undefined })).toEqual({ empty: false });
    expect(await shutdownServices([broken], { wait: c.wait, flushReports: async () => undefined })).toEqual({ empty: false });
  });
});
