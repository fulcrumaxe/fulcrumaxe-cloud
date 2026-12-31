import { describe, expect, it } from "vitest";
import { createSurfaceReader, mapSurfaceStates, surfaceFlags, SURFACE_MEMO_TTL_MS, type SurfaceStateRow } from "../src/surfaceRead.js";
import { SURFACE_KEYS } from "../src/surfaces.js";

/** D#893 PR-3: the mapping, the 30 s memo, the fallback and `engine` always on, with a fake clock and a fake read (the pg file covers the real function). */

const POOL = {} as never;
const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const row = (surface_key: string, env_state: string | null, account_state: string | null): SurfaceStateRow => ({ surface_key, env_state, account_state });

/** `...env` keeps a real `undefined` (an unset FX_DEPLOY_ENV): with no third argument the env is "production". */
function rig(rows: Record<string, SurfaceStateRow[]> = {}, ...env: [string | undefined] | []) {
  const deployEnv = env.length === 0 ? "production" : env[0];
  let t = 1_000_000;
  const calls: (string | null)[] = [];
  const logs: { deployEnv: string; errorName: string }[] = [];
  let failing = false;
  const reader = createSurfaceReader({
    now: () => t,
    deployEnv: () => deployEnv,
    onFallback: (info) => logs.push(info),
    readRows: async (_pool, accountId) => {
      calls.push(accountId);
      if (failing) throw new Error("connection refused");
      return rows[accountId ?? "env"] ?? [];
    },
  });
  return { reader, calls, logs, advance: (ms: number) => (t += ms), fail: (v: boolean) => (failing = v), rows };
}

const on = async (r: ReturnType<typeof rig>, key: string, account?: string): Promise<boolean> => surfaceFlags(await r.reader.get(POOL, account))[key as (typeof SURFACE_KEYS)[number]];
const onKeys = (flags: Record<string, boolean>): string[] => Object.entries(flags).filter(([, v]) => v).map(([k]) => k);

describe("mapSurfaceStates: surface_states() rows into the resolver's rows", () => {
  it("puts each non-null state at its own level and drops the nulls", () => {
    const m = mapSurfaceStates([row("pipeline", "on", null), row("memory", null, "off"), row("sitekit", "off", "on")]);
    expect(m.environmentRows).toEqual([{ surfaceKey: "pipeline", state: "on" }, { surfaceKey: "sitekit", state: "off" }]);
    expect(m.accountRows).toEqual([{ surfaceKey: "memory", state: "off" }, { surfaceKey: "sitekit", state: "on" }]);
  });
  it("maps no rows to no rows", () => {
    expect(mapSurfaceStates([])).toEqual({ environmentRows: [], accountRows: [] });
  });
});

describe("precedence through the reader", () => {
  it("with no rows, production is engine and apps and staging is everything", async () => {
    expect(onKeys(surfaceFlags(await rig().reader.get(POOL)))).toEqual(["engine", "apps", "machines"]);
    const staging = rig({}, "staging");
    expect(Object.values(surfaceFlags(await staging.reader.get(POOL))).every(Boolean)).toBe(true);
  });
  it("a truly unset deploy env reads as production: engine and apps with no rows, for the environment and for an account", async () => {
    const r = rig({}, undefined);
    expect(onKeys(surfaceFlags(await r.reader.get(POOL)))).toEqual(["engine", "apps", "machines"]);
    expect(onKeys(surfaceFlags(await r.reader.get(POOL, ACCOUNT)))).toEqual(["engine", "apps", "machines"]);
  });
  it("an environment row beats the default", async () => {
    const r = rig({ env: [row("pipeline", "on", null)] });
    expect(await on(r, "pipeline")).toBe(true);
    expect(await on(r, "memory")).toBe(false);
  });
  it("an account override beats the environment row, in both directions", async () => {
    const r = rig({ [ACCOUNT]: [row("pipeline", "on", "off"), row("memory", "off", "on")] });
    expect(await on(r, "pipeline", ACCOUNT)).toBe(false);
    expect(await on(r, "memory", ACCOUNT)).toBe(true);
  });
  it("an unrecognised stored state is ignored and falls to the default", async () => {
    const r = rig({ env: [row("pipeline", "maybe", null)] });
    expect(await on(r, "pipeline")).toBe(false);
  });
  it("engine is on even when a stored row says off", async () => {
    const r = rig({ env: [row("engine", "off", null)], [ACCOUNT]: [row("engine", "off", "off")] });
    expect(await on(r, "engine")).toBe(true);
    expect(await on(r, "engine", ACCOUNT)).toBe(true);
    const snap = await r.reader.get(POOL, ACCOUNT);
    expect(snap.surfaces.find((s) => s.key === "engine")?.source).toBe("always_on");
  });
});

