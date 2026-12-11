// D#587: an engine update under the Ubuntu user-manager umask (0002) leaves .autonomous-team/engine-install.json group-writable, and the bridge refused it
// (engine_unsafe_manifest). The runner now sets umask 022 itself, and heals what an older run left: only a file of its own uid in its own private group.
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readEngineVersion } from "../../src/engineBridge/engineVersion.js";
import { healGroupWrite, isPrivateGroup, type HealOps } from "../../src/engineBridge/privateGroupHeal.js";
import { updateEngineCheckout } from "../../src/engineHost/checkoutUpdate.js";
import { createGit, type GitCapture } from "../../src/daemon/git.js";

const uid = process.getuid!();
const gid = process.getgid!();
const ME = "runner-user";
/** A machine where the runner's group is private to it. */
const PRIVATE: HealOps = { primaryGidOf: () => gid, membersOf: () => [], primaryUsersOf: () => [ME], groupNameOf: () => ME, userNameOf: () => ME };
const withOps = (over: Partial<HealOps>): HealOps => ({ ...PRIVATE, ...over });

let root: string;
const install = (): string => path.join(root, ".autonomous-team", "engine-install.json");
const mode = (file: string): number => statSync(file).mode & 0o777;
const put = (m: number): void => {
  mkdirSync(path.dirname(install()), { recursive: true });
  writeFileSync(install(), JSON.stringify({ engine_version: "0.4.5" }));
  chmodSync(install(), m);
};
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "fx-587-heal-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("the self-heal for a group-writable engine file", () => {
  it("accepts the user-private-group case: clears group-write, keeps the rest, and the version reads", () => {
    put(0o664);
    expect(readEngineVersion(root, uid, PRIVATE)).toEqual({ ok: true, version: "0.4.5" });
    expect(mode(install())).toBe(0o644);
  });

  it("refuses a foreign owner, and changes nothing", () => {
    put(0o664);
    expect(readEngineVersion(root, uid + 1, PRIVATE)).toEqual({ ok: false, why: "unsafe_manifest" });
    expect(mode(install())).toBe(0o664);
  });

  it("refuses a symlink, and does not touch what it points at", () => {
    mkdirSync(path.dirname(install()), { recursive: true });
    const real = path.join(root, "real.json");
    writeFileSync(real, JSON.stringify({ engine_version: "0.4.5" }));
    chmodSync(real, 0o664);
    symlinkSync(real, install());
    expect(readEngineVersion(root, uid, PRIVATE)).toEqual({ ok: false, why: "unsafe_manifest" });
    expect(mode(real)).toBe(0o664);
  });

  it("refuses an other-writable file, even one that is also group-writable", () => {
    for (const m of [0o646, 0o666]) {
      put(m);
      expect(readEngineVersion(root, uid, PRIVATE)).toEqual({ ok: false, why: "unsafe_manifest" });
      expect(mode(install())).toBe(m);
    }
  });

  it("refuses a group with other members, a group another account uses as its primary, a group not in the database and an unreadable database", () => {
    const cases: Array<Partial<HealOps>> = [
      { membersOf: () => [ME, "someone-else"] },
      { primaryUsersOf: () => [ME, "someone-else"] },
      { membersOf: () => null },
      { primaryUsersOf: () => null },
      { userNameOf: () => null },
      { primaryGidOf: () => gid + 1 }, // the file's group is not the account's primary group
      { primaryGidOf: () => null },
      { groupNameOf: () => "users" }, // a shared primary group (gid 100 on many hosts), even with no listed members
      { groupNameOf: () => null },
    ];
    for (const over of cases) {
      put(0o664);
      expect(readEngineVersion(root, uid, withOps(over))).toEqual({ ok: false, why: "unsafe_manifest" });
      expect(mode(install())).toBe(0o664);
    }
  });

  it("refuses a file with another hard link, and a directory or missing file, and never throws", () => {
    put(0o664);
    linkSync(install(), path.join(root, "other-name"));
    expect(healGroupWrite(install(), uid, PRIVATE)).toBe(false);
    expect(healGroupWrite(root, uid, PRIVATE)).toBe(false);
    expect(healGroupWrite(path.join(root, "missing"), uid, PRIVATE)).toBe(false);
    expect(healGroupWrite(install(), undefined, PRIVATE)).toBe(false);
    expect(mode(install())).toBe(0o664);
  });

  it("a file that is not group-writable is left alone (the heal is not a general chmod)", () => {
    put(0o640);
    expect(healGroupWrite(install(), uid, PRIVATE)).toBe(false);
    expect(mode(install())).toBe(0o640);
  });

  it("isPrivateGroup reads /etc/group and /etc/passwd shapes by id, not by name", () => {
    expect(isPrivateGroup(gid, uid, PRIVATE)).toBe(true);
    expect(isPrivateGroup(gid, uid, withOps({ membersOf: () => [ME] }))).toBe(true);
    expect(isPrivateGroup(gid, uid, withOps({ membersOf: () => ["x"] }))).toBe(false);
  });

  it("a group named `users` with no listed members is refused; a group named after the user is healed", () => {
    const users = withOps({ groupNameOf: () => "users", membersOf: () => [] });
    expect(isPrivateGroup(gid, uid, users)).toBe(false);
    put(0o664);
    expect(healGroupWrite(install(), uid, users)).toBe(false);
    expect(mode(install())).toBe(0o664);
    expect(healGroupWrite(install(), uid, withOps({ groupNameOf: () => ME }))).toBe(true);
    expect(mode(install())).toBe(0o644);
  });
});

