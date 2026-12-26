import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { Pool } from "pg";
import { markWorkPending, setPendingHooks } from "@fx/core/src/pendingWork";
import { API_SWEEP_KICK_BODY, API_SWEEP_KICK_HEADER, VERIFY_SWEEP_KICK_BODY, VERIFY_SWEEP_KICK_HEADER, apiSweepKickHeader, apiSweepKickKey, verifySweepKickHeader, verifySweepKickKey } from "@fx/webhooks";
import { resolveSurfaces, type SurfaceKey } from "@fx/features/src/surfaces";
import type { SurfaceSnapshot } from "@fx/features/src/surfaceRead";
import { makeRegion, storeOf, type FakeRegion } from "./support/runtimeCacheFake";
import { stageResumeSweepHandler } from "../app/api/cron/stage-resume-sweep/handler";
import { mergeQueueSweepHandler } from "../app/api/cron/merge-queue-sweep/handler";
import { branchCleanupHandler } from "../app/api/cron/branch-cleanup/handler";
import { handoffSweepHandler } from "../app/api/cron/handoff-sweep/handler";
import { proposalVerifySweepHandler, proposalVerifySweepKickHandler } from "../app/api/cron/proposal-verify-sweep/handler";
import { setupRequestCheckHandler } from "../app/api/cron/setup-request-check/handler";
import { apiSweepHandler, apiSweepKickHandler, defaultApiSweepDeps, gatedApiSweepDeps, notYetImplementedSender } from "../app/api/cron/api-sweep/handler";
import { CRON_SURFACE_TTL_MS, createCronSurfaceCheck, resetCronSurfaceSaid } from "../lib/surfaces/cronSurface";

/**
 * D#893 PR-5b: the gated crons. For each one: with its surface off everywhere the tick is a counted skip (200, never an error) that builds no worker, opens no
 * connection of its own, and moves a waiting pending-work marker to the next backstop slot, so the work is taken at that slot once the surface is on; with the surface on it runs as before. `createCronSurfaceCheck` is tested on its own below: engine-only in
 * production, any account override that is on, a failed read, and the memo.
 */
const SECRET = "test-cron-secret";
const START = Date.parse("2026-12-04T12:00:00Z");
const clock = { value: START };
let region: FakeRegion;
const SKIP = { skipped: true, reason: "surface_off" };

beforeEach(() => {
  clock.value = START;
  // The api-sweep handler takes no clock of its own: every clock the code reads is this one.
  vi.spyOn(Date, "now").mockImplementation(() => clock.value);
  resetCronSurfaceSaid();
  region = makeRegion(clock);
  setPendingHooks({ store: storeOf(region) });
});
afterEach(() => {
  setPendingHooks(null);
  vi.restoreAllMocks();
});

const get = (name: string) => new NextRequest(`https://example.test/api/cron/${name}`, { method: "GET", headers: { authorization: `Bearer ${SECRET}` } });
const off = async (): Promise<boolean> => false;
const on = async (): Promise<boolean> => true;
/** The start of the next half-hour backstop slot: where an off tick puts a waiting marker. */
const nextSlot = (): number => (Math.floor(clock.value / 1_800_000) + 1) * 1_800_000;
const due = async (name: Parameters<typeof markWorkPending>[0]): Promise<void> => {
  region.entries.set(`lastrun:${name}`, { json: JSON.stringify(clock.value), expiresAt: clock.value + 3_600_000 });
  await markWorkPending(name, { since: clock.value - 120_000 });
};
const marker = (name: string): number | null => {
  const e = region.entries.get(`pending:${name}`);
  return e ? (JSON.parse(e.json) as number) : null;
};

