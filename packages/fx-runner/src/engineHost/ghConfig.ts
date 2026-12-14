import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";

/**
 * D#587 bug 101: `gh` in an engine session must be signed in whatever PATH the engine's own shell commands set. The gh shim (`ghShim.ts`) works only while it is first on the PATH, and a session that
 * resumes an old conversation runs `export PATH=/usr/local/bin:/usr/bin:/bin; gh ...`, which reaches the plain `gh` with no login. gh's own config directory does not depend on the PATH: every `gh` reads
 * `$GH_CONFIG_DIR/hosts.yml`, so the session gets a config directory of its own holding the repository token, and `GH_CONFIG_DIR` names it in the host's environment (an environment value, unlike PATH, that
 * the engine's habit leaves alone). The token stays in a file (never an environment value or an argument), and the file is written by whoever writes the token file, at the same moment:
 *  - the standard tier: the runner, next to `repo-token` in the session's tmpfs token directory, which the sandbox shows read-only (`standardTier.ts`, through `writeTokenFile`);
 *  - the microVM tier: the guest's supervisor, at every `token_put github` (`guestSession.ts`, through `writeGhHosts`).
 * The directory is always `<token file>.gh` (`ghConfigDirOf`), so the supervisor names the same place on both tiers without being told. What is written is gh's own format (checked against gh 2.101: a
 * `github.com` entry with `oauth_token`; read from a read-only directory, with no `config.yml`, gh writes nothing and migrates nothing). Only a token of GitHub's own alphabet is written as one (letters,
 * digits, `_`, `.` and `-`: `ghs_` and `github_pat_` tokens use `_`, and the newer, longer installation tokens carry `.` and `-` as well, seen live at 390 bytes, bug 103), and it is written as a YAML
 * double-quoted scalar, so no byte of it can change the YAML (not a leading `-`, not a `.`); anything else, and an empty token, makes an empty `hosts.yml`: gh then has no login, exactly as with no file.
 * `"` and `\` are outside the alphabet, so the quoted scalar needs no escapes. The other two token checks (the channel's `token_put`: printable ASCII; the gh shim: reads the file as it is) already accept this alphabet.
 */
export const GH_CONFIG_SUFFIX = ".gh";
export const GH_HOSTS_FILE = "hosts.yml";
const TOKEN_MAX = 4096;
/** Letters, digits, `_`, `.` and `-`, byte by byte (the token is never made into a string to be checked). */
const inAlphabet = (byte: number): boolean => (byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a) || byte === 0x5f || byte === 0x2e || byte === 0x2d;

/** The session's gh config directory: beside the token file, on the same tmpfs, in a directory of its own. */
export const ghConfigDirOf = (repoTokenFile: string): string => `${repoTokenFile}${GH_CONFIG_SUFFIX}`;

/**
 * The bytes of `hosts.yml` for this token, built without making a string of it (the caller zeroes the buffer after the write). Empty when the token is empty or not of GitHub's alphabet.
 * Leading and trailing whitespace (a token file with a newline) is not part of the token.
 */
export function ghHostsYaml(token: Buffer): Buffer {
  let start = 0;
  let end = token.length;
  const space = (byte: number | undefined): boolean => byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
  while (start < end && space(token[start])) start++;
  while (end > start && space(token[end - 1])) end--;
  const core = token.subarray(start, end);
  if (core.length === 0 || core.length > TOKEN_MAX || !core.every(inAlphabet)) return Buffer.alloc(0);
  return Buffer.concat([Buffer.from('github.com:\n    oauth_token: "'), core, Buffer.from('"\n    git_protocol: https\n')]);
}

/** Every byte, or an error: half a file must never be renamed into place. */
function writeWhole(fd: number, data: Buffer): void {
  for (let done = 0; done < data.length; ) {
    const n = writeSync(fd, data, done, data.length - done);
    if (n <= 0) throw new Error("short_write");
    done += n;
  }
}

/** Zeroes a file in place (opened without following a link) and removes the name; a missing name is the wanted state. */
export function wipeNoFollow(file: string): void {
  let fd = -1;
  try {
    fd = openSync(file, constants.O_WRONLY | constants.O_NOFOLLOW);
    const size = fstatSync(fd).size;
    if (size > 0) writeSync(fd, Buffer.alloc(size));
  } catch {
    // fx-swallow-ok: no file (or a link, which is never opened) holds nothing of ours; the unlink below removes whatever name is there
  } finally {
    if (fd !== -1) closeSync(fd);
  }
  try {
    unlinkSync(file);
  } catch {
    // fx-swallow-ok: no file is the wanted state
  }
}

/** The config directory as this user's own 0700 directory: a link, a file or a directory with another mode at the name is removed (never followed) and made again. One that cannot be made so is an error. */
function ownConfigDir(dir: string, uid: number): void {
  const fits = (): boolean => {
    try {
      const info = lstatSync(dir);
      return info.isDirectory() && info.uid === uid && (info.mode & 0o077) === 0;
    } catch {
      // fx-swallow-ok: no directory is not a fitting one; it is made below
      return false;
    }
  };
  if (fits()) return;
  rmSync(dir, { recursive: true, force: true }); // removes a link itself, never what it points at
  mkdirSync(dir, { mode: 0o700 });
  if (!fits()) throw new Error("gh_config_dir_unusable");
}

/**
 * The microVM tier's writer: `<dir>/hosts.yml` replaced whole with `ghHostsYaml(token)` (a fresh file created exclusively and never followed, 0600, then renamed over the name, so gh reads the old file
 * or the new one, and a link planted at the name is replaced, never written through). Whatever fails after the new file exists removes it again. The YAML buffer is zeroed before this returns.
 */
export function writeGhHosts(dir: string, token: Buffer, uid: number): void {
  ownConfigDir(dir, uid);
  const file = path.join(dir, GH_HOSTS_FILE);
  const temp = `${file}.new`;
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
  const yaml = ghHostsYaml(token);
  try {
    let fd: number;
    try {
      fd = openSync(temp, flags, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      wipeNoFollow(temp); // a name left by a crash, or planted: removed without being followed, then the exclusive create once more
      fd = openSync(temp, flags, 0o600);
    }
    let done = false;
    try {
      try {
        writeWhole(fd, yaml);
      } finally {
        closeSync(fd);
      }
      renameSync(temp, file);
      done = true;
    } finally {
      if (!done) wipeNoFollow(temp);
    }
  } finally {
    yaml.fill(0);
  }
}

/** The microVM tier's stop: the file's bytes zeroed and the names removed (the directory stays, empty). */
export function wipeGhHosts(dir: string): void {
  wipeNoFollow(path.join(dir, GH_HOSTS_FILE));
  wipeNoFollow(path.join(dir, `${GH_HOSTS_FILE}.new`));
}
