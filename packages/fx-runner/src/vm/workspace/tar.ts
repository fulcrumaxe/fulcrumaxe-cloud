/**
 * The one reader of the archive that carries a job's repository into a microVM (D#587 B-5b). The archive is built on the host from the runner's
 * own mirror, but it is still read here, entry by entry, before a byte of it is sent: whatever the builder was, an entry that could leave the
 * workspace in the guest never gets there.
 *
 *  - A path is relative, has no empty, `.` or `..` segment, no `.git` segment (any case), no control character (NUL and newline included) and no backslash, and is at most `MAX_PATH_BYTES`.
 *  - A symbolic link is allowed only when its target is relative and, resolved lexically from the link's own directory, stays inside the tree.
 *  - A hard link, a device, a FIFO or any other entry type is refused, as is a set-id or sticky mode.
 *  - Sizes are checked as the headers are read (entry count, one body, the total), and every header's checksum is verified.
 *  - Only plain ustar headers and the two pax records (`path`, `linkpath`) are understood. Any other pax record is REFUSED, not ignored: GNU tar obeys `size` (and the `GNU.sparse.*` keys), so a reader that
 *    skipped them would see a different archive than the tar that unpacks it. The one exception is the archive-wide `g` header's `comment` (git's commit id), which no tar acts on. GNU long-name and
 *    long-link entries (`L`, `K`) are an unknown type and refused. The ustar `prefix` field is used only for a header whose magic is `ustar\0` (an old-GNU header keeps other data there).
 * It reads a buffer the caller already holds and decides nothing about the tree: whether the archive IS the tree is `verifyTree` (the host side).
 */
import path from "node:path";

export type ArchiveRefusal = "archive_malformed" | "archive_path" | "archive_link" | "archive_type" | "archive_mode" | "archive_too_large" | "archive_mismatch";

/** A refusal is a closed code; the message never carries a path, a name or a size from the archive. */
export class ArchiveRefused extends Error {
  constructor(readonly code: ArchiveRefusal) {
    super(code);
    this.name = "ArchiveRefused";
  }
}

export const MAX_PATH_BYTES = 4096;
export const MAX_ENTRIES = 250_000;
/** The most segments a path may have. With `MAX_PATH_BYTES` it keeps every per-path walk short, whatever an archive holds. */
export const MAX_PATH_DEPTH = 256;
const BLOCK = 512;
/** The only key an archive-wide (`g`) pax header may hold: a repository export writes its commit id as `comment`. Such a `size` or `path` would apply to every later entry in GNU tar. */
const ARCHIVE_WIDE_PAX_KEYS: readonly string[] = ["comment"];
const USTAR_MAGIC = Buffer.from("ustar\0", "latin1");

export interface TarEntry {
  path: string;
  kind: "file" | "dir" | "symlink";
  mode: number;
  size: number;
  /** A symlink's target. */
  target?: string;
  /** A regular file's bytes, a view into the buffer that was read. */
  data?: Buffer;
}

export interface TarLimits {
  maxEntries: number;
  /** The most all file bodies together may hold. */
  maxTotalBytes: number;
}

/** A name this package would write below a workspace: relative, plain segments only. Undefined for anything else. */
export function confinedPath(name: string): string | undefined {
  if (typeof name !== "string" || name === "" || Buffer.byteLength(name) > MAX_PATH_BYTES || /[\u0000-\u001f\u007f\\]/.test(name) || name.startsWith("/")) return undefined;
  const parts = name.replace(/\/$/, "").split("/");
  if (parts.length > MAX_PATH_DEPTH) return undefined;
  for (const part of parts) if (part === "" || part === "." || part === ".." || part.toLowerCase() === ".git") return undefined;
  return parts.join("/");
}

/**
 * True when a link at `from` pointing at `target` resolves, lexically, to a place inside the tree. An absolute target, a NUL or an empty target is never inside, and neither is
 * a target with a `.git` part (in any case, written or resolved): no checkout needs a link into a repository's own folder, and a host step that follows a link must not be led there.
 */
export function linkStaysInside(from: string, target: string): boolean {
  if (typeof target !== "string" || target === "" || target.includes("\0") || target.includes("\\") || path.posix.isAbsolute(target)) return false;
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(from), target));
  if (resolved === ".." || resolved.startsWith("../") || path.posix.isAbsolute(resolved)) return false;
  const isGit = (part: string): boolean => part.toLowerCase() === ".git";
  return !resolved.split("/").some(isGit) && !target.split("/").some(isGit);
}

function field(block: Buffer, from: number, length: number): string {
  const raw = block.subarray(from, from + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end < 0 ? raw.length : end).toString("utf8");
}