describe("a gated cron with its surface off everywhere", () => {
  it("stage-resume-sweep: a counted skip, no worker; on, it runs", async () => {
    await due("stage-resume-sweep");
    const getWorker = vi.fn(async () => ({ sweepParkedStages: vi.fn(async () => ({ stages: 1, listed: 0, refreshed: 0, resumed: 0, skipped: 0, failed: 0, nextDueAt: null })) }));
    const log = vi.fn();
    const deps = { cronSecret: SECRET, getWorker: getWorker as never, log, now: () => clock.value };
    const res = await stageResumeSweepHandler(get("stage-resume-sweep"), { ...deps, surfaceActive: off });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(SKIP);
    expect(getWorker).not.toHaveBeenCalled();
    expect(marker("stage-resume-sweep")).toBe(nextSlot());
    clock.value = nextSlot();
    expect(log).toHaveBeenCalledWith("cron.surface_skip stage-resume-sweep");
    await stageResumeSweepHandler(get("stage-resume-sweep"), { ...deps, surfaceActive: on });
    expect(getWorker).toHaveBeenCalledTimes(1);
  });

  it("merge-queue-sweep", async () => {
    await due("merge-queue-sweep");
    const sweep = vi.fn(async () => ({ listed: 0, reclaimed: 0, ticked: 0, failed: 0 }));
    const deps = { cronSecret: SECRET, sweep, recheckMs: 1000, log: vi.fn(), now: () => clock.value };
    const res = await mergeQueueSweepHandler(get("merge-queue-sweep"), { ...deps, surfaceActive: off });
    expect(await res.json()).toEqual(SKIP);
    expect(sweep).not.toHaveBeenCalled();
    expect(marker("merge-queue-sweep")).toBe(nextSlot());
    clock.value = nextSlot();
    await mergeQueueSweepHandler(get("merge-queue-sweep"), { ...deps, surfaceActive: on });
    expect(sweep).toHaveBeenCalledTimes(1);
  });

  it("branch-cleanup", async () => {
    await due("branch-cleanup");
    const getWorker = vi.fn(async () => ({ sweepBranchCleanups: vi.fn(async () => ({ listed: 0, nextDueAt: null })), sweepPrSlotHolders: vi.fn() }));
    const deps = { cronSecret: SECRET, getWorker: getWorker as never, github: (() => undefined) as never, log: vi.fn(), now: () => clock.value };
    const res = await branchCleanupHandler(get("branch-cleanup"), { ...deps, surfaceActive: off });
    expect(await res.json()).toEqual(SKIP);
    expect(getWorker).not.toHaveBeenCalled();
    clock.value = nextSlot();
    await branchCleanupHandler(get("branch-cleanup"), { ...deps, surfaceActive: on });
    expect(getWorker).toHaveBeenCalledTimes(1);
  });

  it("handoff-sweep: both passes are skipped in one answer, with no sleep between them", async () => {
    await due("handoff-sweep");
    const getWorker = vi.fn(async () => ({ sweepRunHandoffs: vi.fn(async () => ({ listed: 0, nextDueAt: null })) }));
    const sleep = vi.fn(async () => undefined);
    const deps = { cronSecret: SECRET, getWorker: getWorker as never, log: vi.fn(), sleep, now: () => clock.value };
    const res = await handoffSweepHandler(get("handoff-sweep"), { ...deps, surfaceActive: off });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ passes: [SKIP] });
    expect(getWorker).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
    clock.value = nextSlot();
    await handoffSweepHandler(get("handoff-sweep"), { ...deps, surfaceActive: on });
    expect(getWorker).toHaveBeenCalled();
  });

  it("proposal-verify-sweep: the cron tick and the signed kick", async () => {
    await due("proposal-verify-sweep");
    const getWorker = vi.fn(async () => null);
    const schedule = vi.fn();
    const deps = { cronSecret: SECRET, getWorker: getWorker as never, log: vi.fn(), now: () => clock.value };
    const res = await proposalVerifySweepHandler(get("proposal-verify-sweep"), { ...deps, surfaceActive: off });
    expect(await res.json()).toEqual(SKIP);
    expect(getWorker).not.toHaveBeenCalled();

    const nowSeconds = Math.floor(clock.value / 1000);
    const kick = () => new Request("https://example.test/api/cron/proposal-verify-sweep", { method: "POST", body: VERIFY_SWEEP_KICK_BODY, headers: { [VERIFY_SWEEP_KICK_HEADER]: verifySweepKickHeader(verifySweepKickKey(SECRET), nowSeconds) } });
    const kicked = await proposalVerifySweepKickHandler(kick(), { ...deps, surfaceActive: off, schedule, nowSeconds: () => nowSeconds });
    expect(kicked.status).toBe(202);
    expect(schedule).not.toHaveBeenCalled();
    const live = await proposalVerifySweepKickHandler(kick(), { ...deps, surfaceActive: on, schedule, nowSeconds: () => nowSeconds });
    expect(live.status).toBe(202);
    expect(schedule).toHaveBeenCalledTimes(1);
  });

  it("api-sweep: the cron tick and the signed kick", async () => {
    await due("api-sweep");
    const runSweepFn = vi.fn(async () => ({ fanOut: { eventsProcessed: 0 }, sent: { claimed: 0 }, disabledEndpoints: [], purged: {} }) as never);
    const nextDue = vi.fn(async () => null);
    const base = { cronSecret: SECRET, platformOpsPool: {} as Pool, sender: notYetImplementedSender };
    const res = await apiSweepHandler(get("api-sweep"), { ...base, surfaceActive: off }, runSweepFn, nextDue);
    expect(await res.json()).toEqual(SKIP);
    expect(runSweepFn).not.toHaveBeenCalled();

    const nowSeconds = Math.floor(clock.value / 1000);
    const kick = () => new Request("https://example.test/api/cron/api-sweep", { method: "POST", body: API_SWEEP_KICK_BODY, headers: { [API_SWEEP_KICK_HEADER]: apiSweepKickHeader(apiSweepKickKey(SECRET), nowSeconds) } });
    const schedule = vi.fn();
    const kicked = await apiSweepKickHandler(kick(), { cronSecret: SECRET, schedule, sweepDeps: () => ({ ...base, surfaceActive: off }), nowSeconds: () => nowSeconds }, runSweepFn, nextDue);
    expect(kicked.status).toBe(202);
    expect(schedule).not.toHaveBeenCalled();
    await apiSweepKickHandler(kick(), { cronSecret: SECRET, schedule, sweepDeps: () => ({ ...base, surfaceActive: on }), nowSeconds: () => nowSeconds }, runSweepFn, nextDue);
    expect(schedule).toHaveBeenCalledTimes(1);
  });

  it("api-sweep: the route's deps carry the gate, and building them opens no pool (the pool getter stays lazy)", () => {
    const deps = gatedApiSweepDeps();
    expect(typeof deps.surfaceActive).toBe("function");
    expect(defaultApiSweepDeps().surfaceActive).toBeUndefined();
  });

  it("setup-request-check is shared: with pipeline off the engine's twin sweep still runs and only the plane parity and repo file import are left out", async () => {
    await due("setup-request-check");
    const seen: Array<Record<string, unknown>> = [];
    const worker = { sweepSetupRequestChecks: vi.fn(async (input: Record<string, unknown>) => (seen.push(input), { listed: 0, passed: 0, notYet: 0, skipped: 0, failed: 0, nextDueAt: null })) };
    const log = vi.fn();
    const twin = { compute: vi.fn(), ports: {} };
    const deps = { cronSecret: SECRET, getWorker: async () => worker, envSource: {}, planeParity: vi.fn(), repoFiles: { read: vi.fn(), liveSecrets: () => [] }, twin, log, now: () => clock.value };
    const res = await setupRequestCheckHandler(get("setup-request-check"), { ...deps, surfaceActive: off } as never);
    expect(res.status).toBe(200);
    expect(Object.keys(seen[0]!).sort()).toEqual(["deadlineAt", "envSource", "twin"]);
    expect(log).toHaveBeenCalledWith("cron.surface_skip setup-request-check (plane parity, repo files)");
    await due("setup-request-check");
    await setupRequestCheckHandler(get("setup-request-check"), { ...deps, surfaceActive: on } as never);
    expect(Object.keys(seen[1]!).sort()).toEqual(["deadlineAt", "envSource", "planeParity", "repoFiles", "twin"]);
  });
});

