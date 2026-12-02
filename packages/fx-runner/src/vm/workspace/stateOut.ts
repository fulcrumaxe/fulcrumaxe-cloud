/**
 * D#845 MC-9b2: the engine's state directory, as one tar, out of a guest and into another (the move's "bring the team's memory along").
 *
 * OUT (`pullStateTar`). Everything the guest says is untrusted, so the size is held three times as `pullBundle` holds it (the guest names the size before a byte is sent, the reader stops the command when more than that
 * has arrived, the decoded length must equal what was named), and the tar is parsed again on the host (`checkStateTar`): only plain files and directories, nothing that could leave the directory, no credential-shaped
 * file name. The guest's own scripts refuse a directory that holds a link, a FIFO, a socket or a device BEFORE a tar is made, and the tar is uncompressed (no decompression bomb: the cap is one number). The host holds the
 * bytes in memory and never writes them to its own disk. The guest's tar file is removed again whether the pull worked or not, so a snapshot never keeps a copy.
 * THE GUEST'S BYTES GO NOWHERE. The host's reader and the tar that unpacks the archive can read the same bytes differently (GNU tar obeys a pax `size` the reader refuses, and a guest controls every byte it sends), so what is
 * parsed is never what is forwarded: `canonicalStateTar` writes a new archive from the parsed entries (files and directories, headers written here), and only that archive is hashed, uploaded and sent.
 * IN (`sendStateTar`). The tar is parsed again and rebuilt, so only plain entries are sent; the guest empties the directory, makes it 0700 and unpacks as its own agent user (`--no-same-owner`), then refuses the
 * result (and empties the directory again) when anything in it is not a plain file or directory.
 * No script is spliced: the directory, the stage and every pattern are separate arguments.
 */
import path from "node:path";
import { STATE_CARRY_MAX_BYTES, hasHighConfidenceSecret } from "@fulcrumaxe/runner-protocol";
import type { SdkSandbox } from "../sandboxd/sdkSlice.js";
import { DEFAULT_GUEST_PATHS, runInGuest } from "./guestWorkspace.js";
import { ArchiveRefused, buildCanonicalTar, readTar, type TarEntry } from "./tar.js";

export const STATE_MAX_ENTRIES = 20_000;
/** File names that are never carried, whatever directory they are in (the guest's tar skips them; a tar that holds one is refused). The state directory holds the team's notes, never a credential. */
export const STATE_CREDENTIAL_PATTERNS: readonly string[] = [".env", ".env.*", "*.pem", "*.key", "id_rsa*", "id_ed25519*", ".netrc", ".npmrc", ".credentials*", "repo-token*", "*.token", "credentials.json", ".git-credentials", "*.p12", "*.pfx", ".pgpass", "hosts.yml"];

export class StateOutError extends Error {
  constructor(readonly code: "too_large" | "link" | "export_failed") {
    super(code);
    this.name = "StateOutError";
  }
}

/** Shell glob, for the host's own look at a name (`*` and the literal characters only; the patterns above use nothing else). */
const globToTest = (pattern: string): ((name: string) => boolean) => {
  const parts = pattern.split("*");
  return (name) => {
    if (parts.length === 1) return name === pattern;
    const [head, ...rest] = parts as [string, ...string[]];
    const tail = rest.pop() as string;
    if (!name.startsWith(head) || !name.endsWith(tail) || name.length < head.length + tail.length) return false;
    let at = head.length;
    const limit = name.length - tail.length;
    for (const part of rest) {
      const found = name.indexOf(part, at);
      if (found < 0 || found + part.length > limit) return false;
      at = found + part.length;
    }
    return true;
  };
};
const CREDENTIAL_TESTS = STATE_CREDENTIAL_PATTERNS.map(globToTest);
export const isCredentialName = (base: string): boolean => CREDENTIAL_TESTS.some((test) => test(base));

/** The tar's entries after the carry's own policy: files and directories only, no credential-shaped name. A refusal is the closed `StateOutError` (a link is `link`). */
export function checkStateTar(tar: Buffer, limits: { maxEntries?: number; maxBytes?: number } = {}): TarEntry[] {
  let entries: TarEntry[];
  try {
    entries = readTar(tar, { maxEntries: limits.maxEntries ?? STATE_MAX_ENTRIES, maxTotalBytes: limits.maxBytes ?? STATE_CARRY_MAX_BYTES });
  } catch (error) {
    // fx-swallow-ok: replaced by the closed code; the archive's own words could name a path
    throw new StateOutError(error instanceof ArchiveRefused && error.code === "archive_too_large" ? "too_large" : error instanceof ArchiveRefused && error.code === "archive_link" ? "link" : "export_failed");
  }
  for (const entry of entries) {
    if (entry.kind === "symlink") throw new StateOutError("link");
    if (entry.kind !== "file" && entry.kind !== "dir") throw new StateOutError("export_failed");
    if (entry.path.split("/").some(isCredentialName)) throw new StateOutError("export_failed");
  }
  return entries;
}

