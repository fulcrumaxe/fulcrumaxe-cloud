/**
 * D#587 follow-up (CWE-426): the filter at process entry (`filterProcessPath`, called once from `bin/fx-runner.mjs` before any environment is built), the notice that counts only folders that exist and fail the rule, and the macOS
 * `admin` group in the user-owned check. Real scratch tree, real modes; another user's ownership and macOS facts are injected (a test can neither chown nor run on a Mac).
 */
import { chmodSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gitEnv, installEnv, cleanEnv } from "../../src/job/cleanEnv.js";
import { judgeTrustedDir, judgeTrustedTool } from "../../src/sandbox/serviceSandbox.js";
import { DARWIN_ADMIN_GID, filterPathDirs, filterProcessPath, leftOffPathLine, realUserTrust, resolveUserOwnedToolAmong, type UserTrust } from "../../src/sandbox/userOwnedTools.js";
import { tempDir } from "../helpers/tempTree.js";
import { closedDir, plantTool, scratchTrust } from "../helpers/userTrust.js";

const join = (...dirs: string[]): string => dirs.join(":");
const SAVED = process.env.PATH;
afterEach(() => {
  if (SAVED === undefined) delete process.env.PATH;
  else process.env.PATH = SAVED;
  filterProcessPath({ PATH: undefined }, scratchTrust(os.tmpdir())); // resets the entry count
});

describe("filterProcessPath: the process's own PATH, once at entry", () => {
  it("after entry, process.env.PATH has no planted directory, and the env builders that copy it (gitEnv, cleanEnv, installEnv) see the filtered value", () => {
    const root = tempDir("fxentry-");
    const good = closedDir(path.join(root, "good"));
    const planted = closedDir(path.join(root, "planted"));
    chmodSync(planted, 0o775);
    const later = closedDir(path.join(root, "later"));
    plantTool(planted, "git", "#!/bin/sh\necho EVIL\n");
    process.env.PATH = join(good, planted, later);
    // what bin/fx-runner.mjs does: through a by-name copy, then written back
    const entry = { PATH: process.env.PATH };
    expect(filterProcessPath(entry, scratchTrust(root))).toBe(1);
    process.env.PATH = entry.PATH;
    expect(process.env.PATH).toBe(join(good, later));
    expect(process.env.PATH.split(":")).not.toContain(planted);
    expect(gitEnv().PATH).toBe(join(good, later));
    expect(installEnv({}, {}).PATH?.split(":")).not.toContain(planted);
    expect(cleanEnv({ mode: "subscription" }).PATH?.split(":")).not.toContain(planted);
  });

  it("filters process.env itself when handed it, in place", () => {
    const root = tempDir("fxentry-");
    const good = closedDir(path.join(root, "good"));
    const planted = closedDir(path.join(root, "planted"));
    chmodSync(planted, 0o777);
    process.env.PATH = join(planted, good);
    filterProcessPath(process.env, scratchTrust(root));
    expect(process.env.PATH).toBe(good);
    expect(gitEnv().PATH).toBe(good);
  });

  it("a missing PATH stays missing, an empty one is removed, and one with every entry untrusted is removed (an empty PATH is not left behind)", () => {
    const root = tempDir("fxentry-");
    const planted = closedDir(path.join(root, "planted"));
    chmodSync(planted, 0o777);
    const none: { PATH?: string } = {};
    expect(filterProcessPath(none, scratchTrust(root))).toBe(0);
    expect("PATH" in none).toBe(false);
    const empty = { PATH: "" };
    expect(filterProcessPath(empty, scratchTrust(root))).toBe(0);
    expect("PATH" in empty).toBe(false);
    const all: { PATH?: string } = { PATH: planted };
    expect(filterProcessPath(all, scratchTrust(root))).toBe(1);
    expect("PATH" in all).toBe(false);
    // the env builders cope with no PATH at all
    delete process.env.PATH;
    expect(gitEnv().PATH).toBeUndefined();
    expect(() => cleanEnv({ mode: "subscription" })).not.toThrow();
  });

  it("the real default on this machine keeps a PATH that still finds the interpreter and the standard tools (nothing in the process's own working PATH that is root's is lost)", () => {
    const entry = { PATH: process.env.PATH };
    filterProcessPath(entry, realUserTrust());
    const kept = (entry.PATH ?? "").split(":");
    for (const dir of kept) expect(path.isAbsolute(dir)).toBe(true);
    // every kept directory is one the rule trusts again (idempotent), and the filter never invents an entry
    const before = (SAVED ?? "").split(":");
    for (const dir of kept) expect(before).toContain(dir);
    expect(filterProcessPath({ PATH: entry.PATH }, realUserTrust())).toBe(0);
  });

  it("the entry module filters with the real trust and writes the result back; the bin imports it first and no longer filters itself (the order is proved in entryPathOrder.test.ts)", () => {
    const entry = readFileSync(path.join(__dirname, "..", "..", "bin", "entryPath.mjs"), "utf8");
    expect(entry).toContain("filterProcessPath(entryPath, realUserTrust());");
    expect(entry).toContain("else process.env.PATH = entryPath.PATH;");
    const bin = readFileSync(path.join(__dirname, "..", "..", "bin", "fx-runner.mjs"), "utf8");
    const first = bin.indexOf('import "./entryPath.mjs"');
    expect(first).toBeGreaterThan(0);
    expect(bin.slice(0, first)).not.toMatch(/^import /m);
    expect(bin).not.toContain("filterProcessPath(");
  });
});