describe("a surface check that rejects is never read as on: no worker, sweep or schedule is touched", () => {
  const boom = async (): Promise<boolean> => { throw new Error("check failed"); };

  it("stage-resume-sweep, merge-queue-sweep, branch-cleanup, handoff-sweep, proposal-verify-sweep, setup-request-check and api-sweep (GET)", async () => {
    for (const name of ["stage-resume-sweep", "merge-queue-sweep", "branch-cleanup", "handoff-sweep", "proposal-verify-sweep", "setup-request-check", "api-sweep"] as const) await due(name);
    const getWorker = vi.fn(async () => null);
    const sweep = vi.fn(async () => null);
    const runSweepFn = vi.fn(async () => ({}) as never);
    const base = { cronSecret: SECRET, getWorker: getWorker as never, log: vi.fn(), now: () => clock.value, surfaceActive: boom };
    await expect(stageResumeSweepHandler(get("stage-resume-sweep"), base)).rejects.toThrow("check failed");
    await expect(mergeQueueSweepHandler(get("merge-queue-sweep"), { cronSecret: SECRET, sweep, recheckMs: 1, log: vi.fn(), now: () => clock.value, surfaceActive: boom })).rejects.toThrow("check failed");
    await expect(branchCleanupHandler(get("branch-cleanup"), { ...base, github: (() => undefined) as never })).rejects.toThrow("check failed");
    await expect(handoffSweepHandler(get("handoff-sweep"), { ...base, sleep: async () => undefined })).rejects.toThrow("check failed");
    await expect(proposalVerifySweepHandler(get("proposal-verify-sweep"), base)).rejects.toThrow("check failed");
    await expect(setupRequestCheckHandler(get("setup-request-check"), { ...base, envSource: {}, planeParity: vi.fn(), twin: { compute: vi.fn(), ports: {} } } as never)).rejects.toThrow("check failed");
    await expect(apiSweepHandler(get("api-sweep"), { cronSecret: SECRET, platformOpsPool: {} as Pool, sender: notYetImplementedSender, surfaceActive: boom }, runSweepFn, async () => null)).rejects.toThrow("check failed");
    expect(getWorker).not.toHaveBeenCalled();
    expect(sweep).not.toHaveBeenCalled();
    expect(runSweepFn).not.toHaveBeenCalled();
  });

  it("the signed kicks of proposal-verify-sweep and api-sweep", async () => {
    const nowSeconds = Math.floor(clock.value / 1000);
    const schedule = vi.fn();
    const getWorker = vi.fn(async () => null);
    const runSweepFn = vi.fn(async () => ({}) as never);
    const verifyKick = new Request("https://example.test/api/cron/proposal-verify-sweep", { method: "POST", body: VERIFY_SWEEP_KICK_BODY, headers: { [VERIFY_SWEEP_KICK_HEADER]: verifySweepKickHeader(verifySweepKickKey(SECRET), nowSeconds) } });
    await expect(proposalVerifySweepKickHandler(verifyKick, { cronSecret: SECRET, getWorker: getWorker as never, log: vi.fn(), surfaceActive: boom, schedule, nowSeconds: () => nowSeconds })).rejects.toThrow("check failed");
    const apiKick = new Request("https://example.test/api/cron/api-sweep", { method: "POST", body: API_SWEEP_KICK_BODY, headers: { [API_SWEEP_KICK_HEADER]: apiSweepKickHeader(apiSweepKickKey(SECRET), nowSeconds) } });
    await expect(apiSweepKickHandler(apiKick, { cronSecret: SECRET, schedule, sweepDeps: () => ({ cronSecret: SECRET, platformOpsPool: {} as Pool, sender: notYetImplementedSender, surfaceActive: boom }), nowSeconds: () => nowSeconds }, runSweepFn, async () => null)).rejects.toThrow("check failed");
    expect(schedule).not.toHaveBeenCalled();
    expect(getWorker).not.toHaveBeenCalled();
    expect(runSweepFn).not.toHaveBeenCalled();
  });
});

