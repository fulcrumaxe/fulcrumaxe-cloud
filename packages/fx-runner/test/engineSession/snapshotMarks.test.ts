import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { fakeChannel } from "../helpers/fakeChannel.js";
import type { StateCarryClient } from "../../src/engineSession/carryClient.js";
import { NAME, compactSession, del, sessionJob, sessionRig, start, stop, type Rig } from "./sessionRig.js";

/**
 * FU-421 S3: a RAM snapshot taken before the engine-session guests dropped their sudo can hold a root process an earlier session left, and the drop at the next start does not remove it. A resume is allowed only for a disk a
 * stamped start made; anything else is refused in one fixed line, discarded, and the session starts fresh. The guest's `sudo` is the rig's own stand-in: nothing here runs it on this machine.
 */
const TOKEN = `fake-synthetic-${"t".repeat(24)}`;
const MARKS_DIR = "engine-session";
const MARKS_FILE = "sudo-drop-marks.json";
const REFUSED = "snapshot_predates_sudo_drop";

function wired(): Rig {
  const r = sessionRig();
  r.token = TOKEN;
  r.channel = fakeChannel((header) => {
    r.log.push(`channel ${String(header["op"])}`);
    return header["op"] === "stop" ? { ok: true, survivors: 0, token_wiped: true, pid: 2_000_000_000 } : { ok: true };
  });
  return r;
}
const resumed = (r: Rig): boolean => r.log.includes(`resume ${NAME}`);

describe("a snapshot from before the sudo drop is never resumed", () => {
  it("a disk a stamped start made is resumed: the same disk, no create, no seed, no refusal line", async () => {
    const r = wired();
    await r.run(start(r.repo.commit, false));
    expect(r.sudoMarks.has(NAME)).toBe(true);
    await r.run(stop());
    r.log.length = 0;
    r.reports.length = 0;
    await r.run(start(r.repo.commit, true));
    expect(compactSession(r.reports).at(-1)).toBe("done:ok@resumed");
    expect(resumed(r)).toBe(true);
    expect(r.log.some((l) => l.startsWith("create ") || l.startsWith("repos.open") || l === `delete ${NAME}`)).toBe(false);
    expect(r.lines.some((l) => l.includes(REFUSED))).toBe(false);
  });

  it("an unstamped disk is refused in one fixed line, discarded, and the session starts fresh: a new VM, seeded again, stamped, and resumable afterwards", async () => {
    const r = wired();
    await r.run(start(r.repo.commit, false));
    await r.run(stop());
    r.sudoMarks.clear(NAME); // what a snapshot kept by a build that never dropped sudo looks like: nothing vouches for it
    r.log.length = 0;
    r.reports.length = 0;
    await r.run(start(r.repo.commit, true));
    expect(compactSession(r.reports).at(-1)).toBe("done:ok@fresh");
    expect(resumed(r)).toBe(false);
    const order = r.log.filter((l) => l === `delete ${NAME}` || l === `create ${NAME}` || l.startsWith("repos.open"));
    expect(order).toEqual([`delete ${NAME}`, `create ${NAME}`, expect.stringMatching(/^repos\.open /)]);
    expect(r.lines.filter((l) => l.includes(REFUSED))).toHaveLength(1);
    expect(r.sudoMarks.has(NAME)).toBe(true);
    r.log.length = 0;
    await r.run(stop(), start(r.repo.commit, true));
    expect(resumed(r)).toBe(true);
  });

  it("a stamp older than the current drop version is refused like a missing one", async () => {
    const r = wired();
    await r.run(start(r.repo.commit, false), stop());
    writeFileSync(path.join(r.markDir, MARKS_DIR, MARKS_FILE), `${JSON.stringify({ marks: { [NAME]: 0 } })}\n`, { mode: 0o600 });
    expect(r.sudoMarks.has(NAME)).toBe(false);
    r.reports.length = 0;
    await r.run(start(r.repo.commit, true));
    expect(compactSession(r.reports).at(-1)).toBe("done:ok@fresh");
  });

  it("a record that is malformed, or a link, is no stamp, and is never written through", async () => {
    const r = wired();
    await r.run(start(r.repo.commit, false), stop());
    const file = path.join(r.markDir, MARKS_DIR, MARKS_FILE);
    writeFileSync(file, "not json", { mode: 0o600 });
    expect(r.sudoMarks.has(NAME)).toBe(false);
    rmSync(file);
    symlinkSync("/fictional-target-that-does-not-exist", file);
    expect(r.sudoMarks.has(NAME)).toBe(false);
    expect(r.sudoMarks.stamp(NAME)).toBe(false);
  });

  it("a build with no stamp store resumes nothing: fail closed", async () => {
    const r = wired();
    await r.run(start(r.repo.commit, false), stop());
    r.noMarkStore = true;
    r.reports.length = 0;
    await r.run(start(r.repo.commit, true));
    expect(compactSession(r.reports).at(-1)).toBe("done:ok@fresh");
  });

  it("a disk made over a vanished one drops the old stamp before anything else, even when the failed start cannot end its VM", async () => {
    const r = wired();
    await r.run(start(r.repo.commit, false));
    expect(r.sudoMarks.has(NAME)).toBe(true);
    r.evict(NAME); // the disk the stamp vouched for is gone
    r.sudoStays = true; // the new disk's drop fails
    r.fail.delete = true; // and the teardown of the failed start fails too, so nothing else clears the stamp
    await r.run(start(r.repo.commit, false));
    expect(r.sudoMarks.has(NAME)).toBe(false);
  });

  it("a start whose drop failed leaves no stamp, and a delete clears it", async () => {
    const r = wired();
    await r.run(start(r.repo.commit, false));
    expect(r.sudoMarks.has(NAME)).toBe(true);
    r.sudoStays = true;
    await r.run(start(r.repo.commit, false));
    expect(r.sudoMarks.has(NAME)).toBe(false);
    r.sudoStays = false;
    await r.run(start(r.repo.commit, false));
    expect(r.sudoMarks.has(NAME)).toBe(true);
    await r.run(del());
    expect(r.sudoMarks.has(NAME)).toBe(false);
  });
});