describe("the 30 s memo", () => {
  it("serves the second read from memory and re-reads once the window has passed", async () => {
    const r = rig({ env: [row("pipeline", "on", null)] });
    await r.reader.get(POOL);
    await r.reader.get(POOL);
    expect(r.calls).toEqual([null]);
    r.advance(SURFACE_MEMO_TTL_MS - 1);
    await r.reader.get(POOL);
    expect(r.calls).toHaveLength(1);
    r.advance(1);
    await r.reader.get(POOL);
    expect(r.calls).toHaveLength(2);
  });
  it("a change reaches the reader after the window, not before", async () => {
    const r = rig({ env: [row("pipeline", "off", null)] });
    expect(await on(r, "pipeline")).toBe(false);
    r.rows.env = [row("pipeline", "on", null)];
    r.advance(SURFACE_MEMO_TTL_MS - 1);
    expect(await on(r, "pipeline")).toBe(false);
    r.advance(1);
    expect(await on(r, "pipeline")).toBe(true);
  });
  it("keys account entries by account id and keeps the environment entry apart", async () => {
    const r = rig({ [ACCOUNT]: [row("memory", null, "on")], [OTHER]: [] });
    expect(await on(r, "memory", ACCOUNT)).toBe(true);
    expect(await on(r, "memory", OTHER)).toBe(false);
    expect(await on(r, "memory")).toBe(false);
    expect(await on(r, "memory", ACCOUNT)).toBe(true);
    expect(r.calls).toEqual([ACCOUNT, OTHER, null]);
  });
  it("caps the account entries: the oldest is dropped and re-read", async () => {
    const calls: (string | null)[] = [];
    const reader = createSurfaceReader({ now: () => 0, maxAccounts: 2, onFallback: () => undefined,readRows: async (_p, a) => (calls.push(a), []) });
    await reader.get(POOL, "a");
    await reader.get(POOL, "b");
    await reader.get(POOL, "c");
    await reader.get(POOL, "b");
    await reader.get(POOL, "c");
    expect(calls).toEqual(["a", "b", "c"]);
    await reader.get(POOL, "a");
    expect(calls).toEqual(["a", "b", "c", "a"]);
  });
});

describe("fallback when the database cannot be read", () => {
  it("answers the catalogue defaults for the deploy env, flags it and logs it", async () => {
    const r = rig({ env: [row("pipeline", "on", null)] });
    r.fail(true);
    const snap = await r.reader.get(POOL);
    expect(snap.fallback).toBe(true);
    expect(onKeys(surfaceFlags(snap))).toEqual(["engine", "apps", "machines"]);
    expect(r.logs).toHaveLength(1);
    expect(r.logs[0]).toEqual({ deployEnv: "production", errorName: "Error" });
  });
  it("is the staging default (everything on) in staging, never more than the catalogue says", async () => {
    const r = rig({}, "staging");
    r.fail(true);
    expect(Object.values(surfaceFlags(await r.reader.get(POOL))).every(Boolean)).toBe(true);
  });
  it("an unset or misspelled deploy env falls back to production, engine and apps", async () => {
    for (const env of [undefined, "prod", "STAGINGG"]) {
      const r = rig({}, env);
      r.fail(true);
      expect(onKeys(surfaceFlags(await r.reader.get(POOL)))).toEqual(["engine", "apps", "machines"]);
    }
  });
  it("a truly unset deploy env falls back to engine and apps, and the fallback reports the production stage", async () => {
    const r = rig({ env: [row("pipeline", "on", null)] }, undefined);
    r.fail(true);
    const snap = await r.reader.get(POOL);
    expect(snap.fallback).toBe(true);
    expect(onKeys(surfaceFlags(snap))).toEqual(["engine", "apps", "machines"]);
    expect(r.logs[0]).toEqual({ deployEnv: "production", errorName: "Error" });
  });
  it("does not memoise the fallback: the first read after recovery sees the stored rows", async () => {
    const r = rig({ env: [row("pipeline", "on", null)] });
    r.fail(true);
    expect(await on(r, "pipeline")).toBe(false);
    r.fail(false);
    expect(await on(r, "pipeline")).toBe(true);
  });
  it("a failure after a good read does not erase it before the window ends: the memo still answers", async () => {
    const r = rig({ env: [row("pipeline", "on", null)] });
    expect(await on(r, "pipeline")).toBe(true);
    r.fail(true);
    r.advance(10);
    expect(await on(r, "pipeline")).toBe(true);
    expect(r.logs).toHaveLength(0);
  });
});

describe("surfaceFlags", () => {
  it("has exactly one boolean per catalogue key", async () => {
    const flags = surfaceFlags(await rig().reader.get(POOL));
    expect(Object.keys(flags)).toEqual([...SURFACE_KEYS]);
  });
});
