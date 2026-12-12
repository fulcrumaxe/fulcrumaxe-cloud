/**
 * D#587 follow-up (CWE-426): the rule for a program the runner starts on the host that lives in a login's own install (package managers, node, the claude CLI): owned by the login user or root, not changeable by its
 * group or others, in directories only they can change. The sites that use it have their own tests next to their code (depsInstall, lockfileSync, serviceProbe, locateHost); this file is the rule itself and the classification
 * of which sites are host-side (guarded) and which run only inside the job sandbox (plain lookup, documented).
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { trustIo } from "../../src/sandbox/jobLimits.js";
import { judgeTrustedTool, type CloserPythonIo } from "../../src/sandbox/serviceSandbox.js";
import { findTrustedGit, nixShellTools, type LoginFacts } from "../../src/sandbox/trustedBwrap.js";
import { privateGroupOf, resolveGuardedToolAmong, resolveUserOwnedToolAmong, trustedInterpreters, userOwnedRefusal, withFrontPathDirs } from "../../src/sandbox/userOwnedTools.js";
import { PACKAGE_DIR } from "../helpers/srcFiles.js";
import { closedDir, plantInterpreterCase, plantTool, scratchTrust, scratchTrustWithPrivateGroup } from "../helpers/userTrust.js";

const made: string[] = [];
const scratch = (): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fxuser-"));
  made.push(dir);
  return dir;
};
afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

describe("the user-owned rule on the real file system under a scratch tree", () => {
  it("a login-owned script in login-owned directories is accepted (a normal nvm or ~/.local/bin install), under its own name", () => {
    const root = scratch();
    const tool = plantTool(path.join(root, ".nvm", "versions", "node", "v22", "bin"), "pnpm");
    expect(resolveUserOwnedToolAmong("pnpm", [tool], scratchTrust(root))).toEqual({ ok: true, tool: path.join(realpathSync(path.dirname(tool)), "pnpm"), real: realpathSync(tool) });
  });

  it("each check refuses, with its own path-free sentence: owner, file mode, directory mode, link holder, real directory behind a link", () => {
    const root = scratch();
    const top = realpathSync(root);
    const other = plantTool(path.join(root, "other"), "t");
    expect(resolveUserOwnedToolAmong("t", [other], scratchTrust(root, { [path.join(top, "other", "t")]: 4242 }))).toEqual({ ok: false, missing: false, reason: userOwnedRefusal("t", "owner") });
    const group = plantTool(path.join(root, "group"), "t");
    chmodSync(group, 0o775);
    expect(resolveUserOwnedToolAmong("t", [group], scratchTrust(root))).toEqual({ ok: false, missing: false, reason: userOwnedRefusal("t", "writable") });
    const open = plantTool(path.join(root, "open"), "t");
    chmodSync(path.dirname(open), 0o775);
    expect(resolveUserOwnedToolAmong("t", [open], scratchTrust(root))).toEqual({ ok: false, missing: false, reason: userOwnedRefusal("t", "parent") });
    // the file is fine and its own directory is fine, but the link that reaches it sits in a directory others can write
    const real = plantTool(path.join(root, "real"), "t");
    const links = closedDir(path.join(root, "links"));
    symlinkSync(real, path.join(links, "t"));
    chmodSync(links, 0o777);
    expect(resolveUserOwnedToolAmong("t", [path.join(links, "t")], scratchTrust(root))).toEqual({ ok: false, missing: false, reason: userOwnedRefusal("t", "parent") });
    // a good link to a file in a directory another user owns
    const farm = closedDir(path.join(root, "farm"));
    symlinkSync(path.join(top, "other", "t"), path.join(farm, "t"));
    expect(resolveUserOwnedToolAmong("t", [path.join(farm, "t")], scratchTrust(root, { [path.join(top, "other")]: 4242 })).ok).toBe(false);
    for (const why of ["owner", "writable", "parent", "unchecked", "script", "store", "missing"] as const) {
      expect(userOwnedRefusal("t", why)).not.toMatch(/\//);
    }
  });

  it("the first refusal is the one reported, a later trusted copy is still used, and no candidate at all is `missing`", () => {
    const root = scratch();
    const bad = plantTool(path.join(root, "bad"), "t");
    chmodSync(bad, 0o666);
    const good = plantTool(path.join(root, "good"), "t");
    expect(resolveUserOwnedToolAmong("t", [bad, good], scratchTrust(root))).toMatchObject({ ok: true, real: realpathSync(good) });
    expect(resolveUserOwnedToolAmong("t", [bad], scratchTrust(root))).toMatchObject({ ok: false, missing: false });
    expect(resolveUserOwnedToolAmong("t", [], scratchTrust(root))).toEqual({ ok: false, missing: true, reason: "t was not found" });
  });

  it("without a uid on the platform only root counts", () => {
    const root = scratch();
    const tool = plantTool(path.join(root, "bin"), "t");
    expect(resolveUserOwnedToolAmong("t", [tool], { ...scratchTrust(root), uid: undefined })).toMatchObject({ ok: false });
  });
});

describe("user-private groups (umask 002): group-write by the login's own private group is accepted, any other is refused", () => {
  const gid = os.userInfo().gid;

  it("a 0775 file in a 0775 directory of the login's own private group is accepted (the layout under `~/.nvm` or `~/.local/bin` on a user-private-group system)", () => {
    const root = scratch();
    const tool = plantTool(path.join(root, ".local", "bin"), "claude");
    chmodSync(tool, 0o775);
    chmodSync(path.dirname(tool), 0o775);
    expect(resolveUserOwnedToolAmong("claude", [tool], scratchTrustWithPrivateGroup(root, gid))).toMatchObject({ ok: true });
  });

  it("the same layout is refused when the group is shared (no private group known), when the file's group is not the private one, and always for other-write", () => {
    const root = scratch();
    const tool = plantTool(path.join(root, "bin"), "claude");
    chmodSync(tool, 0o775);
    chmodSync(path.dirname(tool), 0o775);
    expect(resolveUserOwnedToolAmong("claude", [tool], scratchTrustWithPrivateGroup(root, undefined))).toEqual({ ok: false, missing: false, reason: userOwnedRefusal("claude", "writable") });
    expect(resolveUserOwnedToolAmong("claude", [tool], scratchTrustWithPrivateGroup(root, gid + 1)).ok).toBe(false);
    chmodSync(tool, 0o757);
    expect(resolveUserOwnedToolAmong("claude", [tool], scratchTrustWithPrivateGroup(root, gid))).toEqual({ ok: false, missing: false, reason: userOwnedRefusal("claude", "writable") });
    chmodSync(tool, 0o775);
    chmodSync(path.dirname(tool), 0o777);
    expect(resolveUserOwnedToolAmong("claude", [tool], scratchTrustWithPrivateGroup(root, gid))).toEqual({ ok: false, missing: false, reason: userOwnedRefusal("claude", "parent") });
  });

  describe("privateGroupOf: the group database says the group is the login's alone", () => {
    const login = { uid: 1000, gid: 1000, name: "alice" };
    const files = (group: string | undefined, passwd: string | undefined) => (file: string): string | undefined => (file === "/etc/group" ? group : file === "/etc/passwd" ? passwd : undefined);
    const passwd = "root:x:0:0::/root:/bin/sh\nalice:x:1000:1000::/home/alice:/bin/sh\n";

    it("an own group with no member, or with only the login as member, is private", () => {
      expect(privateGroupOf(login, files("root:x:0:\nalice:x:1000:\n", passwd))).toBe(1000);
      expect(privateGroupOf(login, files("alice:x:1000:alice\n", passwd))).toBe(1000);
    });

    it("a group with another member, or that is another account's primary group, is shared", () => {
      expect(privateGroupOf(login, files("alice:x:1000:alice,bob\n", passwd))).toBeUndefined();
      expect(privateGroupOf(login, files("alice:x:1000:\n", `${passwd}bob:x:1001:1000::/home/bob:/bin/sh\n`))).toBeUndefined();
    });

    it("a database that cannot be read, or that does not list the group, is not trusted", () => {
      expect(privateGroupOf(login, () => undefined)).toBeUndefined();
      expect(privateGroupOf(login, files("alice:x:1000:\n", undefined))).toBeUndefined();
      expect(privateGroupOf(login, files(undefined, passwd))).toBeUndefined();
      expect(privateGroupOf(login, files("staff:x:50:\n", passwd))).toBeUndefined();
    });
  });

  it("the refusal sentence for a changeable program says how to fix it, and names no path", () => {
    expect(userOwnedRefusal("pnpm", "writable")).toContain("remove group and other write permission");
    expect(userOwnedRefusal("pnpm", "parent")).toContain("chmod g-w,o-w");
  });
});

describe("a script's interpreter is resolved by the same rule and put first on the child's PATH (CWE-426)", () => {
  it("`#!/usr/bin/env node`: the trusted node is found past a planted group-writable one earlier on the path, and its directory is returned for the front", () => {
    const root = scratch();
    const planted = plantInterpreterCase(root, "pnpm", "env");
    const trust = scratchTrust(root);
    const guarded = resolveGuardedToolAmong("pnpm", [path.join(planted.goodDir, "pnpm")], planted.searchPath, trust);
    expect(guarded).toMatchObject({ ok: true, frontDirs: [realpathSync(planted.goodDir)] });
    expect(withFrontPathDirs({ PATH: planted.searchPath }, guarded.ok ? guarded.frontDirs : []).PATH).toBe(`${realpathSync(planted.goodDir)}:${planted.evilDir}`);
  });

  it("`behind` directories (the tool-shim dir) stay ahead of the interpreter's directory; without one on the path nothing is added", () => {
    expect(withFrontPathDirs({ PATH: "/a:/shims:/b" }, ["/node-bin"], ["/shims"]).PATH).toBe("/shims:/node-bin:/a:/b");
    expect(withFrontPathDirs({ PATH: "/shims:/a:/node-bin" }, ["/node-bin"], ["/shims"]).PATH).toBe("/shims:/node-bin:/a");
    expect(withFrontPathDirs({ PATH: "/a:/b" }, ["/node-bin"], ["/shims"]).PATH).toBe("/node-bin:/a:/b");
    expect(withFrontPathDirs({ PATH: "/a:/b" }, [], ["/shims"]).PATH).toBe("/a:/b");
  });

  it("with no trusted node at all, the script is refused with one fixed path-free sentence", () => {
    const root = scratch();
    const planted = plantInterpreterCase(root, "pnpm", "env");
    const refused = resolveGuardedToolAmong("pnpm", [path.join(planted.goodDir, "pnpm")], planted.evilDir, scratchTrust(root));
    expect(refused).toMatchObject({ ok: false, missing: false });
    const reason = refused.ok ? "" : refused.reason;
    expect(reason).toMatch(/^pnpm is a script that needs node, which cannot be trusted: node can be changed by its group or by other users/);
    expect(reason).not.toContain(root);
  });

  it("an absolute interpreter is judged as a path: a trusted one passes, a group-writable one refuses the script", () => {
    const root = scratch();
    const planted = plantInterpreterCase(root, "pnpm", "absolute");
    const trust = scratchTrust(root);
    expect(resolveGuardedToolAmong("pnpm", [path.join(planted.goodDir, "pnpm")], planted.searchPath, trust)).toMatchObject({ ok: true });
    const evilScript = plantTool(path.join(root, "evil-abs"), "pnpm", `#!${path.join(planted.evilDir, "node")}\n`);
    const refused = resolveGuardedToolAmong("pnpm", [evilScript], planted.searchPath, trust);
    expect(refused).toMatchObject({ ok: false });
    expect(refused.ok ? "" : refused.reason).not.toContain(root);
  });

  it("a native program (no first line) needs nothing; `env` options other than -S are refused; a relative interpreter is refused", () => {
    const root = scratch();
    const trust = scratchTrust(root);
    const native = path.join(root, "native");
    writeFileSync(native, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]));
    expect(trustedInterpreters("claude", native, "", trust)).toEqual({ ok: true, frontDirs: [] });
    const dir = path.join(root, "good");
    plantTool(dir, "node");
    const dashS = plantTool(path.join(root, "s"), "t", "#!/usr/bin/env -S node --no-warnings\n");
    expect(trustedInterpreters("t", dashS, dir, trust)).toEqual({ ok: true, frontDirs: [realpathSync(dir)] });
    const withU = plantTool(path.join(root, "u"), "t", "#!/usr/bin/env -u PATH node\n");
    expect(trustedInterpreters("t", withU, dir, trust).ok).toBe(false);
    const relative = plantTool(path.join(root, "r"), "t", "#!node\n");
    expect(trustedInterpreters("t", relative, dir, trust).ok).toBe(false);
  });

  it("an interpreter that is itself a script is followed (a wrapper), and a chain that is too long is refused", () => {
    const root = scratch();
    const trust = scratchTrust(root);
    const dir = closedDir(path.join(root, "bin"));
    plantTool(dir, "sh2", "#!/bin/sh\n");
    plantTool(dir, "node", "#!/usr/bin/env sh2\n");
    const script = plantTool(path.join(root, "s"), "t", "#!/usr/bin/env node\n");
    expect(trustedInterpreters("t", script, dir, trust)).toEqual({ ok: true, frontDirs: [realpathSync(dir), realpathSync(dir)] });
    const hops = closedDir(path.join(root, "hops"));
    for (const [from, to] of [["a", "b"], ["b", "c"], ["c", "d"], ["d", "e"]]) plantTool(hops, from!, `#!/usr/bin/env ${to}\n`);
    plantTool(hops, "e", "#!/bin/sh\n");
    expect(trustedInterpreters("t", plantTool(path.join(root, "t"), "t", "#!/usr/bin/env a\n"), hops, trust).ok).toBe(false);
  });
});

describe("the Nix store under the user-owned rule", () => {
  const store = ["", "nix", "store"].join("/");
  const real = `${store}/abc-pnpm/bin/pnpm`;
  type Facts = { uid: number; mode: number };
  const world = (table: Record<string, Facts>): CloserPythonIo => ({
    realPath: (t) => (t.endsWith("/pnpm") ? real : t),
    head: () => undefined,
    stat: (t) => table[t] ?? (t === real ? { uid: 0, mode: 0o100555 } : { uid: 0, mode: 0o040755 }),
  });
  const multi = { [store]: { uid: 0, mode: 0o041775 }, "/home/alice": { uid: 1000, mode: 0o040755 }, "/home/alice/.nix-profile/bin": { uid: 1000, mode: 0o040755 } };
  const found = "/home/alice/.nix-profile/bin/pnpm";

  it("a program in the multi-user store reached through the login's own profile is accepted here, though the root-only rule refuses it", () => {
    expect(resolveUserOwnedToolAmong("pnpm", [found], { io: world(multi), uid: 1000 })).toMatchObject({ ok: true });
    expect(judgeTrustedTool(found, world(multi), "file")).toEqual({ ok: false, why: "store" });
  });

  it("a store that is not the multi-user one is still refused: group-writable by others, or a program the store let another login own", () => {
    expect(resolveUserOwnedToolAmong("pnpm", [found], { io: world({ ...multi, [store]: { uid: 0, mode: 0o041777 } }), uid: 1000 }).ok).toBe(false);
    expect(resolveUserOwnedToolAmong("pnpm", [found], { io: world({ ...multi, [real]: { uid: 4242, mode: 0o100555 } }), uid: 1000 }).ok).toBe(false);
    expect(resolveUserOwnedToolAmong("pnpm", [found], { io: world({ ...multi, "/home/alice/.nix-profile/bin": { uid: 4242, mode: 0o040755 } }), uid: 1000 }).ok).toBe(false);
  });

  it("a single-user store (everything the login's own) is accepted", () => {
    const single = { ...multi, [store]: { uid: 1000, mode: 0o040755 }, [real]: { uid: 1000, mode: 0o100555 } };
    expect(resolveUserOwnedToolAmong("pnpm", [found], { io: world(single), uid: 1000 })).toMatchObject({ ok: true });
  });
});

describe("which host-side starts are guarded and which are inside the sandbox (plain lookup, documented)", () => {
  const read = (rel: string): string => readFileSync(path.join(PACKAGE_DIR, "src", rel), "utf8");
  // Run by the runner on the host, outside any sandbox, as the login user.
  const HOST_SIDE: Array<[string, string]> = [
    ["daemon/depsInstall.ts", "resolveGuardedToolAmong("],
    ["daemon/lockfileSync.ts", "resolveGuardedToolAmong("],
    ["sandbox/serviceProbe.ts", "resolveUserOwnedToolAmong("],
    ["engines/claude/pin.ts", "resolveGuardedToolAmong("],
    ["engines/claude/locateHost.ts", "trustedClaudeAmong("],
    ["../bin/fx-runner.mjs", "const guardedSpawn = interpreterGuardedSpawn(spawn);"],
    ["../bin/fx-runner.mjs", "createClaudeKit(guardedSpawn,"],
    ["../bin/fx-runner.mjs", "const child = guardedSpawn(spec.file"],
    ["../bin/fx-runner.mjs", "trustedStart: (claude, needsScript) => trustedLoginStart("],
    ["engines/claude/engine.ts", "trustedInterpreters("],
    ["daemon/claudeLoginTrust.ts", "resolveGuardedToolAmong("],
    ["commands/engineHost.ts", "trustedInterpreters("],
  ];

  it.each(HOST_SIDE)("%s starts nothing found by a plain lookup: no first-on-PATH helper, and the rule is applied", (rel, marker) => {
    const text = read(rel);
    expect(text).toContain(marker);
    expect(text).not.toMatch(/\bfindTool\(/);
    expect(text).not.toMatch(/\bfindNix\(/);
  });

  it("the Claude lookups consult the rule before anything is returned, and no lookup is left that resolves a link and returns it unjudged", () => {
    expect(read("engines/claude/pin.ts")).not.toMatch(/return real;/);
    expect(read("engines/claude/locateHost.ts")).not.toMatch(/runnableReal|return real\b/);
  });

  it("nix (inside the dev-shell view) and the toolchain list (names a PATH inside the job sandbox, starts nothing) keep the plain lookup, and say so", () => {
    expect(read("daemon/nixShell.ts")).toMatch(/Deliberately a plain lookup[\s\S]*INSIDE the dev-shell view/);
    expect(read("sandbox/toolchain.ts")).toMatch(/Deliberately a plain lookup[\s\S]*INSIDE the job sandbox/);
  });
});

describe("the dev-shell view's git: root-only outside the Nix store, and a store git through the login's own profile links (the view binds the directory a non-store git sits in and puts it on the view's PATH)", () => {
  type Facts = { uid: number; mode: number };
  const LOGIN: LoginFacts = { uid: 1000, privateGid: undefined };
  const store = ["", "nix", "store"].join("/");
  const storeGit = `${store}/abc-git/bin/git`;
  const dirWith = (names: readonly string[], ...under: string[]): string => {
    const dir = path.join(scratch(), ...under);
    mkdirSync(dir, { recursive: true });
    for (const name of names) writeFileSync(path.join(dir, name), "#!/bin/sh\n", { mode: 0o755 });
    return dir;
  };
  const withFacts = (stat: (target: string) => Facts | undefined) =>
    trustIo({ testOnlyRealPath: (target) => target, testOnlySkipLinkWalk: true, stat: (target) => stat(target) ?? { uid: 0, mode: 0o100755 } });
  const ownedBy = (dir: string) => (target: string): Facts | undefined => (target === dir || target.startsWith(`${dir}/`) ? { uid: 1000, mode: 0o100755 } : undefined);
  /** The real file of every `git` is the store's; the file and the store are root's (the store directory is sticky), every other directory is `dirs`' answer or root's. */
  const storeIo = (dirs: (target: string) => Facts | undefined = () => undefined) => {
    const stat = (target: string): Facts => (target === store ? { uid: 0, mode: 0o041775 } : target === storeGit ? { uid: 0, mode: 0o100555 } : (dirs(target) ?? { uid: 0, mode: 0o040755 }));
    return trustIo({ testOnlyRealPath: (target) => (path.basename(target) === "git" ? storeGit : target), testOnlySkipLinkWalk: true, stat });
  };

  it("a user-owned git earlier on the path is skipped and the trusted one later is used", () => {
    const planted = dirWith(["git"]);
    const trusted = dirWith(["git"]);
    const search = [planted, trusted].join(path.delimiter);
    expect(findTrustedGit(search, withFacts(ownedBy(planted)), LOGIN)).toEqual({ ok: true, git: path.join(trusted, "git") });
    const tools = nixShellTools(search, withFacts(ownedBy(planted)), LOGIN);
    expect(tools.gitBin).toBe(path.join(trusted, "git"));
    expect(tools.gitRefusal).toBeUndefined();
  });

  it("a git in a directory others can write is refused as well", () => {
    const open = dirWith(["git"]);
    const stat = (target: string): Facts | undefined => (target === open ? { uid: 0, mode: 0o040777 } : undefined);
    expect(findTrustedGit(open, withFacts(stat), LOGIN)).toMatchObject({ ok: false, missing: false, reason: "git sits in a directory that is not owned by root or that other users can change: install the system package for it" });
  });

  it("a non-store git the login owns is refused (its directory would be bound into the view), even in a directory only the login can write", () => {
    const planted = dirWith(["git"], ".local", "bin");
    const stat = (target: string): Facts | undefined => (target === planted || target.startsWith(`${planted}/`) ? { uid: 1000, mode: target === planted ? 0o040755 : 0o100755 } : undefined);
    expect(findTrustedGit(planted, withFacts(stat), LOGIN)).toEqual({ ok: false, missing: false, reason: "git is not owned by root: install the system package for it" });
  });

  it("when the only git is user-owned, with nix and bwrap usable, there is no git for the view and one path-free sentence says why", () => {
    const planted = dirWith(["git"]);
    const system = dirWith(["bwrap", "nix"]);
    const tools = nixShellTools([system, planted].join(path.delimiter), withFacts(ownedBy(planted)), LOGIN);
    expect(tools.bwrapBin).toBe(path.join(system, "bwrap"));
    expect(tools.gitBin).toBeUndefined();
    expect(tools.gitRefusal).toBe("fx-runner: dev shells run without git: git is not owned by root: install the system package for it");
    expect(tools.gitRefusal).not.toContain(planted);
  });

  it("no git at all is not a refusal (nothing was refused)", () => {
    expect(nixShellTools(dirWith([]), withFacts(() => undefined), LOGIN).gitRefusal).toBeUndefined();
  });

  it("no refusal line when there is no nix, or no usable bwrap: dev shells cannot run anyway", () => {
    const planted = dirWith(["git"]);
    const noNix = dirWith(["bwrap"]);
    expect(nixShellTools([noNix, planted].join(path.delimiter), withFacts(ownedBy(planted)), LOGIN).gitRefusal).toBeUndefined();
    const noBwrap = dirWith(["nix"]);
    expect(nixShellTools([noBwrap, planted].join(path.delimiter), withFacts(ownedBy(planted)), LOGIN).gitRefusal).toBeUndefined();
    const plantedBwrap = dirWith(["bwrap", "nix", "git"]);
    expect(nixShellTools(plantedBwrap, withFacts(ownedBy(plantedBwrap)), LOGIN).gitRefusal).toBeUndefined();
  });

  it("a root-owned store git reached through the system profile is accepted", () => {
    const profile = dirWith(["git"]);
    const io = trustIo({ ...storeIoDeps(), trustedStoreDirs: [profile], readHead: () => Buffer.from("#!/bi") });
    expect(findTrustedGit(profile, io, LOGIN)).toEqual({ ok: true, git: path.join(profile, "git") });
  });

  // Each way a login's own profile reaches a store git: a system-built per-user profile (root's), the login's own profile links (the login's), and a dev shell's store path on PATH.
  it.each([
    ["/etc/profiles/per-user/<login>/bin (root-managed)", ["etc", "profiles", "per-user", "jp", "bin"], 0],
    ["~/.nix-profile/bin", ["home", "jp", ".nix-profile", "bin"], 1000],
    ["home-manager's profile (~/.local/state/nix/profiles/profile-3-link/bin)", ["home", "jp", ".local", "state", "nix", "profiles", "profile-3-link", "bin"], 1000],
    ["a dev shell's store path on PATH", ["nix-shell-env", "bin"], 0],
  ])("a store git reached through %s is accepted", (_name, under, uid) => {
    const dir = dirWith(["git"], ...under);
    const io = storeIo((target) => (target === dir ? { uid, mode: 0o040755 } : undefined));
    expect(findTrustedGit(dir, io, LOGIN)).toEqual({ ok: true, git: path.join(dir, "git") });
    const system = dirWith(["bwrap", "nix"]);
    const tools = nixShellTools([system, dir].join(path.delimiter), io, LOGIN);
    expect(tools.gitBin).toBe(path.join(dir, "git"));
    expect(tools.gitRefusal).toBeUndefined();
  });

  it("a store git through a link directory others can write, or another user owns, is refused", () => {
    const open = dirWith(["git"], "home", "jp", ".nix-profile", "bin");
    expect(findTrustedGit(open, storeIo((target) => (target === open ? { uid: 1000, mode: 0o040777 } : undefined)), LOGIN)).toMatchObject({ ok: false, missing: false });
    const grouped = dirWith(["git"], "home", "jp", "group", "bin");
    expect(findTrustedGit(grouped, storeIo((target) => (target === grouped ? { uid: 1000, mode: 0o040775 } : undefined)), LOGIN)).toMatchObject({ ok: false, missing: false });
    const foreign = dirWith(["git"], "home", "other", ".nix-profile", "bin");
    expect(findTrustedGit(foreign, storeIo((target) => (target === foreign ? { uid: 4242, mode: 0o040755 } : undefined)), LOGIN)).toMatchObject({ ok: false, missing: false });
    const above = dirWith(["git"], "home", "jp", "wide", "bin");
    const wide = path.dirname(above);
    expect(findTrustedGit(above, storeIo((target) => (target === wide ? { uid: 0, mode: 0o040777 } : undefined)), LOGIN)).toMatchObject({ ok: false, missing: false });
  });

  function storeIoDeps() {
    const stat = (target: string): Facts => (target === store ? { uid: 0, mode: 0o041775 } : target === storeGit ? { uid: 0, mode: 0o100555 } : { uid: 0, mode: 0o040755 });
    return { testOnlyRealPath: (target: string) => (path.basename(target) === "git" ? storeGit : target), testOnlySkipLinkWalk: true as const, stat };
  }
});