/** A cloud that records the carry calls (the failure codes, whether a carry was begun). */
function carryCloud(): StateCarryClient & { failed: string[]; begun: boolean } {
  const c = {
    failed: [] as string[],
    begun: false,
    async begin() {
      c.begun = true;
      return true;
    },
    putChunk: async () => true,
    seal: async () => true,
    async fail(_jobId: string, code: string) {
      c.failed.push(code);
      return true;
    },
    imported: async () => true,
    take: async () => undefined,
  };
  return c as StateCarryClient & { failed: string[]; begun: boolean };
}
const stopMove = () => sessionJob("engine_session_stop", { reason: "move", operate_epoch: 1, carry: { id: "9b0a1f6e-4c1d-4d3b-8a52-0c2f6a7e1d11" } });

describe("a kept disk no stamped start made is not woken to export its carry", () => {
  it("a stamped stopped disk is woken, exported and stopped again", async () => {
    const r = wired();
    const cloud = carryCloud();
    r.carry = cloud;
    await r.run(start(r.repo.commit, false));
    const team = path.join((r.machines.get(NAME) as { root: string }).root, "sandbox", ".fx-engine", "team");
    mkdirSync(team, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(team, "notes.md"), "# notes\n");
    await r.run(stop());
    expect(r.sudoMarks.has(NAME)).toBe(true);
    r.log.length = 0;
    await r.run(stopMove());
    expect(resumed(r)).toBe(true);
    expect(cloud.begun).toBe(true);
    expect(cloud.failed).toEqual([]);
    expect(r.lines.some((l) => l.includes(REFUSED))).toBe(false);
  });

  it("an unstamped stopped disk is never woken: the cloud is told export_failed, one fixed line, the disk is left as it is", async () => {
    const r = wired();
    const cloud = carryCloud();
    r.carry = cloud;
    await r.run(start(r.repo.commit, false), stop());
    r.sudoMarks.clear(NAME);
    r.log.length = 0;
    r.reports.length = 0;
    await r.run(stopMove());
    expect(resumed(r)).toBe(false);
    expect(r.log.some((l) => l.startsWith("stop ") || l === `delete ${NAME}`)).toBe(false);
    expect(cloud.begun).toBe(false);
    expect(cloud.failed).toEqual(["export_failed"]);
    expect(r.lines.filter((l) => l.includes(REFUSED))).toHaveLength(1);
    expect(compactSession(r.reports).at(-1)).toBe("done:ok");
    expect(r.machines.get(NAME)?.state).toBe("stopped");
  });
});

describe("a start that cannot clear the old stamp fails closed", () => {
  it("a record that cannot be rewritten fails the start with the fixed reason, and no disk is made", async () => {
    const r = wired();
    await r.run(start(r.repo.commit, false));
    expect(r.sudoMarks.has(NAME)).toBe(true);
    r.evict(NAME); // the disk the stamp vouched for is gone, so the next start makes a new one
    const dir = path.join(r.markDir, MARKS_DIR);
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o500); // the record can still be read, not rewritten
    try {
      r.log.length = 0;
      r.reports.length = 0;
      await r.run(start(r.repo.commit, false));
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(compactSession(r.reports).at(-1)).toBe("session_create:failed:vm_boot_failed/sudo_stamp");
    expect(r.log.some((l) => l.startsWith("create "))).toBe(false);
    expect(r.machines.has(NAME)).toBe(false);
    expect(r.sudoMarks.has(NAME)).toBe(true); // the stale stamp is still there, which is why the start stopped before making a disk
  });
});