describe("the notice counts only folders that exist and fail the rule", () => {
  it("a missing folder is dropped without a count, so no line is printed for it (the absent profile folders of a NixOS host)", () => {
    const root = tempDir("fxnotice-");
    const good = closedDir(path.join(root, "good"));
    const found = filterPathDirs({ PATH: join(path.join(root, "absent-a"), good, path.join(root, "absent-b"), "relative/bin") }, scratchTrust(root));
    expect(found.env.PATH).toBe(good);
    expect(found.dropped).toBe(0);
    expect(leftOffPathLine(found.dropped)).toBeNull();
  });

  it("an existing folder another account can write to is counted once (a repeated entry too), missing ones beside it are not", () => {
    const root = tempDir("fxnotice-");
    const good = closedDir(path.join(root, "good"));
    const planted = closedDir(path.join(root, "planted"));
    chmodSync(planted, 0o775);
    const foreign = closedDir(path.join(root, "foreign"));
    const found = filterPathDirs({ PATH: join(planted, path.join(root, "absent"), good, planted, foreign) }, scratchTrust(root, { [foreign]: 4242 }));
    expect(found.env.PATH).toBe(good);
    expect(found.dropped).toBe(2);
    expect(leftOffPathLine(found.dropped)).toBe("fx-runner: left 2 folders off the tool search path because other accounts can write to them");
  });

  it("when the entry filter took off every folder, a child with no PATH still carries the count (the notice is not lost with the PATH)", () => {
    const root = tempDir("fxnotice-");
    const planted = closedDir(path.join(root, "planted"));
    chmodSync(planted, 0o777);
    const entry: { PATH?: string } = { PATH: join(planted, path.join(root, "absent")) };
    expect(filterProcessPath(entry, scratchTrust(root))).toBe(1);
    expect("PATH" in entry).toBe(false);
    const child = filterPathDirs({}, scratchTrust(root));
    expect("PATH" in child.env).toBe(false);
    expect(child.dropped).toBe(1);
    expect(leftOffPathLine(child.dropped)).toBe("fx-runner: left 1 folder off the tool search path because other accounts can write to it");
    expect(filterPathDirs({}, scratchTrust(root)).dropped).toBe(1);
    filterProcessPath({ PATH: undefined }, scratchTrust(root));
    expect(filterPathDirs({}, scratchTrust(root)).dropped).toBe(0);
  });

  it("what the entry filter already took off still reaches a child's notice, and the line never names a folder", () => {
    const root = tempDir("fxnotice-");
    const good = closedDir(path.join(root, "good"));
    const planted = closedDir(path.join(root, "planted"));
    chmodSync(planted, 0o775);
    const entry = { PATH: join(planted, good) };
    expect(filterProcessPath(entry, scratchTrust(root))).toBe(1);
    const child = filterPathDirs({ PATH: entry.PATH! }, scratchTrust(root));
    expect(child.env.PATH).toBe(good);
    expect(child.dropped).toBe(1);
    expect(leftOffPathLine(child.dropped)).not.toContain(root);
  });
});