function octal(block: Buffer, from: number, length: number): number {
  const text = field(block, from, length).trim();
  if (!/^[0-7]*$/.test(text)) throw new ArchiveRefused("archive_malformed");
  return text === "" ? 0 : Number.parseInt(text, 8);
}

function checksumOk(block: Buffer): boolean {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : (block[i] as number);
  return sum === octal(block, 148, 8);
}

/** The `path` and `linkpath` records of a pax extended header (`<length> <key>=<value>\n` each). Any other key is refused (`only` names the keys a header may hold instead): GNU tar obeys `size`, so none is "ignored". */
function paxRecords(body: Buffer, only?: readonly string[]): { path?: string; linkpath?: string } {
  const out: { path?: string; linkpath?: string } = {};
  let at = 0;
  while (at < body.length) {
    const space = body.indexOf(0x20, at);
    if (space < 0) throw new ArchiveRefused("archive_malformed");
    const digits = body.subarray(at, space).toString("latin1");
    // decimal digits only: `Number()` would also take `0x10`, ` 12` and `1e1`, which a tar that unpacks the archive may read differently
    if (digits.length > 7 || !/^[0-9]+$/.test(digits)) throw new ArchiveRefused("archive_malformed");
    const len = Number.parseInt(digits, 10);
    if (len < space - at + 2 || at + len > body.length || body[at + len - 1] !== 0x0a) throw new ArchiveRefused("archive_malformed");
    const record = body.subarray(space + 1, at + len - 1).toString("utf8");
    const eq = record.indexOf("=");
    if (eq <= 0) throw new ArchiveRefused("archive_malformed");
    const key = record.slice(0, eq);
    if (only !== undefined) {
      if (!only.includes(key)) throw new ArchiveRefused("archive_type");
    } else if (key === "path") out.path = record.slice(eq + 1);
    else if (key === "linkpath") out.linkpath = record.slice(eq + 1);
    else throw new ArchiveRefused("archive_type");
    at += len;
  }
  return out;
}

/** Every entry of `tar`, checked. Throws `ArchiveRefused` on the first thing that is not allowed; nothing is returned for a partly good archive. */
export function readTar(tar: Buffer, limits: TarLimits): TarEntry[] {
  const entries: TarEntry[] = [];
  const seen = new Set<string>();
  let total = 0;
  let at = 0;
  let pax: { path?: string; linkpath?: string } = {};
  let ended = false;
  while (at + BLOCK <= tar.length) {
    const block = tar.subarray(at, at + BLOCK);
    if (block.every((b) => b === 0)) {
      ended = true;
      break;
    }
    if (!checksumOk(block)) throw new ArchiveRefused("archive_malformed");
    const type = String.fromCharCode(block[156] === 0 ? 0x30 : (block[156] as number));
    const size = octal(block, 124, 12);
    const mode = octal(block, 100, 8);
    const bodyAt = at + BLOCK;
    const next = bodyAt + Math.ceil(size / BLOCK) * BLOCK;
    if (size > limits.maxTotalBytes || next > tar.length) throw new ArchiveRefused(size > limits.maxTotalBytes ? "archive_too_large" : "archive_malformed");
    if (type === "x") {
      if (size > 64 * 1024) throw new ArchiveRefused("archive_malformed");
      pax = { ...pax, ...paxRecords(tar.subarray(bodyAt, bodyAt + size)) };
      at = next;
      continue;
    }
    if (type === "g") {
      // the archive-wide pax header (git writes the commit id into it) is checked for shape and then dropped: it changes nothing this reader returns
      if (size > 64 * 1024) throw new ArchiveRefused("archive_malformed");
      paxRecords(tar.subarray(bodyAt, bodyAt + size), ARCHIVE_WIDE_PAX_KEYS);
      at = next;
      continue;
    }
    if (entries.length >= limits.maxEntries) throw new ArchiveRefused("archive_too_large");
    const prefix = block.subarray(257, 263).equals(USTAR_MAGIC) ? field(block, 345, 155) : "";
    const named = pax.path ?? (prefix === "" ? field(block, 0, 100) : `${prefix}/${field(block, 0, 100)}`);
    const linked = pax.linkpath ?? field(block, 157, 100);
    pax = {};
    const clean = confinedPath(named);
    if (clean === undefined) throw new ArchiveRefused("archive_path");
    if ((mode & 0o7000) !== 0) throw new ArchiveRefused("archive_mode");
    if (seen.has(clean)) throw new ArchiveRefused("archive_path");
    seen.add(clean);
    if (type === "0") {
      total += size;
      if (total > limits.maxTotalBytes) throw new ArchiveRefused("archive_too_large");
      entries.push({ path: clean, kind: "file", mode: mode & 0o777, size, data: tar.subarray(bodyAt, bodyAt + size) });
    } else if (type === "5") {
      if (size !== 0) throw new ArchiveRefused("archive_malformed");
      entries.push({ path: clean, kind: "dir", mode: mode & 0o777, size: 0 });
    } else if (type === "2") {
      if (size !== 0) throw new ArchiveRefused("archive_malformed");
      if (!linkStaysInside(clean, linked)) throw new ArchiveRefused("archive_link");
      entries.push({ path: clean, kind: "symlink", mode: 0o777, size: 0, target: linked });
    } else if (type === "1") {
      throw new ArchiveRefused("archive_link");
    } else {
      throw new ArchiveRefused("archive_type");
    }
    at = next;
  }
  if (!ended && at !== tar.length) throw new ArchiveRefused("archive_malformed");
  // An entry below a symbolic link would be written through it: a tree made this way is not one a checkout makes, so it is refused whatever the link points at.
  // A file used as a parent directory (`a` and `a/b`) cannot be unpacked either: refuse it here rather than let the host's tar fail with exit 2.
  // One sorted pass: everything below `p` sorts right after `p + "/"`, so one binary search per link or file finds a descendant without walking any path's ancestors.
  const sorted = entries.map((e) => e.path).sort();
  let fileHasChild = false;
  for (const entry of entries) {
    if (entry.kind === "dir") continue;
    const below = `${entry.path}/`;
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((sorted[mid] as string) < below) lo = mid + 1;
      else hi = mid;
    }
    if (lo === sorted.length || !(sorted[lo] as string).startsWith(below)) continue;
    if (entry.kind === "symlink") throw new ArchiveRefused("archive_link");
    fileHasChild = true;
  }
  // a link anywhere wins over a file, as when the two were checked one after the other
  if (fileHasChild) throw new ArchiveRefused("archive_path");
  return entries;
}

