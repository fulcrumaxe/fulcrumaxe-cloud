// apps/workspace/test/runners-boot.test.mjs
//
// FU-471 (D#587): what a rented server's card says about its setup step. The cloud sends `boot` (the closed stage name, `started` or `failed`, and `stalled`, derived there on each read);
// every sentence here is chosen from closed tables and nothing the server wrote is shown. The DOM is in e2e/runners.spec.ts.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BOOT_STALLED_WORDS, BOOT_STEP_WORDS, STUCK_MINS, SLOW_WORDS, bootFailed, bootFailedLine, bootLine, readBoot, readServers, serverActions, serverLines } from "../apps/runners/runners-fleet.js";

const fixture = (op, name) => JSON.parse(readFileSync(new URL(`../../../packages/api/fixtures/v1/${op}/${name}`, import.meta.url), "utf8"));
const LIST = fixture("listHetznerServers", "200-list.json");
const NOW = Date.parse("2026-11-24T10:00:00.000Z");
const minsAgo = (n) => new Date(NOW - n * 60000).toISOString();
const boot = (stage, status = "started", extra = {}) => ({ stage, status, error_class: status === "failed" ? "stage_failed" : null, at: minsAgo(1), stalled: false, ...extra });
const one = (patch) => readServers({ servers: [{ ...LIST.servers[0], status: "registering", status_at: minsAgo(1), ...patch }] })[0];
const STAGES = ["01-metadata-drop", "02-user", "03-upgrades", "04-packages", "05-claude", "06-runner", "07-register", "08-service", "09-ssh", "10-verify"];
const WORDS = { "01-metadata-drop": "Preparing the server", "02-user": "Preparing the server", "03-upgrades": "Preparing the server", "04-packages": "Preparing the server", "05-claude": "Installing Claude", "06-runner": "Installing the runner", "07-register": "Registering", "08-service": "Finishing setup", "09-ssh": "Finishing setup", "10-verify": "Finishing setup" };
const FAILED = { "01-metadata-drop": "preparing the server", "02-user": "preparing the server", "03-upgrades": "preparing the server", "04-packages": "preparing the server", "05-claude": "installing Claude", "06-runner": "installing the runner", "07-register": "registering", "08-service": "finishing setup", "09-ssh": "finishing setup", "10-verify": "finishing setup" };
const clean = (v) => expect(JSON.stringify(v)).not.toMatch(/undefined|NaN/);

