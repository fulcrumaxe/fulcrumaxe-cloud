/**
 * D#587 PR 3: which bubblewrap the standard tier starts, the doctor's remedy text for each state of the copy, and the setup refusal's closed word. The tier's argv is in `hostGuest.test.ts`, the doctor's run in `commands/doctor.test.ts`.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ROOT_TRUST } from "../helpers/fakeSandboxHost.js";
import { COPY_DIR, COPY_PATH } from "../../src/setup/bwrapCopy.js";
import { RECORD_PATH, REFUSAL_WORD_LINE, installBwrapCopy } from "../../src/setup/bwrapCopyApply.js";
import { chooseStandardBwrap } from "../../src/setup/bwrapCopyUse.js";
import { APPARMOR_BWRAP_PROFILE, APPARMOR_BWRAP_SENTENCE, COPY_INSTALL_COMMAND, DOCTOR_PROFILE_PATH, UBUNTU_PROFILE_PATH, nestedFixLines } from "../../src/sandbox/sandboxFix.js";
import { fakeHost, makeToolDir, sha, World } from "../helpers/bwrapCopyWorld.js";

const scratch = mkdtempSync(path.join(tmpdir(), "fxbwu-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const BIN = path.join(scratch, "bin");
makeToolDir(BIN, ["bwrap"]);
writeFileSync(path.join(BIN, "bwrap"), "#!/bin/sh\n");
chmodSync(path.join(BIN, "bwrap"), 0o755);
const SYSTEM = path.join(BIN, "bwrap");
const RECORD = JSON.stringify({ createdParent: true, createdDir: true, createdCopy: true, createdProfile: true, copySha256: sha("ELF-bwrap-1") });

function world(install = true): World {
  const w = new World(SYSTEM, "ELF-bwrap-1");
  if (install) {
    w.placeCopy();
    w.nodes.set(RECORD_PATH, { kind: "file", uid: 0, gid: 0, mode: 0o644, text: RECORD });
  }
  return w;
}
const choose = (w: World | undefined) => chooseStandardBwrap({ copyIo: w?.io, readText: (t) => w?.readText(t), testOnlyTrust: ROOT_TRUST }, BIN);

describe("which bubblewrap the standard tier starts", () => {
  it("is the copy when it is installed and believed, and says it is in use", () => {
    expect(choose(world())).toEqual({ program: COPY_PATH, use: { state: "used" } });
  });

  it("is nothing (the system program as before) with no copy, with no install record, and on a host that cannot ask the copy's questions", () => {
    expect(choose(world(false))).toEqual({ program: undefined, use: { state: "absent" } });
    expect(choose(undefined)).toEqual({ program: undefined, use: { state: "absent" } });
    const noRecord = world();
    noRecord.nodes.delete(RECORD_PATH);
    expect(choose(noRecord).program).toBeUndefined();
  });

  it("is nothing, with the reason, for a copy or record that cannot be believed", () => {
    const wrongOwner = world();
    wrongOwner.nodes.set(COPY_PATH, { kind: "file", uid: 1000, gid: 1000, mode: 0o755, text: "ELF-bwrap-1" });
    expect(choose(wrongOwner)).toEqual({ program: undefined, use: { state: "not_used", why: expect.stringContaining("not owned by root") } });
    const tampered = world();
    tampered.nodes.set(COPY_PATH, { kind: "file", uid: 0, gid: 0, mode: 0o755, text: "other" });
    expect(choose(tampered).use).toEqual({ state: "not_used", why: expect.stringContaining("not the file that was installed") });
    const dir = world();
    dir.nodes.set(COPY_DIR, { kind: "dir", uid: 1000, gid: 1000, mode: 0o755 });
    expect(choose(dir).program).toBeUndefined();
    const record = world();
    record.nodes.set(RECORD_PATH, { kind: "file", uid: 1000, gid: 1000, mode: 0o644, text: RECORD });
    expect(choose(record).use).toEqual({ state: "not_used", why: expect.stringContaining("install record") });
    const stale = world();
    stale.upgradeSource("ELF-bwrap-2");
    expect(choose(stale).use).toEqual({ state: "not_used", why: expect.stringContaining("has changed since") });
  });

  it("never loosens the trust rule: a copy is not used when the system bubblewrap it came from is not a trusted tool", () => {
    const w = world();
    const untrusted = chooseStandardBwrap({ copyIo: w.io, readText: (t) => w.readText(t), testOnlyTrust: { ...ROOT_TRUST, stat: () => ({ uid: 1000, mode: 0o100755 }) } }, BIN);
    expect(untrusted.program).toBeUndefined();
    expect(untrusted.use.state).toBe("not_used");
  });

  it("says 'not found' only when there is no system bubblewrap, and says it is not a trusted tool when one exists that is not root's", () => {
    const w = world();
    const untrusted = chooseStandardBwrap({ copyIo: w.io, readText: (t) => w.readText(t), testOnlyTrust: { ...ROOT_TRUST, stat: () => ({ uid: 1000, mode: 0o100755 }) } }, BIN);
    expect(untrusted.use).toEqual({ state: "not_used", why: expect.stringContaining("not a trusted tool") });
    const absent = chooseStandardBwrap({ copyIo: w.io, readText: (t) => w.readText(t), testOnlyTrust: ROOT_TRUST }, path.join(scratch, "nowhere"));
    expect(absent.use).toEqual({ state: "not_used", why: "the system bubblewrap it was copied from is not found" });
    expect(choose(w).use).toEqual({ state: "used" });
  });
});

describe("what doctor tells a person whose nested level is refused", () => {
  const facts = { loaded: ["bwrap"], files: { ubuntu: true, legacy: false, ours: false } };
  const text = (copy?: Parameters<typeof nestedFixLines>[2]): string => nestedFixLines("/usr/bin/bwrap", facts, copy).join("\n");

  it("with no copy, the first fix named is the copy install, and the by-hand route comes after, with its warning about the shared profile file", () => {
    const out = text({ state: "absent" });
    expect(out).toContain(`Fix: run ${COPY_INSTALL_COMMAND}`);
    expect(out).toContain("fx-runner setup offers the same step");
    expect(out.indexOf(COPY_INSTALL_COMMAND)).toBeLessThan(out.indexOf(`sudo mkdir -p`));
    expect(out).toContain("uses the same profile file as the copy, so do not do both");
    expect(out).toContain("Without administrator rights the engine's sandbox cannot start");
    expect(nestedFixLines("/usr/bin/bwrap", facts).join("\n")).toBe(out);
  });

  it("with a copy that is there but not used, says why and to run the install again", () => {
    const out = text({ state: "not_used", why: "the runner's bubblewrap copy is not owned by root (user and group)" });
    expect(out).toContain("is there but is not used: the runner's bubblewrap copy is not owned by root");
    expect(out).toContain(`Fix: run ${COPY_INSTALL_COMMAND}; it refreshes a copy it made and says what is wrong with one it did not make`);
  });

  it("with the copy in use and still refused, points at its profile and does not offer to change Ubuntu's", () => {
    const out = text({ state: "used" });
    expect(out).toContain(DOCTOR_PROFILE_PATH);
    expect(out).toContain(COPY_INSTALL_COMMAND);
    expect(out).not.toContain(`sudo ln -sf ${UBUNTU_PROFILE_PATH}`);
  });
});

describe("setup's refusal says the same closed word as the tier and doctor", () => {
  it("prints the word and its sentence after each reason nothing was installed", async () => {
    const tools = makeToolDir(path.join(scratch, "t-sudoless"), ["install", "rm", "rmdir", "tee", "apparmor_parser", "bwrap"]);
    const w = new World(path.join(tools, "bwrap"));
    const { host } = fakeHost(w, { tools, answers: true });
    const out: string[] = [];
    expect(await installBwrapCopy(host, (l) => void out.push(l))).toBe("unavailable");
    expect(out).toContain(REFUSAL_WORD_LINE);
    expect(REFUSAL_WORD_LINE).toBe(`${APPARMOR_BWRAP_PROFILE}: ${APPARMOR_BWRAP_SENTENCE}`);
    const declined = fakeHost(new World(path.join(makeToolDir(path.join(scratch, "t-no"), ["install", "rm", "rmdir", "tee", "apparmor_parser", "bwrap", "sudo"]), "bwrap")), { tools: path.join(scratch, "t-no"), answers: false });
    const out2: string[] = [];
    expect(await installBwrapCopy(declined.host, (l) => void out2.push(l))).toBe("declined");
    expect(out2).toContain(REFUSAL_WORD_LINE);
  });
});
