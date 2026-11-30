/**
 * D#845 ON-18b: the standard tier's repository-token file, `$XDG_RUNTIME_DIR/fx-engine-session/<session>/repo-token`. The runner is its only writer, and the engine reads it through a read-only view of the directory.
 * Every write goes to a fresh file of the same directory (created with `O_EXCL | O_NOFOLLOW`, mode 0600, so a planted link or file is refused rather than followed or reused) and is renamed over the real name,
 * so a reader sees the old content or the new one, never half a token. Before it writes, the directory and its parent must be real directories (never links) owned by the runner's user with no group or other
 * access; a target that is not a plain file (a link) is refused, never replaced. Nothing in an error or a name carries any of the content.
 */
import { randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, lstatSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";

export class TokenFileRefused extends Error {
  constructor() {
    super("token_file_refused");
    this.name = "TokenFileRefused";
  }
}

const refuse = (): never => {
  throw new TokenFileRefused();
};

function ownDir(dir: string, uid: number): void {
  let info;
  try {
    info = lstatSync(dir);
  } catch {
    // fx-swallow-ok: a directory that cannot be looked at is refused, with the one word
    return refuse();
  }
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0) refuse();
}

/** Replaces `file` with `content` (0600, atomically). `uid` is the runner's user. */
export function writeTokenFile(file: string, content: Buffer, uid: number): void {
  const dir = path.dirname(file);
  ownDir(path.dirname(dir), uid);
  ownDir(dir, uid);
  try {
    if (!lstatSync(file).isFile()) refuse(); // a link or anything else at the name is never replaced
  } catch (error) {
    if (error instanceof TokenFileRefused) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") refuse();
  }
  const temp = path.join(dir, `.repo-token.${randomBytes(8).toString("hex")}`);
  let made = false;
  try {
    const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    made = true;
    try {
      fchmodSync(fd, 0o600); // the umask never widens it, and a mode that differs is made right
      for (let done = 0; done < content.length; ) done += writeSync(fd, content, done);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, file);
    made = false;
  } catch {
    // fx-swallow-ok: the one word below is the whole failure
    refuse();
  } finally {
    if (made) {
      try {
        unlinkSync(temp);
      } catch {
        // fx-swallow-ok: a temp file that is not there needs no removal
      }
    }
  }
}