/** The most bytes of one carried file the content scan reads. A secret that sits only past this point in a larger file is not seen: the scan is bounded so a big file cannot cost unbounded time. */
export const STATE_CONTENT_SCAN_BYTES = 256 * 1024;

/**
 * PH-4.1 F7: the name filter misses a token written under a name no pattern lists (`auth.json`, `session.sqlite`, `oauth-token`), so the contents of every
 * carried file are scanned too (the first `STATE_CONTENT_SCAN_BYTES`, in windows, with the shared redaction shapes that are secrets by their own form: prefixed tokens, JWT, PEM key, URL userinfo, postgres URI) and a file that holds one
 * is dropped from the carry. Notes that merely mention a password or a key are kept. Only the count comes back, never a name or a value.
 */
export function dropSecretFiles(entries: readonly TarEntry[]): { entries: TarEntry[]; dropped: number } {
  const kept: TarEntry[] = [];
  let dropped = 0;
  for (const entry of entries) {
    if (entry.kind === "file" && entry.data !== undefined) {
      const text = entry.data.subarray(0, STATE_CONTENT_SCAN_BYTES).toString("latin1");
      if (hasHighConfidenceSecret(text)) {
        dropped++;
        continue;
      }
    }
    kept.push(entry);
  }
  return { entries: kept, dropped };
}

/**
 * The archive the host sends on: `tar` parsed under the carry's own policy (`checkStateTar`), written again from those entries only (`buildCanonicalTar`), and the written archive read back and held to the same entries.
 * Rebuilding an archive this function made gives the same bytes. Any refusal is the closed `StateOutError`.
 */
export function canonicalStateTar(tar: Buffer, limits: { maxEntries?: number; maxBytes?: number; onDropped?: (count: number) => void } = {}): Buffer {
  const scrubbed = dropSecretFiles(checkStateTar(tar, limits));
  const entries = scrubbed.entries;
  if (scrubbed.dropped > 0) limits.onDropped?.(scrubbed.dropped);
  let rebuilt: Buffer;
  try {
    rebuilt = buildCanonicalTar(entries);
  } catch {
    // fx-swallow-ok: replaced by the closed code; the archive's own words could name a path
    throw new StateOutError("export_failed");
  }
  if (rebuilt.length > (limits.maxBytes ?? STATE_CARRY_MAX_BYTES)) throw new StateOutError("too_large");
  const again = checkStateTar(rebuilt, { maxEntries: limits.maxEntries, maxBytes: limits.maxBytes });
  const same = again.length === entries.length && again.every((e, i) => e.path === entries[i]?.path && e.kind === entries[i]?.kind && e.size === entries[i]?.size && (e.kind !== "file" || (e.data as Buffer).equals(entries[i]?.data as Buffer)));
  if (!same) throw new StateOutError("export_failed");
  return rebuilt;
}

/** Exit 3: no directory (or the directory is itself a link). Exit 4: something below it is not a plain file or directory. Then the file bytes and the entry count, one per line. */
const MEASURE = ["set -eu", 'D=$1', '[ -d "$D" ] && [ ! -L "$D" ] || exit 3', '[ -z "$(find "$D" ! -type f ! -type d -print -quit)" ] || exit 4', "find \"$D\" -type f -printf '%s\\n' | awk '{ s += $1 } END { print s + 0 }'", 'find "$D" | wc -l'].join("\n");
const MAKE = [
  "set -eu",
  "D=$1; S=$2; shift 2",
  'mkdir -p -m 700 -- "$S"',
  'rm -f "$S/state.tar"',
  'n=$#; i=0; while [ "$i" -lt "$n" ]; do p=$1; shift; set -- "$@" "--exclude=$p"; i=$((i + 1)); done',
  // the top-level names only, so no member is `.` or `./x` (the host's reader refuses both); a directory that is empty is a tar of nothing (two empty blocks)
  'if [ "$(find "$D" -mindepth 1 -maxdepth 1 | wc -l)" -eq 0 ]; then head -c 10240 /dev/zero >"$S/state.tar"; else find "$D" -mindepth 1 -maxdepth 1 -printf \'%f\\0\' | tar --format=ustar --numeric-owner --owner=0 --group=0 "$@" --null -C "$D" -T - -cf "$S/state.tar"; fi',
  'wc -c <"$S/state.tar"',
].join("\n");

/** A directory this module may empty or read: absolute, already normal (no `..`, no `//`), never the root and with no control character. Refused before any script runs. */
const usable = (dir: string): void => {
  if (typeof dir !== "string" || !path.posix.isAbsolute(dir) || path.posix.normalize(dir) !== dir || dir === "/" || /[\u0000-\u001f]/.test(dir)) throw new StateOutError("export_failed");
};