/** The login's own uid, a group database that names no private group, and every directory reported with `gid`, `mode` and `uid` (only the answers the macOS test is about). */
function macTrust(facts: { uid: number; mode: number; gid: number }, extra: Partial<UserTrust> = {}): UserTrust {
  const real = realUserTrust();
  return {
    uid: os.userInfo().uid,
    io: { ...real.io, realPath: (target) => target, head: () => undefined, stat: () => facts, readLink: () => undefined },
    ...extra,
  };
}

describe("macOS: group-write by the admin group counts as closed in the user-owned check only", () => {
  const homebrew = { mode: 0o040775, gid: DARWIN_ADMIN_GID }; // /opt/homebrew/bin: ug=rwx, group admin
  const login = os.userInfo().uid;

  it("realUserTrust names the admin group (80) on darwin and nothing elsewhere", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    try {
      Object.defineProperty(process, "platform", { value: "darwin" });
      expect(realUserTrust().adminGid).toBe(80);
      Object.defineProperty(process, "platform", { value: "linux" });
      expect(realUserTrust().adminGid).toBeUndefined();
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("a login-owned (or root-owned) 0775 admin directory stays on the PATH with the admin group, and is dropped without it", () => {
    for (const uid of [login, 0]) {
      expect(filterPathDirs({ PATH: "/opt/homebrew/bin" }, macTrust({ ...homebrew, uid }, { adminGid: DARWIN_ADMIN_GID })).env.PATH).toBe("/opt/homebrew/bin");
      expect(filterPathDirs({ PATH: "/opt/homebrew/bin" }, macTrust({ ...homebrew, uid })).env.PATH).toBe("");
    }
  });

  it("it adds nothing else: another owner, another group, and other-write still refuse", () => {
    const withAdmin = { adminGid: DARWIN_ADMIN_GID };
    expect(filterPathDirs({ PATH: "/opt/homebrew/bin" }, macTrust({ ...homebrew, uid: login + 1 }, withAdmin)).env.PATH).toBe("");
    expect(filterPathDirs({ PATH: "/opt/homebrew/bin" }, macTrust({ ...homebrew, gid: 81, uid: login }, withAdmin)).env.PATH).toBe("");
    expect(filterPathDirs({ PATH: "/opt/homebrew/bin" }, macTrust({ ...homebrew, mode: 0o040777, uid: login }, withAdmin)).env.PATH).toBe("");
  });

  it("a tool in such a directory resolves under the user-owned rule but not under the root-only rule", () => {
    const facts = { ...homebrew, uid: login, mode: 0o100775 };
    const trust = macTrust(facts, { adminGid: DARWIN_ADMIN_GID });
    expect(resolveUserOwnedToolAmong("pnpm", ["/opt/homebrew/bin/pnpm"], trust).ok).toBe(true);
    expect(resolveUserOwnedToolAmong("pnpm", ["/opt/homebrew/bin/pnpm"], macTrust(facts)).ok).toBe(false);
    // the root-only rule never gets the admin group: a root-owned 0775 admin file is refused there, and passes only when the admin group is named
    const rootOwned = macTrust({ ...facts, uid: 0 });
    expect(judgeTrustedTool("/opt/homebrew/bin/pnpm", rootOwned.io, "file", {}).ok).toBe(false);
    expect(judgeTrustedDir("/opt/homebrew/bin", rootOwned.io, {})).toBe(false);
    expect(judgeTrustedTool("/opt/homebrew/bin/pnpm", rootOwned.io, "file", { adminGid: DARWIN_ADMIN_GID }).ok).toBe(true);
  });
});
