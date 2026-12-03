import { existsSync, lstatSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LOCK_STALE_MS } from "../../src/update/updater.js";
import { linkedVersion } from "../../src/update/versions.js";
import { listKept, program, updateWorld } from "../helpers/updateWorld.js";

const T = (v: string): string => `v${v}/fx-runner-linux-x64`;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const MIN = 60_000;

describe("the update lock survives a long download (PH-4.1b F5)", () => {
  it("a holder that keeps beating is never taken over, however long its download runs; a second updater stays out and touches nothing", async () => {
    const w = updateWorld();
    w.tuf.add(T("1.1.0"), program("1.1.0"));
    let release: () => void = () => undefined;
    w.tuf.fetchGate = new Promise<void>((resolve) => (release = resolve));
    const holder = w.updaterWith({}, { lockHeartbeatMs: 5 });
    const running = holder.applyLatest();
    for (let i = 0; i < 400 && w.tuf.fetchCalls.length === 0; i++) await sleep(5);
    expect(w.tuf.fetchCalls).toEqual([T("1.1.0")]);
    const lock = path.join(w.stateDir, "update.lock");
    // The fake clock is not the file system's clock: stamp the lock as taken "now" on the fake one.
    utimesSync(lock, w.clock.now, w.clock.now);

    // The download takes far longer than the old 15-minute limit; the clock moves on and the holder keeps touching the lock.
    w.clock.now = new Date(w.clock.now.getTime() + 10 * MIN);
    await sleep(80);
    w.clock.now = new Date(w.clock.now.getTime() + 20 * MIN);
    await sleep(80);
    expect(w.clock.now.getTime() - lstatSync(lock).mtimeMs).toBeLessThan(MIN);

    const second = w.updaterWith({}, { lockHeartbeatMs: 5 });
    expect(await second.applyLatest()).toMatchObject({ ok: false, code: "busy" });
    expect(await second.install("1.1.0", true)).toMatchObject({ ok: false, code: "busy" });
    await second.cleanup();
    expect(existsSync(lock)).toBe(true);

    release();
    expect(await running).toMatchObject({ ok: true, version: "1.1.0" });
    expect(existsSync(lock)).toBe(false);
  });

  it("the stale limit is longer than the slowest single fetch; a lock with no beat inside it still holds, and one past it is taken over", async () => {
    expect(LOCK_STALE_MS).toBeGreaterThan(20 * MIN);
    const w = updateWorld();
    w.tuf.add(T("1.1.0"), program("1.1.0"));
    const lock = path.join(w.stateDir, "update.lock");
    writeFileSync(lock, "");
    const at = (ageMs: number): Date => new Date(w.clock.now.getTime() - ageMs);
    utimesSync(lock, at(20 * MIN), at(20 * MIN));
    expect(await w.updater.applyLatest()).toMatchObject({ ok: false, code: "busy" });
    expect(w.tuf.fetchCalls).toEqual([]);
    utimesSync(lock, at(LOCK_STALE_MS + MIN), at(LOCK_STALE_MS + MIN));
    expect(await w.updater.applyLatest()).toMatchObject({ ok: true, version: "1.1.0" });
    expect(existsSync(lock)).toBe(false);
  });
});

describe("rollback and pin re-check the signed list (PH-4.1b F9)", () => {
  async function updated(): Promise<ReturnType<typeof updateWorld>> {
    const w = updateWorld();
    listKept(w, "1.0.0");
    w.tuf.add(T("1.1.0"), program("1.1.0"));
    expect(await w.updater.applyLatest()).toMatchObject({ ok: true });
    return w;
  }

  it("a kept version the list still names with the same bytes may be returned to", async () => {
    const w = await updated();
    expect(await w.updater.rollback()).toMatchObject({ ok: true, version: "1.0.0" });
    expect(w.tuf.infoCalls).toEqual([T("1.0.0")]);
  });

  it("a withdrawn target is refused by rollback and by pin, and nothing changes", async () => {
    const w = await updated();
    w.tuf.files.delete(T("1.0.0"));
    expect(await w.updater.rollback()).toMatchObject({ ok: false, code: "withdrawn" });
    expect(await w.updater.pin("1.0.0")).toMatchObject({ ok: false, code: "withdrawn" });
    expect(linkedVersion(w.stateDir)).toBe("1.1.0");
  });

  it("a kept copy whose bytes differ from the listed hash is refused", async () => {
    const w = await updated();
    w.tuf.lies.set(T("1.0.0"), "0".repeat(64));
    expect(await w.updater.rollback()).toMatchObject({ ok: false, code: "kept_version_mismatch" });
    expect(linkedVersion(w.stateDir)).toBe("1.1.0");
  });

  it("when the list cannot be fetched it refuses and names the flag; --offline-rollback allows it", async () => {
    const w = await updated();
    w.tuf.infoOutcome = { ok: false, state: "refused", code: "download_failed", message: "could not reach the release server" };
    const refused = await w.updater.rollback();
    expect(refused).toMatchObject({ ok: false, code: "cannot_verify" });
    expect(refused.message).toContain("--offline-rollback");
    expect(await w.updater.pin("1.0.0")).toMatchObject({ ok: false, code: "cannot_verify" });
    expect(linkedVersion(w.stateDir)).toBe("1.1.0");
    expect(await w.updater.rollback(true)).toMatchObject({ ok: true, version: "1.0.0" });
    expect(readFileSync(path.join(w.stateDir, "bin", "fx-runner"), "utf8")).toContain("1.0.0");
  });

  it("an expired (paused) list also needs the flag, and the flag never overrides a list that does say 'withdrawn'", async () => {
    const w = await updated();
    w.tuf.infoOutcome = { ok: false, state: "paused", code: "metadata_expired", expiredOn: "2026-10-01", message: "updates paused: release metadata expired on 2026-10-01" };
    expect(await w.updater.rollback()).toMatchObject({ ok: false, code: "cannot_verify" });
    w.tuf.infoOutcome = undefined;
    w.tuf.files.delete(T("1.0.0"));
    expect(await w.updater.rollback(true)).toMatchObject({ ok: false, code: "withdrawn" });
    expect(await w.updater.pin("1.0.0", true)).toMatchObject({ ok: false, code: "withdrawn" });
  });

  it("a build without a release client cannot check, so it needs the flag too", async () => {
    const w = await updated();
    w.tuf.configured = false;
    expect(await w.updater.rollback()).toMatchObject({ ok: false, code: "cannot_verify" });
    expect(w.tuf.infoCalls).toEqual([]);
    expect(await w.updater.rollback(true)).toMatchObject({ ok: true });
  });
});