/** The state directory `dir` of the guest as one tar, or a `StateOutError`. */
export async function pullStateTar(guest: SdkSandbox, dir: string, options: { stage?: string; maxBytes?: number; maxEntries?: number; onDropped?: (count: number) => void } = {}): Promise<Buffer> {
  usable(dir);
  const stage = options.stage ?? DEFAULT_GUEST_PATHS.stage;
  const maxBytes = options.maxBytes ?? STATE_CARRY_MAX_BYTES;
  const maxEntries = options.maxEntries ?? STATE_MAX_ENTRIES;
  const step = (script: string, name: string, args: string[]): ReturnType<typeof runInGuest> => runInGuest(guest, { cmd: "sh", args: ["-c", script, name, ...args] }, 5 * 60_000, 64).catch(() => {
    // fx-swallow-ok: replaced by the closed code; the daemon's error text could hold a path
    throw new StateOutError("export_failed");
  });
  try {
    const measured = await step(MEASURE, "fx-state-measure", [dir]);
    if (measured.exitCode === 4) throw new StateOutError("link");
    const [total, count] = measured.stdout.trim().split("\n").map(Number) as [number, number];
    if (measured.exitCode !== 0 || !Number.isSafeInteger(total) || !Number.isSafeInteger(count) || total < 0 || count < 1) throw new StateOutError("export_failed");
    if (total > maxBytes || count > maxEntries) throw new StateOutError("too_large");
    const made = await step(MAKE, "fx-state-tar", [dir, stage, ...STATE_CREDENTIAL_PATTERNS]);
    const size = Number(made.stdout.trim());
    if (made.exitCode !== 0 || !Number.isSafeInteger(size) || size <= 0) throw new StateOutError("export_failed");
    if (size > maxBytes) throw new StateOutError("too_large");
    const ceiling = Math.ceil(size / 3) * 4 + 8;
    const parts: string[] = [];
    let have = 0;
    const sent = await runInGuest(guest, { cmd: "base64", args: ["-w0", `${stage}/state.tar`] }, 10 * 60_000, 64, (stream, text) => {
      if (stream !== "stdout") return undefined;
      have += text.length;
      if (have > ceiling) return "stop";
      parts.push(text);
      return undefined;
    }).catch(() => {
      // fx-swallow-ok: replaced by the closed code
      throw new StateOutError("export_failed");
    });
    if (sent.stopped === true || sent.exitCode !== 0 || sent.timedOut) throw new StateOutError("export_failed");
    const text = parts.join("");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text)) throw new StateOutError("export_failed");
    const bytes = Buffer.from(text, "base64");
    if (bytes.length !== size) throw new StateOutError("export_failed");
    return canonicalStateTar(bytes, { maxEntries, maxBytes, onDropped: options.onDropped });
  } finally {
    await step('rm -f "$1/state.tar"', "fx-state-clean", [stage]).catch(() => undefined); // fx-swallow-ok: a left file is overwritten by the next run; the failure that matters is already thrown
  }
}

export const UNPACK = [
  "set -eu",
  "umask 077",
  "D=$1; S=$2",
  'rm -rf -- "$D"',
  'mkdir -p -m 700 -- "$D"',
  'base64 -d "$S/state.b64" >"$S/state.tar"',
  'tar -xf "$S/state.tar" -C "$D" --no-same-owner --no-same-permissions --no-overwrite-dir',
  // defence in depth: the host sends a canonical archive, but whatever came out must be plain files and directories or nothing stays
  '[ -z "$(find "$D" ! -type f ! -type d -print -quit)" ] || { rm -rf -- "$D"; mkdir -p -m 700 -- "$D"; rm -f "$S/state.b64" "$S/state.tar"; exit 5; }',
  'rm -f "$S/state.b64" "$S/state.tar"',
].join("\n");

/** Replaces the guest's state directory `dir` with the tar. Any failure is the closed `StateOutError("export_failed")`; nothing the guest printed is kept. */
export async function sendStateTar(guest: SdkSandbox, dir: string, tar: Buffer, stage: string = DEFAULT_GUEST_PATHS.stage): Promise<void> {
  usable(dir);
  try {
    const canonical = canonicalStateTar(tar);
    const made = await runInGuest(guest, { cmd: "sh", args: ["-c", 'mkdir -p -m 700 -- "$1"', "fx-state-stage", stage] }, 60_000);
    if (made.exitCode !== 0) throw new StateOutError("export_failed");
    await guest.writeFiles([{ path: `${stage}/state.b64`, content: canonical.toString("base64"), mode: 0o600 }]);
    const ran = await runInGuest(guest, { cmd: "sh", args: ["-c", UNPACK, "fx-state-unpack", dir, stage] }, 10 * 60_000);
    if (ran.timedOut || ran.exitCode !== 0) throw new StateOutError("export_failed");
  } catch (error) {
    // fx-swallow-ok: replaced by the closed code; the daemon's error text could hold a path
    throw error instanceof StateOutError ? error : new StateOutError("export_failed");
  }
}