const octalField = (value: number, width: number): string => value.toString(8).padStart(width - 1, "0") + "\0";

/** A ustar name split at a `/` into (prefix <= 155 bytes, name <= `nameRoom` bytes). Undefined when no split fits. */
function splitName(name: string, nameRoom: number): { prefix: string; name: string } | undefined {
  const bytes = Buffer.from(name, "utf8");
  if (bytes.length <= nameRoom) return { prefix: "", name };
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 0x2f) continue;
    const rest = bytes.length - i - 1;
    if (i <= 155 && rest > 0 && rest <= nameRoom) return { prefix: bytes.subarray(0, i).toString("utf8"), name: bytes.subarray(i + 1).toString("utf8") };
  }
  return undefined;
}

/**
 * A canonical ustar archive of `entries`, every header written here and nothing copied from where the entries came from: plain files and directories only (a link is refused), no pax and no GNU extension,
 * owner 0:0 with no names, mtime 0, the mode folded to 0644 / 0755 (0755 for a directory or a file with an execute bit). A name that cannot be written without an extension is `archive_path`.
 * Whatever the original bytes hid from the reader, this archive holds only what `readTar` returned, so every tar reads it the same way.
 */
export function buildCanonicalTar(entries: readonly TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    if (entry.kind !== "file" && entry.kind !== "dir") throw new ArchiveRefused("archive_type");
    const clean = confinedPath(entry.path);
    if (clean === undefined || clean !== entry.path) throw new ArchiveRefused("archive_path");
    const isDir = entry.kind === "dir";
    const split = splitName(clean, isDir ? 99 : 100);
    if (split === undefined) throw new ArchiveRefused("archive_path");
    const body = isDir ? Buffer.alloc(0) : (entry.data ?? Buffer.alloc(0));
    if (!isDir && body.length !== entry.size) throw new ArchiveRefused("archive_malformed");
    const block = Buffer.alloc(BLOCK);
    block.write(isDir ? `${split.name}/` : split.name, 0, 100, "utf8");
    block.write(octalField(isDir || (entry.mode & 0o111) !== 0 ? 0o755 : 0o644, 8), 100, "latin1");
    block.write(octalField(0, 8), 108, "latin1");
    block.write(octalField(0, 8), 116, "latin1");
    block.write(octalField(body.length, 12), 124, "latin1");
    block.write(octalField(0, 12), 136, "latin1");
    block.fill(0x20, 148, 156);
    block.write(isDir ? "5" : "0", 156, "latin1");
    USTAR_MAGIC.copy(block, 257);
    block.write("00", 263, "latin1");
    block.write(split.prefix, 345, 155, "utf8");
    let sum = 0;
    for (const b of block) sum += b;
    block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
    parts.push(block, body, Buffer.alloc((BLOCK - (body.length % BLOCK)) % BLOCK));
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(parts);
}