describe("an engine update under the user manager's umask 0002", () => {
  const IDENT = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t.invalid" };
  const sh = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, env: { ...process.env, ...IDENT, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }, encoding: "utf8" }).trim();
  const capture: GitCapture = (command, args, env, timeoutMs) =>
    new Promise((resolve) => {
      execFile(command, [...args], { env, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
        const e = error as (NodeJS.ErrnoException & { killed?: boolean }) | null;
        resolve({ code: e === null ? 0 : typeof e.code === "number" ? e.code : null, stdout, stderr, timedOut: e?.killed === true });
      });
    });
  let saved: number;
  beforeEach(() => {
    saved = process.umask();
  });
  afterEach(() => {
    process.umask(saved);
  });

  /** A checkout that is behind the remote by one commit that rewrites engine-install.json. */
  function behindByAnInstallRecord(): string {
    const origin = path.join(root, "origin.git");
    const work = path.join(root, "work");
    const checkout = path.join(root, "checkout");
    sh(root, "init", "--bare", "-b", "main", origin);
    sh(root, "clone", "-q", origin, work);
    mkdirSync(path.join(work, ".autonomous-team"));
    writeFileSync(path.join(work, ".autonomous-team", "engine-install.json"), JSON.stringify({ engine_version: "0.4.4" }));
    sh(work, "add", "-A");
    sh(work, "commit", "-q", "-m", "engine 0.4.4");
    sh(work, "push", "-q", "origin", "HEAD:main");
    sh(root, "clone", "-q", origin, checkout);
    // The next commit is a rename, so the checkout writes a NEW file (the update, not a rewrite of an existing mode).
    sh(work, "mv", ".autonomous-team/engine-install.json", ".autonomous-team/engine-install.old");
    writeFileSync(path.join(work, ".autonomous-team", "engine-install.json"), JSON.stringify({ engine_version: "0.4.5" }));
    sh(work, "add", "-A");
    sh(work, "commit", "-q", "-m", "engine 0.4.5");
    sh(work, "push", "-q", "origin", "HEAD:main");
    return checkout;
  }

  it("even with core.sharedRepository=group in the checkout's own config, the runner's git writes files the reader accepts (umask 022)", async () => {
    const checkout = behindByAnInstallRecord();
    sh(checkout, "config", "core.sharedRepository", "group");
    process.umask(0o022);
    const result = await updateEngineCheckout({ git: createGit({ capture }), root: checkout, after: () => () => undefined });
    expect(result.status).toBe("updated");
    const file = path.join(checkout, ".autonomous-team", "engine-install.json");
    expect(mode(file) & 0o022).toBe(0);
    expect(readEngineVersion(checkout, uid, withOps({ membersOf: () => ["x"] }))).toEqual({ ok: true, version: "0.4.5" }); // no heal needed: heal is off here
  });

  it("an update that ran under umask 0002 (an older runner) leaves a 664 file, and the reader mends it on a private-group machine", async () => {
    const checkout = behindByAnInstallRecord();
    process.umask(0o002);
    const result = await updateEngineCheckout({ git: createGit({ capture }), root: checkout, after: () => () => undefined });
    expect(result.status).toBe("updated");
    const file = path.join(checkout, ".autonomous-team", "engine-install.json");
    expect(mode(file)).toBe(0o664);
    expect(readEngineVersion(checkout, uid, withOps({ membersOf: () => ["x"] }))).toEqual({ ok: false, why: "unsafe_manifest" }); // shared group: still refused
    expect(readEngineVersion(checkout, uid, PRIVATE)).toEqual({ ok: true, version: "0.4.5" });
    expect(mode(file)).toBe(0o644);
  });

  it("the program sets umask 022 for the commands that start or feed the engine", () => {
    const bin = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "fx-runner.mjs"), "utf8");
    expect(bin).toMatch(/\[\s*"run",\s*"engine-host",\s*"engine-bridge",\s*"__engine-supervise"\s*\]\.includes\(process\.argv\[2\][^)]*\)\)\s*process\.umask\(0o022\)/);
    expect(bin.indexOf("process.umask(0o022)")).toBeLessThan(bin.indexOf("runCli({"));
  });
});
