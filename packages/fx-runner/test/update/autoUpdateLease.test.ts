import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createAutoUpdate } from "../../src/update/updater.js";
import { UPDATE_STATE_FILE, linkedVersion } from "../../src/update/versions.js";
import { program, updateWorld } from "../helpers/updateWorld.js";

const T = (v: string): string => `v${v}/fx-runner-linux-x64`;
const SEVEN_HOURS = 7 * 3_600_000;

// The auto-updater swaps the stable link to a new version. That must never happen while a job is in hand, so the
// updater's own tick refuses on the lease before it reads state, checks the schedule or touches the network. These
// tests drive createAutoUpdate alone (no run loop), so the loop's own guard cannot be what keeps them green.
describe("auto-update: a job in hand blocks the tick by itself", () => {
  it("with the lease held, a due check with a newer version on offer changes nothing, however long it is held", async () => {
    const w = updateWorld();
    w.tuf.add(T("1.1.0"), program("1.1.0"));
    const auto = createAutoUpdate({ updater: w.updater, hasLease: () => true, now: () => w.clock.now });
    for (let i = 0; i < 3; i += 1) {
      expect(await auto.tick()).toEqual({ kind: "none" });
      w.clock.now = new Date(w.clock.now.getTime() + SEVEN_HOURS);
    }
    expect(w.tuf.listCalls).toBe(0);
    expect(w.tuf.fetchCalls).toEqual([]);
    expect(linkedVersion(w.stateDir)).toBe("1.0.0");
    expect(existsSync(path.join(w.stateDir, UPDATE_STATE_FILE))).toBe(false);
  });

  it("the lease is asked on every tick: a job that starts after an update blocks the next due one, and the update lands once it ends", async () => {
    const w = updateWorld();
    w.tuf.add(T("1.1.0"), program("1.1.0"));
    let lease = false;
    let asked = 0;
    const auto = createAutoUpdate({
      updater: w.updater,
      hasLease: () => {
        asked += 1;
        return lease;
      },
      now: () => w.clock.now,
    });
    expect(await auto.tick()).toEqual({ kind: "applied", version: "1.1.0" });
    expect(linkedVersion(w.stateDir)).toBe("1.1.0");

    w.tuf.add(T("1.2.0"), program("1.2.0"));
    w.clock.now = new Date(w.clock.now.getTime() + SEVEN_HOURS);
    lease = true;
    expect(await auto.tick()).toEqual({ kind: "none" });
    expect(linkedVersion(w.stateDir)).toBe("1.1.0");
    expect(w.tuf.listCalls).toBe(1);

    lease = false;
    expect(await auto.tick()).toEqual({ kind: "applied", version: "1.2.0" });
    expect(linkedVersion(w.stateDir)).toBe("1.2.0");
    expect(asked).toBe(3);
  });
});
