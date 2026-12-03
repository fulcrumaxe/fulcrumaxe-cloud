import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DROP_SUDO_SCRIPT, isMountPoint } from "../../src/engineSession/lifecycle.js";
import { fakeChannel } from "../helpers/fakeChannel.js";
import { NAME, compactSession, del, sessionRig, start, type Rig } from "./sessionRig.js";

/**
 * FU-412: an engine session's guest does not keep the image's passwordless sudo, and the model relay enrols a session's VM before its policy goes in force and drops it when the session is deleted.
 * The guest's `sudo` is the rig's own stand-in: nothing here runs `sudo` on this machine.
 */
const TOKEN = `fake-synthetic-${"t".repeat(24)}`;
function wired(): Rig {
  const r = sessionRig();
  r.token = TOKEN;
  r.channel = fakeChannel((header) => {
    r.log.push(`channel ${String(header["op"])}`);
    return { ok: true };
  });
  return r;
}
const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");

describe("the sudo drop of an engine session's start", () => {
  it("runs in the guest once, checks it took, and happens before the credential and the host's first tick", async () => {
    const r = wired();
    await r.run(start(r.repo.commit, false));
    expect(r.sudoCalls).toEqual([`${NAME} sudo drop`, `${NAME} sudo true`]);
    const order = r.log.filter((l) => l.startsWith("sudo ") || l.startsWith("channel "));
    expect(order).toEqual([`sudo drop ${NAME}`, `sudo true ${NAME}`, "channel token_put", "channel tick"]);
    expect(compactSession(r.reports).at(-1)).toBe("done:ok@created");
  });

  it("is done by a script that binds an empty file over the image's sudoers file (the root disk is read-only), and nothing else", () => {
    expect(DROP_SUDO_SCRIPT).toContain("mount --bind");
    expect(DROP_SUDO_SCRIPT).toContain("/etc/sudoers.d/sandbox");
    expect(DROP_SUDO_SCRIPT).toContain("/run/");
    expect(DROP_SUDO_SCRIPT).not.toMatch(/rm |chmod [0-7]*[2367]\b/);
  });

  it("fails the start, before any credential or tick, when sudo still works after the drop", async () => {
    const r = wired();
    r.sudoStays = true;
    await r.run(start(r.repo.commit, false));
    const reports = compactSession(r.reports);
    expect(reports.at(-1)).toBe("session_boot:failed:vm_boot_failed/sudo");
    expect(reports.some((x) => x.startsWith("credentials") || x.startsWith("done"))).toBe(false);
    expect(r.log.filter((l) => l.startsWith("channel "))).toEqual([]);
  });

  it.each([126, 127, 2, 137])("fails the start when `sudo -n true` answers %i: only exit 1 is sudo refusing", async (code) => {
    const r = wired();
    r.sudoExit = code;
    await r.run(start(r.repo.commit, false));
    expect(compactSession(r.reports).at(-1)).toBe("session_boot:failed:vm_boot_failed/sudo");
    expect(r.log.filter((l) => l.startsWith("channel "))).toEqual([]);
  });

  it("fails the start when sudo is refused but the guest's mount table does not show the sudoers file as a mount point", async () => {
    const r = wired();
    r.mountMissing = true;
    await r.run(start(r.repo.commit, false));
    expect(compactSession(r.reports).at(-1)).toBe("session_boot:failed:vm_boot_failed/sudo");
    expect(r.log.filter((l) => l.startsWith("channel "))).toEqual([]);
  });

  it("reads a mount point from field 5 of a mount table line, only when it is exactly the sudoers file", () => {
    const line = (point: string): string => `99 22 0:30 / ${point} rw - tmpfs tmpfs rw\n`;
    expect(isMountPoint(line("/etc/sudoers.d/sandbox"), "/etc/sudoers.d/sandbox")).toBe(true);
    expect(isMountPoint(line("/etc/sudoers.d/sandbox2"), "/etc/sudoers.d/sandbox")).toBe(false);
    expect(isMountPoint(line("/etc/sudoers.d"), "/etc/sudoers.d/sandbox")).toBe(false);
    expect(isMountPoint("99 22 0:30 /etc/sudoers.d/sandbox / rw - tmpfs tmpfs rw\n", "/etc/sudoers.d/sandbox")).toBe(false);
    expect(isMountPoint(line("/etc/sudoers.d/sandbox\\040x"), "/etc/sudoers.d/sandbox x")).toBe(true);
    expect(isMountPoint("", "/etc/sudoers.d/sandbox")).toBe(false);
  });

  it("is made on a resumed session too, and it does not mind a sudo that is already gone", async () => {
    const r = wired();
    await r.run(start(r.repo.commit, false));
    r.guestSudo.set(NAME, "dropped");
    r.sudoCalls.length = 0;
    await r.run(start(r.repo.commit, true));
    expect(r.sudoCalls).toEqual([`${NAME} sudo drop`, `${NAME} sudo true`]);
    expect(compactSession(r.reports).at(-1)).toBe("done:ok@resumed");
  });

  it("is not made on a start with no channel (a tier without the engine host), nor for any per-job VM", async () => {
    const r = sessionRig();
    await r.run(start(r.repo.commit, false));
    expect(r.sudoCalls).toEqual([]);
    const sources = ["src/vm/jobLifecycle.ts", "src/vm/sandboxd/microvmSandbox.ts", "src/daemon/vmJob.ts"].flatMap((f) => {
      try {
        return [readFileSync(path.join(REPO_ROOT, "packages/fx-runner", f), "utf8")];
      } catch {
        // fx-swallow-ok: a file that is not there has nothing to check
        return [];
      }
    });
    for (const text of sources) expect(text).not.toContain("DROP_SUDO_SCRIPT");
  });

  it("leaves the image as it is: the shared microVM image still grants the unprivileged user sudo, so a job's own VM keeps it", () => {
    const dockerfile = readFileSync(path.join(REPO_ROOT, "infra/microvm-image/Dockerfile"), "utf8");
    expect(dockerfile).toContain("NOPASSWD:ALL");
  });
});

describe("the model relay's enrolment through the lifecycle", () => {
  it("enrols the session's VM before the network policy goes in force, and before any guest file or command", async () => {
    const r = wired();
    await r.run(start(r.repo.commit, false));
    const calls = r.log.filter((l) => l.startsWith("enroll ") || l.startsWith("guest.") || l.startsWith("startEgress"));
    expect(calls[0]).toBe(`enroll ${NAME}`);
    expect(calls.indexOf(`enroll ${NAME}`)).toBeLessThan(calls.indexOf(`guest.updateNetworkPolicy ${NAME}`));
    expect(calls.indexOf(`enroll ${NAME}`)).toBeLessThan(calls.indexOf(`startEgress ${NAME}`));
  });

  it("takes the VM out again when the session is deleted, and a delete of a VM that is gone still does", async () => {
    const r = wired();
    await r.run(start(r.repo.commit, false), del());
    const noted = r.log.filter((l) => l.startsWith("enroll ") || l.startsWith("unenroll ") || l === `delete ${NAME}`);
    expect(noted).toEqual([`enroll ${NAME}`, `unenroll ${NAME}`, `delete ${NAME}`]);
    r.log.length = 0;
    await r.run(del());
    expect(r.log.filter((l) => l.startsWith("unenroll "))).toEqual([`unenroll ${NAME}`]);
  });
});