describe("the setup step a server being set up says", () => {
  it("puts each of the ten stages in plain words: 01 to 04 preparing, 05 Claude, 06 the runner, 07 registering, 08 to 10 finishing", () => {
    expect(STAGES).toHaveLength(10);
    for (const stage of STAGES) {
      const s = one({ boot: boot(stage) });
      expect(bootLine(s), stage).toBe(WORDS[stage]);
      expect(serverLines(s, false, NOW)[0], stage).toBe(WORDS[stage]);
      expect(Object.values(BOOT_STEP_WORDS)).toContain(WORDS[stage]);
    }
  });

  it("says 'Setup failed while <step>' for a failed step, and offers Cancel and delete, in every state where a server is being set up", () => {
    for (const state of Object.keys(STUCK_MINS)) {
      for (const stage of STAGES) {
        const s = one({ status: state, boot: boot(stage, "failed") });
        expect(bootLine(s), state + stage).toBe("Setup failed while " + FAILED[stage]);
        expect(bootFailedLine(bootLine(s))).toBe(true);
        expect(bootFailed(s)).toBe(true);
        expect(serverActions(s, { stuck: false, isAdmin: true }).map((a) => a.id)).toEqual(["cancel"]);
        expect(serverActions(s, { stuck: false, isAdmin: true })[0].label).toBe("Cancel and delete");
        // Even a server that is also past its slow limit offers Cancel and delete, not a retry loop.
        expect(serverActions(s, { stuck: true, isAdmin: true }).map((a) => a.id)).toEqual(["cancel"]);
      }
    }
    // A member sees the button off, with the reason.
    expect(serverActions(one({ boot: boot("06-runner", "failed") }), { stuck: false, isAdmin: false })).toEqual([{ id: "cancel", label: "Cancel and delete", why: "Only owners and admins can do this." }]);
  });

  it("says 'Setup stalled' when the cloud derived a stall, and a failure outranks it", () => {
    const stalled = one({ boot: boot("07-register", "started", { stalled: true, at: minsAgo(25) }) });
    expect(bootLine(stalled)).toBe(BOOT_STALLED_WORDS);
    expect(BOOT_STALLED_WORDS).toBe("Setup stalled");
    expect(serverLines(stalled, false, NOW)[0]).toBe("Setup stalled");
    // The button stays the ordinary one for a server being set up; only a failure switches it.
    expect(serverActions(stalled, { stuck: false, isAdmin: true }).map((a) => a.id)).toEqual(["cancel"]);
    const both = one({ boot: boot("07-register", "failed", { stalled: true }) });
    expect(bootLine(both)).toBe("Setup failed while registering");
  });

  it("shows nothing about a step for a server that has not reported, one that is ready, signed in, stopped or failed, or one past setup", () => {
    expect(bootLine(one({ boot: null }))).toBe("");
    expect(serverLines(one({ status: "registering", status_at: minsAgo(36), boot: null }), false, NOW)).toEqual(["This step started 36 min ago", SLOW_WORDS]);
    for (const status of ["ready", "needs_claude_login", "failed", "deleting", "orphaned", "parked", "parking", "starting", "park_failed"]) {
      const s = one({ status, boot: boot("10-verify", "failed") });
      expect(bootLine(s), status).toBe("");
      expect(bootFailed(s), status).toBe(false);
      expect(serverLines(s, false, NOW).filter(bootFailedLine), status).toEqual([]);
    }
  });

  it("keeps the elapsed-time lines after the step line, and the slow words when a step is slow", () => {
    const s = one({ status: "installing", status_at: minsAgo(30), boot: boot("05-claude") });
    expect(serverLines(s, false, NOW)).toEqual(["Installing Claude", "This step started 30 min ago", SLOW_WORDS]);
  });

  it("reads only the closed shape: an unknown stage, status or type is no step at all, and nothing the server wrote reaches a sentence", () => {
    const hostile = "<img src=x onerror=alert(1)>";
    for (const b of [null, undefined, 5, "05-claude", [], {}, { stage: hostile, status: "started" }, { stage: "05-claude", status: hostile }, { stage: "99-nope", status: "started" }, { stage: "05-claude" }, { stage: "constructor", status: "failed" }, { stage: "__proto__", status: "started" }, { stage: 5, status: "started" }]) {
      expect(readBoot(b), JSON.stringify(b)).toBeNull();
      const s = one({ boot: b });
      expect(s.boot).toBeUndefined();
      expect(bootLine(s)).toBe("");
    }
    const odd = one({ boot: { stage: "05-claude", status: "started", error_class: hostile, at: hostile, stalled: "yes", extra: hostile } });
    expect(odd.boot).toEqual({ group: "claude", failed: false, stalled: false });
    expect(JSON.stringify([odd, serverLines(odd, false, NOW)])).not.toContain(hostile);
    const failed = one({ boot: { stage: "06-runner", status: "failed", error_class: hostile } });
    expect(JSON.stringify([failed, serverLines(failed, false, NOW), serverActions(failed, { stuck: false, isAdmin: true })])).not.toContain(hostile);
    expect(bootLine(failed)).toBe("Setup failed while installing the runner");
  });

  it("puts no null, undefined or NaN on a row, with or without a step", () => {
    clean(readServers(LIST));
    clean(one({ boot: boot("05-claude") }));
    clean(one({ boot: boot("05-claude", "failed") }));
    expect(JSON.stringify(readServers(LIST))).not.toMatch(/null/);
    const [first, second] = readServers(LIST);
    expect(first.boot).toEqual({ group: "claude", failed: false, stalled: false });
    expect(Object.hasOwn(second, "boot")).toBe(false);
  });
});