describe("an idle tick asks the database nothing, and waiting work is picked up as before", () => {
  const idle = (name: Parameters<typeof markWorkPending>[0]): void => void region.entries.set(`lastrun:${name}`, { json: JSON.stringify(clock.value), expiresAt: clock.value + 3_600_000 });
  /** The real surface check over a pool that records every statement: production, the surface off unless `on`, no account override. */
  const counting = (stored: boolean) => {
    const statements: string[] = [];
    const pool = { query: async (sql: string) => (statements.push(sql), { rows: stored ? [{}] : [] }) } as unknown as Pool;
    const check = createCronSurfaceCheck({ pool: () => pool, deployEnv: () => "production", now: () => clock.value, read: async (p) => (await (p as Pool).query("surface_states"), snapshot("production")) });
    return { statements, active: () => check("pipeline") };
  };
  const tickOf = (name: "handoff-sweep" | "merge-queue-sweep" | "setup-request-check", surfaceActive: () => Promise<boolean>, worked: () => void) => {
    const getWorker = async () => (worked(), null);
    const common = { cronSecret: SECRET, log: vi.fn(), now: () => clock.value, surfaceActive };
    return name === "handoff-sweep"
      ? handoffSweepHandler(get(name), { ...common, getWorker: getWorker as never, sleep: async () => undefined })
      : name === "merge-queue-sweep"
        ? mergeQueueSweepHandler(get(name), { ...common, recheckMs: 1, sweep: async () => (worked(), null) })
        : setupRequestCheckHandler(get(name), { ...common, getWorker: getWorker as never, envSource: {} } as never);
  };

  it.each(["handoff-sweep", "merge-queue-sweep", "setup-request-check"] as const)("%s", async (name) => {
    const c = counting(true);
    const worked = vi.fn();
    idle(name);
    await tickOf(name, c.active, worked);
    expect(c.statements).toEqual([]);
    expect(worked).not.toHaveBeenCalled();
    // Work marked due: this very tick connects, asks about the surface and, the surface being on for an account, runs.
    await due(name);
    await tickOf(name, c.active, worked);
    expect(c.statements.length).toBeGreaterThan(0);
    expect(worked).toHaveBeenCalledTimes(1);
  });

  const MINUTE = 60_000;
  const GATED = ["stage-resume-sweep", "merge-queue-sweep", "branch-cleanup", "handoff-sweep", "proposal-verify-sweep", "api-sweep"] as const;
  /** One cron call of a sweep the surface switches off whole; `worked` is called when its work is reached. */
  const gatedCall = (name: (typeof GATED)[number], surfaceActive: () => Promise<boolean>, worked: () => void) => {
    const getWorker = (async () => (worked(), null)) as never;
    const common = { cronSecret: SECRET, getWorker, log: vi.fn(), now: () => clock.value, surfaceActive };
    if (name === "stage-resume-sweep") return stageResumeSweepHandler(get(name), common);
    if (name === "merge-queue-sweep") return mergeQueueSweepHandler(get(name), { ...common, recheckMs: 1, sweep: async () => (worked(), null) });
    if (name === "branch-cleanup") return branchCleanupHandler(get(name), { ...common, github: (() => undefined) as never });
    if (name === "handoff-sweep") return handoffSweepHandler(get(name), { ...common, sleep: async () => undefined });
    if (name === "proposal-verify-sweep") return proposalVerifySweepHandler(get(name), common);
    const run = async () => (worked(), { fanOut: { eventsProcessed: 0 }, sent: { claimed: 0 }, disabledEndpoints: [], purged: {} }) as never;
    return apiSweepHandler(get(name), { cronSecret: SECRET, platformOpsPool: {} as Pool, sender: notYetImplementedSender, surfaceActive }, run, async () => null);
  };

  const asks = (c: ReturnType<typeof counting>): number => c.statements.filter((sql) => sql === "surface_states").length;

  it.each(GATED)("%s: off, one mark and a day of calls connect at the backstop slots only; switched on, the next slot does the work", async (name) => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const c = counting(false);
    const worked = vi.fn();
    clock.value += 7 * MINUTE;
    await due(name);
    for (let i = 0; i < 24 * 60; i++) {
      await gatedCall(name, c.active, worked);
      clock.value += MINUTE;
      // Moved, never dropped.
      expect(marker(name)).not.toBeNull();
    }
    expect(worked).not.toHaveBeenCalled();
    // One for the mark, then one for each half-hour slot of the day.
    expect(asks(c)).toBeLessThanOrEqual(1 + 48);
    let waited = 0;
    while (worked.mock.calls.length === 0 && waited <= 31) {
      await gatedCall(name, async () => true, worked);
      clock.value += MINUTE;
      waited++;
    }
    expect(worked).toHaveBeenCalled();
    expect(waited).toBeLessThanOrEqual(30);
  });

  it.each(GATED)("%s: on a paused staging a waiting mark is put off 12 hours, and new marks do not push the backstop out", async (name) => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.stubEnv("FX_STAGING_PAUSED", "1");
    try {
      const c = counting(false);
      const worked = vi.fn();
      const HOUR = 60 * MINUTE;
      const start = clock.value;
      await gatedCall(name, c.active, worked);
      // A new mark 5 hours on opens a tick, which moves the marker and leaves "last connected" where the backstop left it.
      clock.value = start + 5 * HOUR;
      await markWorkPending(name, { since: clock.value });
      await gatedCall(name, c.active, worked);
      expect(marker(name)).toBe(clock.value + 12 * HOUR);
      expect(JSON.parse(region.entries.get(`lastrun:${name}`)!.json)).toBe(start);
      clock.value = start + 12 * HOUR;
      await gatedCall(name, async () => true, worked);
      expect(worked).toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(GATED)("%s: with nothing waiting, an off tick leaves no marker behind and the ticks after it ask the database nothing", async (name) => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const c = counting(false);
    const worked = vi.fn();
    // A backstop tick (no "last connected" time yet) connects, finds the surface off and marks nothing.
    await gatedCall(name, c.active, worked);
    expect(marker(name)).toBeNull();
    const asked = c.statements.length;
    for (let i = 0; i < 5; i++) {
      clock.value += MINUTE;
      await gatedCall(name, c.active, worked);
    }
    expect(c.statements.length).toBe(asked);
    expect(worked).not.toHaveBeenCalled();
  });

  it("the surface-off line is written when the state changes, not on every tick", async () => {
    const log = vi.fn();
    const deps = { cronSecret: SECRET, sweep: async () => null, recheckMs: 1, log, now: () => clock.value };
    const tick = async (surfaceActive: () => Promise<boolean>) => {
      await due("merge-queue-sweep");
      await mergeQueueSweepHandler(get("merge-queue-sweep"), { ...deps, surfaceActive });
    };
    const said = () => log.mock.calls.filter((c) => c[0] === "cron.surface_skip merge-queue-sweep").length;
    await tick(off);
    await tick(off);
    expect(said()).toBe(1);
    await tick(on);
    await tick(off);
    expect(said()).toBe(2);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
const snapshot = (deployEnv: string, onKeys: SurfaceKey[] = []): SurfaceSnapshot => ({ surfaces: resolveSurfaces({ deployEnv, environmentRows: onKeys.map((surfaceKey) => ({ surfaceKey, state: "on" })) }), fallback: false });

describe("createCronSurfaceCheck", () => {
  const pool = {} as Pool;
  const make = (over: Parameters<typeof createCronSurfaceCheck>[0] = {}) => {
    const t = { value: 1_000_000 };
    const anyOverrideOn = vi.fn(over.anyOverrideOn ?? (async () => false));
    const check = createCronSurfaceCheck({ pool: () => pool, read: async () => snapshot("production"), deployEnv: () => "production", now: () => t.value, ...over, anyOverrideOn });
    return { check, anyOverrideOn, t };
  };

  it("is on for engine without a read, off for an unknown key and a prototype key, and off in production for a cloud surface with no override", async () => {
    const m = make({ read: async () => { throw new Error("must not be read"); } });
    expect(await m.check("engine")).toBe(true);
    expect(await m.check("nonsense")).toBe(false);
    expect(await m.check("constructor")).toBe(false);
    expect(m.anyOverrideOn).not.toHaveBeenCalled();
    expect(await make().check("pipeline")).toBe(false);
  });

  it("is on when the environment has the surface on, without asking for overrides", async () => {
    const m = make({ read: async () => snapshot("production", ["pipeline"]) });
    expect(await m.check("pipeline")).toBe(true);
    expect(m.anyOverrideOn).not.toHaveBeenCalled();
  });

  it("is on in staging, where every surface is on by default", async () => {
    expect(await make({ read: async () => snapshot("staging"), deployEnv: () => "staging" }).check("developer_api")).toBe(true);
  });

  it("is on when one account holds an on override although the environment is off, and the answer is memoised for 30 s", async () => {
    const m = make({ anyOverrideOn: vi.fn(async () => true) });
    expect(await m.check("pipeline")).toBe(true);
    expect(await m.check("pipeline")).toBe(true);
    expect(m.anyOverrideOn).toHaveBeenCalledTimes(1);
    m.t.value += CRON_SURFACE_TTL_MS;
    expect(await m.check("pipeline")).toBe(true);
    expect(m.anyOverrideOn).toHaveBeenCalledTimes(2);
  });

  it("fails closed: a failed environment read answers the production defaults, a failed override read is no override, and no login is the defaults", async () => {
    expect(await make({ read: async () => { throw new Error("db down"); } }).check("pipeline")).toBe(false);
    expect(await make({ anyOverrideOn: async () => { throw new Error("db down"); } }).check("pipeline")).toBe(false);
    expect(await make({ pool: () => null }).check("pipeline")).toBe(false);
    expect(await make({ pool: () => null, deployEnv: () => undefined }).check("engine")).toBe(true);
  });

  it("treats an unset FX_DEPLOY_ENV as production", async () => {
    expect(await make({ deployEnv: () => undefined }).check("memory")).toBe(false);
  });
});
