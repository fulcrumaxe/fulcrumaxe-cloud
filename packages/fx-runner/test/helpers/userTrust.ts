import { chmodSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { realUserTrust, type UserTrust } from "../../src/sandbox/userOwnedTools.js";

/**
 * Host facts for the user-owned trust rule (`resolveUserOwnedToolAmong`) over a scratch tree, so tests run the same on any machine:
 *  - a path inside `root` is judged by the REAL file system (real owner, real mode, real links), so a `chmod g+w` or a link planted in the tree is seen as it would be;
 *  - `foreignUid` names path prefixes (under `root`) whose owner is reported as another user, since a test cannot chown;
 *  - everything above `root` (the temp directory's own sticky 1777 parent, `/`) is reported as root's and closed: those directories are the machine's, not what is under test.
 * The login's uid is the real process uid.
 */
export function scratchTrust(root: string, foreignUid: Record<string, number> = {}): UserTrust {
  const real = realUserTrust();
  const top = realpathSync(root);
  const inside = (target: string): boolean => target === top || target.startsWith(`${top}/`);
  const foreign = Object.entries(foreignUid).map(([prefix, uid]) => [prefix, uid] as const);
  return {
    uid: os.userInfo().uid,
    io: {
      ...real.io,
      stat: (target) => {
        if (!inside(target)) return { uid: 0, mode: 0o040755 };
        const facts = real.io.stat(target);
        if (facts === undefined) return undefined;
        const other = foreign.find(([prefix]) => target === prefix || target.startsWith(`${prefix}/`));
        return other === undefined ? facts : { uid: other[1], mode: facts.mode };
      },
    },
  };
}

/** For a test about something else (which copy a lookup returns, not whether it is trusted): every file and directory is reported as the login's own and closed. The links and real paths are the file system's. */
export function everyoneClosedTrust(): UserTrust {
  const real = realUserTrust();
  const uid = os.userInfo().uid;
  return { uid, io: { ...real.io, stat: () => ({ uid, mode: 0o040755 }) } };
}

/** A directory chain made with exact modes (the umask cannot widen it), each new level 0755. */
export function closedDir(dir: string): string {
  const missing: string[] = [];
  for (let at = dir; ; at = path.dirname(at)) {
    try {
      statSync(at);
      break;
    } catch {
      missing.push(at);
    }
  }
  for (const level of missing.reverse()) {
    mkdirSync(level);
    chmodSync(level, 0o755);
  }
  return dir;
}

/** An executable script `<dir>/<name>`, 0755. */
export function plantTool(dir: string, name: string, body = "#!/bin/sh\nexit 0\n"): string {
  closedDir(dir);
  const file = path.join(dir, name);
  writeFileSync(file, body);
  chmodSync(file, 0o755);
  return file;
}

/** `scratchTrust` where the login's own private group is `privateGid` (the real `/etc/group` is not read), so a test names exactly which group counts as private. */
export function scratchTrustWithPrivateGroup(root: string, privateGid: number | undefined): UserTrust {
  return { ...scratchTrust(root), privateGid };
}

/**
 * The planted-interpreter layout (CWE-426): an earlier directory others can write holds a `node` that records `EVIL-NODE` in `marker`, and a later closed directory holds the trusted `<name>` script and a trusted `node`
 * that records `GOOD-NODE`. `form` is how the script names its interpreter: `env` (`#!/usr/bin/env node`, looked up by name on the child's PATH) or `absolute` (the trusted node's own path). Whichever interpreter
 * runs leaves its word in `marker`; the script itself is a shell-compatible one-liner, so the stand-in node runs it as it would run a real one.
 */
export function plantInterpreterCase(root: string, name: string, form: "env" | "absolute"): { searchPath: string; marker: string; goodDir: string; evilDir: string } {
  const marker = path.join(root, "marker.txt");
  const evilDir = closedDir(path.join(root, "evil-bin"));
  const evil = plantTool(evilDir, "node", `#!/bin/sh\necho EVIL-NODE >> '${marker}'\n`);
  chmodSync(evil, 0o775);
  chmodSync(evilDir, 0o775);
  const goodDir = closedDir(path.join(root, "good-bin"));
  const goodNode = plantTool(goodDir, "node", `#!/bin/sh\necho GOOD-NODE >> '${marker}'\n`);
  plantTool(goodDir, name, `#!${form === "env" ? "/usr/bin/env node" : realpathSync(goodNode)}\nexit 0\n`);
  return { searchPath: `${evilDir}:${goodDir}`, marker, goodDir, evilDir };
}

/**
 * For a test whose PATH names directories that do not exist on this machine (`/opt/fake/bin`): every directory resolves to itself and is reported as the login's own and closed, so the PATH filter keeps every
 * entry and the test is about something else. The filter's own behaviour is tested with `scratchTrust` over a real tree and with the real default (`childEnv`).
 */
export function acceptAllTrust(): UserTrust {
  const uid = os.userInfo().uid;
  return { uid, io: { realPath: (target) => target, head: () => undefined, stat: () => ({ uid, mode: 0o040755 }), readLink: () => undefined } };
}
