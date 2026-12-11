/**
 * Self-heal for one fault: an engine file the runner itself (or a git it started) left group-writable under a umask of 002, which is the Ubuntu user-manager default.
 * The reader refuses group- and other-writable files (`openPlain(..., 0o022, ...)`), so an engine update under that umask used to lock the runner out of the engine.
 *
 * The runner clears the group-write bit only when every one of these holds, judged on the open handle (no path is trusted twice): a regular file, no link followed, owned by the
 * runner's uid, not writable by others, a single name (no other hard link), and its group is the runner user's own PRIVATE group: the primary group of that uid's account, listed in the
 * group database with no member besides this user, no other account has it as its primary group, and the group's NAME equals the user's name (the user-private-group convention: a shared primary group such as `users` is refused, and an account only NSS knows cannot hide in a group that bears this user's own name). Anything else, including a group database that cannot be read, is refused as before.
 */
import { closeSync, constants, fchmodSync, fstatSync, openSync, readFileSync } from "node:fs";

/** What the healer asks of the machine. The default reads `/etc/group` and `/etc/passwd`; tests give their own. */
export interface HealOps {
  /** The primary group id of the account with this uid, or null when the account database does not list it. */
  primaryGidOf: (uid: number) => number | null;
  /** Every account name that is a listed member of the group, or null when the group is not in the database (or the database cannot be read). */
  membersOf: (gid: number) => string[] | null;
  /** The account names whose primary group is `gid`, or null when the account database cannot be read. */
  primaryUsersOf: (gid: number) => string[] | null;
  /** The account name for this uid, or null when unknown. */
  userNameOf: (uid: number) => string | null;
  /** The name of the group with this id, or null when the group database does not list it. */
  groupNameOf: (gid: number) => string | null;
}

function lines(file: string): string[] | null {
  try {
    return readFileSync(file, "utf8").split("\n");
  } catch {
    // fx-swallow-ok: a database that cannot be read means the group cannot be shown to be private, so the fault stays a refusal
    return null;
  }
}

function passwdEntry(uid: number): string[] | null {
  const all = lines("/etc/passwd");
  if (all === null) return null;
  for (const line of all) {
    const parts = line.split(":");
    if (parts[2] === String(uid) && parts[0]) return parts;
  }
  return null;
}

export const REAL_HEAL_OPS: HealOps = {
  primaryGidOf: (uid) => {
    const gid = Number(passwdEntry(uid)?.[3]);
    return Number.isSafeInteger(gid) ? gid : null;
  },
  membersOf: (gid) => {
    const all = lines("/etc/group");
    if (all === null) return null;
    for (const line of all) {
      const [, , id, members = ""] = line.split(":");
      if (id === String(gid)) return members.split(",").filter((m) => m !== "");
    }
    return null;
  },
  primaryUsersOf: (gid) => {
    const all = lines("/etc/passwd");
    if (all === null) return null;
    return all.flatMap((line) => {
      const [name, , , primary] = line.split(":");
      return name !== undefined && name !== "" && primary === String(gid) ? [name] : [];
    });
  },
  userNameOf: (uid) => passwdEntry(uid)?.[0] ?? null,
  groupNameOf: (gid) => {
    const all = lines("/etc/group");
    if (all === null) return null;
    for (const line of all) {
      const [name, , id] = line.split(":");
      if (id === String(gid) && name) return name;
    }
    return null;
  },
};

/** True when the group is the runner user's own, and nobody else is in it. */
export function isPrivateGroup(gid: number, uid: number, ops: HealOps): boolean {
  if (ops.primaryGidOf(uid) !== gid) return false;
  const me = ops.userNameOf(uid);
  const members = ops.membersOf(gid);
  const primary = ops.primaryUsersOf(gid);
  if (me === null || members === null || primary === null) return false;
  if (ops.groupNameOf(gid) !== me) return false;
  return members.every((m) => m === me) && primary.every((p) => p === me);
}

/**
 * Clears group-write on `file` when the fault is exactly that. Returns true when it changed the file, false when it did not (nothing is thrown, nothing is changed on a no).
 * `uid` must be given: with no uid there is no owner to compare.
 */
export function healGroupWrite(file: string, uid: number | undefined, ops: HealOps = REAL_HEAL_OPS): boolean {
  if (uid === undefined) return false;
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    // fx-swallow-ok: a link or an unreadable file is not this fault; the caller refuses it as before
    return false;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1) return false;
    if ((stat.mode & 0o002) !== 0 || (stat.mode & 0o020) === 0) return false;
    if (!isPrivateGroup(stat.gid, uid, ops)) return false;
    fchmodSync(fd, stat.mode & 0o7755);
    return true;
  } catch {
    // fx-swallow-ok: a chmod that fails leaves the file as it was, and the caller refuses it
    return false;
  } finally {
    closeSync(fd);
  }
}
