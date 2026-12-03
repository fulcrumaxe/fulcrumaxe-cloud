/**
 * FU-421 S3: which engine-session disks were started by a build that drops the guest's sudo (FU-412). A RAM snapshot kept from before the drop can hold a root process that an earlier, sudo-capable session left running, and the
 * drop at the next start does not remove it. So the host keeps a record, per session VM name, of the drop version the guest was started under, in `<stateDir>/engine-session/sudo-drop-marks.json` (0600, under a 0700 directory,
 * read and written without following a link, atomically). It is stamped only after a start's drop was checked to have taken, and cleared whenever the VM is made again or ended. A resume asks `has(name)`: a name with no
 * stamp, a stamp older than `SUDO_DROP_VERSION`, and a file that is missing, malformed or not safe to read all answer false, so the snapshot is refused and the session starts fresh. Nothing in the guest is trusted for this: a
 * marker the guest could write could be written by the very process it is meant to exclude.
 */
import { readJsonNoFollow, writeJsonAtomic } from "../engineBridge/stateFiles.js";
import { OPERATE_MARK_DIR } from "./operateMark.js";

export const SUDO_DROP_VERSION = 1;
export const SUDO_DROP_MARKS_FILE = "sudo-drop-marks.json";

export interface SudoDropMarks {
  /** Records that the VM was started under the current drop version. False when the record could not be written (a later resume is then refused, the safe direction). */
  stamp(name: string): boolean;
  /** True only for a name stamped at this version or a later one. Never throws. */
  has(name: string): boolean;
  /** Forgets the name (the VM is being made again or is gone). Never throws. True when no stamp for the name remains; false when one may remain because the record could not be read or rewritten, and a start that is about to make a new disk then fails closed. */
  clear(name: string): boolean;
}

export function createSudoDropMarks(deps: { stateDir: string; uid: number }): SudoDropMarks {
  const dir = `${deps.stateDir}/${OPERATE_MARK_DIR}`;
  const read = (): Record<string, number> | undefined => {
    try {
      const value = readJsonNoFollow(dir, SUDO_DROP_MARKS_FILE, deps.uid);
      if (value === undefined) return {};
      if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
      const marks = (value as Record<string, unknown>)["marks"];
      if (typeof marks !== "object" || marks === null || Array.isArray(marks)) return undefined;
      const out: Record<string, number> = {};
      for (const [name, version] of Object.entries(marks)) if (typeof version === "number" && Number.isSafeInteger(version) && version >= 0) out[name] = version;
      return out;
    } catch {
      // fx-swallow-ok: an unreadable or unsafe record is "no stamp", which refuses a resume
      return undefined;
    }
  };
  const write = (marks: Record<string, number>): boolean => {
    try {
      writeJsonAtomic(dir, SUDO_DROP_MARKS_FILE, { marks }, deps.uid);
      return true;
    } catch {
      // fx-swallow-ok: a record that cannot be written is "no stamp", which refuses a resume
      return false;
    }
  };
  return {
    stamp(name) {
      const held = read() ?? {}; // a record that cannot be read is replaced by one that holds only this stamp
      return write({ ...held, [name]: SUDO_DROP_VERSION });
    },
    has(name) {
      const version = read()?.[name];
      return version !== undefined && version >= SUDO_DROP_VERSION;
    },
    clear(name) {
      const held = read();
      if (held !== undefined && !(name in held)) return true;
      const rest = { ...(held ?? {}) }; // a record that cannot be read is replaced by an empty one, or the clear is reported as failed
      delete rest[name];
      return write(rest);
    },
  };
}
