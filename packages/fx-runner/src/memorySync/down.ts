/**
 * D#601 memory sync, the way down: the approved memories of the project's repository, as the cloud's GET answers them, are written into the memory directory as files, and the files this runner wrote for memories that
 * are no longer approved are removed. The cloud's Memory app is the source of truth; the directory is a cache that is rebuilt from it.
 *
 * THREAT MODEL. The adversary is whatever can write in the directory (an agent, a repository's hooks) and a compromised cloud. At risk: a file outside the directory, a person's own file, a link followed. So:
 *  - a name is built from a closed set (`fx-<kind>-<8 hex of the id>.md`, with `.cloud.md` for a conflict copy) and checked again against that exact pattern; no card text is ever part of a path;
 *  - a file is written to a temp file made with `O_EXCL|O_NOFOLLOW` at 0600 inside the directory and then renamed (or hard-linked, when the name is new, so a file that appeared meanwhile is never replaced);
 *  - a name that exists but is not a file this runner wrote (a link, a hard-linked file, a file without our frontmatter, an id that does not match its name) is left alone and counted `blocked`;
 *  - a file whose body no longer matches the `fx_sha256` it carries was edited by a person: it is never overwritten and never removed (its cloud text goes beside it as `.cloud.md`, and PR-B's scan sends the edit up as a proposal);
 *  - a body the cloud sends must match its own `content_sha256` and the protocol's text rule, or it is skipped (`invalid`).
 * `MEMORY.md` is touched only inside one fenced block (`<!-- fx-memory:begin -->` ... `<!-- fx-memory:end -->`); every byte outside it is kept, and a damaged block is left as it is.
 * Nothing here logs or returns a byte of card text: the result is counts only.
 *
 * Before a file is replaced or removed it is opened again with no link followed and judged on the handle (a plain file, ours, one name, and for a card the text still ours and unedited), and the path is compared with the handle
 * once more right before the rename or unlink (and a rename re-judges it after the temp file is written). Residual risk, as in files.ts: the directory parts are checked with `lstat` and files are then opened by path, so another
 * program of the same user that swaps a directory for a link in between can aim a write elsewhere; and a file can still be swapped in the few microseconds between the last check and the rename or unlink itself (POSIX has no
 * rename or unlink conditional on an inode).
 */
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";
import { MEMORY_PROPOSAL_KINDS, MEMORY_PROPOSAL_TEXT, type MemorySyncDownReply } from "@fulcrumaxe/runner-protocol";
import { openPlain } from "../engineBridge/cursor.js";
import { INDEX_FILE, listMemoryFiles, readMemoryFile, resolveMemoryDir, slugOf, type MemoryDir } from "./files.js";
import { parseMemoryFile } from "./frontmatter.js";

export const INDEX_BEGIN = "<!-- fx-memory:begin -->";
export const INDEX_END = "<!-- fx-memory:end -->";
const INDEX_MAX_BYTES = 256 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The only names this module writes or removes. */
const OWN_NAME = new RegExp(`^fx-(?:${MEMORY_PROPOSAL_KINDS.join("|")})-([0-9a-f]{8})(\\.cloud)?\\.md$`);
/** Claude Code's memory type for each card kind (the kind itself is in the file name). */
const TYPE_OF_KIND: Readonly<Record<string, string>> = { convention: "feedback", gotcha: "feedback", preference: "user", fact: "project", decision: "project", command: "reference" };

export interface DownCounts {
  written: number;
  unchanged: number;
  /** A person's edited file was kept and the cloud's text written beside it (or left beside it, already). */
  conflicts: number;
  /** A name or a file that is not ours stood in the way, or an edited conflict copy: nothing was written or removed. */
  blocked: number;
  removed: number;
  /** An edited file of a memory that is no longer approved: kept. */
  keptEdited: number;
  /** A memory the cloud sent whose text did not match its own hash or the text rule. */
  invalid: number;
  /** `ok`, or why the index was left alone. */
  index: "ok" | "unchanged" | "refused" | "damaged";
}

export const sha256Hex = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");
const ownName = (kind: string, id: string, conflict = false): string => `fx-${kind}-${id.slice(0, 8)}${conflict ? ".cloud" : ""}.md`;

/** One line, no markup that breaks a YAML value or a Markdown link, cut to `max` characters. */
const oneLine = (text: string, max: number): string => Array.from(text.replace(/[\r\n\t]+/g, " ").replace(/[\\"[\]()<>`]/g, "'").replace(/\s+/g, " ").trim()).slice(0, max).join("");

/** The text of a file for one card. `fx_sha256` is the hash of the body as it will be read back (trimmed). */
export function renderCard(m: MemorySyncDownReply["memories"][number]): { text: string; bodySha: string } {
  const body = m.body.trim();
  const bodySha = sha256Hex(body);
  const firstLine = body.split(/\r?\n/, 1)[0] ?? "";
  const why = m.why === null ? "" : oneLine(m.why, 256);
  const description = why !== "" ? why : oneLine(firstLine, 120);
  const name = oneLine(firstLine, 60) || ownName(m.kind, m.id).replace(/\.md$/, "");
  const head = [`name: "${name}"`, `description: "${description || name}"`, `type: ${TYPE_OF_KIND[m.kind] ?? "project"}`, `fx_kind: ${m.kind}`, `fx_memory_id: ${m.id}`, `fx_version: ${m.version}`, `fx_sha256: ${bodySha}`];
  return { text: `---\n${head.join("\n")}\n---\n\n${body}\n`, bodySha };
}

/** The memory directory of `projectRoot`, made when it is not there yet (a fresh server): each part is created one at a time and each must be a real directory, never a link. */
export function ensureMemoryDir(input: { configDir: string; projectRoot: string }): MemoryDir {
  const found = resolveMemoryDir(input);
  if (found.kind !== "absent") return found;
  let dir = input.configDir;
  try {
    for (const part of ["", "projects", slugOf(input.projectRoot), "memory"]) {
      dir = path.join(dir, part);
      let info = (() => {
        try {
          return lstatSync(dir);
        } catch {
          // fx-swallow-ok: not there yet, it is created below
          return undefined;
        }
      })();
      if (info === undefined) {
        mkdirSync(dir, { mode: 0o700 });
        info = lstatSync(dir);
      }
      // The config dir itself may be a link the person made (files.ts allows it); every part below it must be a real directory.
      if (part !== "" && !info.isDirectory()) return { kind: "unsafe" };
    }
  } catch {
    // fx-swallow-ok: a directory that cannot be made or judged is `unsafe`, which the caller says in its own fixed line
    return { kind: "unsafe" };
  }
  return resolveMemoryDir(input);
}

type Existing = { exists: false } | { exists: true; plain: boolean };
function lookup(file: string): Existing {
  try {
    const info = lstatSync(file);
    return { exists: true, plain: info.isFile() && info.nlink === 1 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false };
    // fx-swallow-ok: any other failure to look is reported as "there, and not a plain file", so nothing is written over it
    return { exists: true, plain: false };
  }
}

/** Judges whether the text of an existing file is still one this module wrote and nobody edited. */
type Allow = (text: string) => boolean;
const ourUnedited =
  (id: string): Allow =>
  (text) => {
    const parsed = parseMemoryFile(text);
    return parsed !== undefined && parsed.meta.fx_memory_id === id && parsed.meta.fx_sha256 === sha256Hex(parsed.body);
  };

/** Opens `file` with no link followed and judges the handle: false when nothing is there; throws when it is not a plain file of ours with one name, or `allow` refuses its text, or the path no longer names the handle. */
function verifyExisting(file: string, uid: number | undefined, allow: Allow | undefined): boolean {
  const opened = openPlain(file, 0o022, undefined, uid);
  if (opened === null) return false;
  try {
    if (opened.stat.nlink !== 1 || opened.stat.size > INDEX_MAX_BYTES) throw new Error("not_plain");
    if (allow !== undefined) {
      const buf = Buffer.alloc(opened.stat.size);
      for (let got = 0; got < buf.length; ) {
        const n = readSync(opened.fd, buf, got, buf.length - got, got);
        if (n === 0) break;
        got += n;
      }
      if (!allow(buf.toString("utf8"))) throw new Error("changed");
    }
    const now = lstatSync(file);
    if (now.ino !== opened.stat.ino || now.dev !== opened.stat.dev || !now.isFile()) throw new Error("changed");
    return true;
  } finally {
    closeSync(opened.fd);
  }
}

/** Writes `data` to `dir/name` through a temp file in the same directory. A new name is hard-linked into place (never replaces a file that appeared meanwhile); an existing file is replaced by rename only after it was judged on an open handle (`allow` sees its text) both before the temp file is made and again right before the rename. */
export function writeAtomic(dir: string, name: string, data: string, mode = 0o600, check: { uid?: number | undefined; allow?: Allow } = {}): void {
  if (!OWN_NAME.test(name) && name !== INDEX_FILE) throw new Error("name");
  const target = path.join(dir, name);
  const existed = verifyExisting(target, check.uid, check.allow);
  const tmp = path.join(dir, `.fx-${randomBytes(8).toString("hex")}.tmp`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const bytes = Buffer.from(data, "utf8");
    for (let at = 0; at < bytes.length; ) at += writeSync(fd, bytes, at);
    if (mode !== 0o600) fchmodSync(fd, mode);
    fsyncSync(fd);
    closeSync(fd);
    if (existed) {
      if (!verifyExisting(target, check.uid, check.allow)) throw new Error("changed");
      renameSync(tmp, target);
    } else {
      linkSync(tmp, target);
      unlinkSync(tmp);
    }
  } catch (error) {
    try {
      closeSync(fd);
    } catch {
      // fx-swallow-ok: already closed above on the success path of the write
    }
    try {
      unlinkSync(tmp);
    } catch {
      // fx-swallow-ok: the temp file is already gone (linked and removed, or renamed)
    }
    throw error;
  }
}

const TEMP_NAME = /^\.fx-[0-9a-f]{16}\.tmp$/;
/** Removes the temp files an earlier run left (a crash between the link and the unlink leaves the card at two names, which PR-B refuses). Only exactly our temp names, plain files of ours, opened with no link followed. */
function sweepTemps(dir: string, uid: number | undefined): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    // fx-swallow-ok: an unreadable directory is judged by the rest of the run
    return;
  }
  for (const name of names) {
    if (!TEMP_NAME.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = fstatSync(fd);
        const now = lstatSync(file);
        if (info.isFile() && (uid === undefined || info.uid === uid) && now.ino === info.ino && now.dev === info.dev) unlinkSync(file);
      } finally {
        closeSync(fd);
      }
    } catch {
      // fx-swallow-ok: a link, a file that is gone or one that cannot be opened is left; it is not ours to remove
    }
  }
}

interface Found {
  name: string;
  id: string;
  conflict: boolean;
  /** The person (or Claude) changed the text since it was written down, or the file does not carry a sha to compare. */
  edited: boolean;
  version: string | undefined;
  fileSha: string | undefined;
  meta: Readonly<Record<string, string>>;
}

/** The files of this module's naming in `dir` that carry a memory id of the matching name, read through the safe open. Anything else with such a name is not ours and is never touched. */
function findOwn(dir: string, uid: number | undefined): Found[] {
  const found: Found[] = [];
  for (const file of listMemoryFiles(dir).files) {
    const m = file.name.match(OWN_NAME);
    if (m === null) continue;
    const read = readMemoryFile(dir, file.name, uid);
    const parsed = read.kind === "bytes" ? parseMemoryFile(read.bytes.toString("utf8")) : undefined;
    const id = parsed?.meta.fx_memory_id;
    if (parsed === undefined || id === undefined || !UUID.test(id) || id.slice(0, 8) !== m[1]) continue;
    const fileSha = parsed.meta.fx_sha256;
    found.push({ name: file.name, id, conflict: m[2] !== undefined, edited: fileSha === undefined || fileSha !== sha256Hex(parsed.body), version: parsed.meta.fx_version, fileSha, meta: parsed.meta });
  }
  return found;
}

/** Removes `dir/name` after judging it on an open handle (plain, ours, one name, `allow` accepts the text); throws when it is not what was expected, false when it is already gone. */
function removeIfOurs(dir: string, name: string, uid: number | undefined, allow: Allow): boolean {
  const file = path.join(dir, name);
  if (!verifyExisting(file, uid, allow)) return false;
  unlinkSync(file);
  return true;
}

/** Writes down the approved memories and removes the files of the ones that are not approved. Returns counts only. A failure on one file is counted `blocked` and the rest go on. */
export function applyDown(input: { dir: string; reply: MemorySyncDownReply; uid: number | undefined }): DownCounts {
  const { dir, reply, uid } = input;
  const counts: DownCounts = { written: 0, unchanged: 0, conflicts: 0, blocked: 0, removed: 0, keptEdited: 0, invalid: 0, index: "unchanged" };
  sweepTemps(dir, uid);
  const approvedIds = new Set(reply.memories.map((m) => m.id));
  const own = findOwn(dir, uid);
  for (const m of reply.memories) {
    if (sha256Hex(m.body) !== m.content_sha256 || !MEMORY_PROPOSAL_TEXT.test(m.body) || m.body.trim() === "") {
      counts.invalid++;
      continue;
    }
    const target = ownName(m.kind, m.id);
    const { text, bodySha } = renderCard(m);
    const mine = own.filter((f) => f.id === m.id);
    const primary = mine.find((f) => !f.conflict);
    const copy = mine.find((f) => f.conflict);
    try {
      if (primary?.edited === true) {
        // Never over the person's file: the cloud's text goes beside it, once.
        const side = primary.name.replace(/\.md$/, ".cloud.md");
        const ours = copy !== undefined && copy.name === side && !copy.edited;
        if (copy?.edited === true) counts.blocked++;
        else if (ours && copy.fileSha === bodySha) counts.conflicts++;
        // Whatever else stands at the side name (a person's note, a link, a file without our id) is not ours to replace.
        else if (!ours && lookup(path.join(dir, side)).exists) counts.blocked++;
        else {
          writeAtomic(dir, side, text, 0o600, { uid, allow: ourUnedited(m.id) });
          counts.conflicts++;
          counts.written++;
        }
        continue;
      }
      if (primary === undefined && (lookup(path.join(dir, target)).exists)) {
        counts.blocked++;
        continue;
      }
      if (primary !== undefined && primary.name === target && primary.fileSha === bodySha && primary.version === String(m.version)) counts.unchanged++;
      else {
        if (primary !== undefined && primary.name !== target && lookup(path.join(dir, target)).exists) {
          counts.blocked++;
          continue;
        }
        writeAtomic(dir, target, text, 0o600, { uid, allow: ourUnedited(m.id) });
        counts.written++;
        if (primary !== undefined && primary.name !== target) removeIfOurs(dir, primary.name, uid, ourUnedited(m.id));
      }
      // A conflict copy left from an earlier edit is ours and unedited: it has done its job.
      if (copy !== undefined && !copy.edited && removeIfOurs(dir, copy.name, uid, ourUnedited(m.id))) counts.removed++;
    } catch {
      // fx-swallow-ok: one file that cannot be written or removed is counted `blocked` in the fixed line; the rest go on
      counts.blocked++;
    }
  }
  for (const f of own) {
    if (approvedIds.has(f.id) || !reply.not_approved.includes(f.id)) continue;
    if (f.edited) {
      counts.keptEdited++;
      continue;
    }
    try {
      if (removeIfOurs(dir, f.name, uid, ourUnedited(f.id))) counts.removed++;
    } catch {
      // fx-swallow-ok: counted `blocked` in the fixed line
      counts.blocked++;
    }
  }
  counts.index = writeIndex(dir, uid, findOwn(dir, uid).filter((f) => !f.conflict));
  return counts;
}

const lineOf = (f: Found): string => {
  const name = oneLine(f.meta.name ?? f.name, 80) || f.name;
  const description = oneLine(f.meta.description ?? "", 160);
  return `- [${name}](${f.name})${description === "" ? "" : ` - ${description}`}`;
};

/** Sets the fenced block of `MEMORY.md` to one line per file this module wrote, leaving every byte outside it; created when missing and there is a line to write. */
function writeIndex(dir: string, uid: number | undefined, files: readonly Found[]): DownCounts["index"] {
  const lines = [...files].sort((a, b) => (a.name < b.name ? -1 : 1)).map(lineOf);
  const block = `${INDEX_BEGIN}\n${lines.map((l) => `${l}\n`).join("")}${INDEX_END}`;
  let old = "";
  let mode = 0o600;
  let present = false;
  try {
    const opened = openPlain(path.join(dir, INDEX_FILE), 0o022, undefined, uid);
    if (opened !== null) {
      try {
        const info = fstatSync(opened.fd);
        if (info.nlink !== 1 || info.size > INDEX_MAX_BYTES) return "refused";
        const buf = Buffer.alloc(info.size);
        for (let got = 0; got < buf.length; ) {
          const n = readSync(opened.fd, buf, got, buf.length - got, got);
          if (n === 0) break;
          got += n;
        }
        old = new TextDecoder("utf-8", { fatal: true }).decode(buf);
        mode = info.mode & 0o777;
        present = true;
      } finally {
        closeSync(opened.fd);
      }
    }
  } catch {
    // fx-swallow-ok: a link, a foreign or world-writable file, or text that is not UTF-8 is left alone; the caller says so in a fixed line
    return "refused";
  }
  const begins = [...old.matchAll(/^<!-- fx-memory:begin -->[ \t]*(?=\r?$)/gm)];
  const ends = [...old.matchAll(/^<!-- fx-memory:end -->[ \t]*(?=\r?$)/gm)];
  let next: string;
  if (begins.length === 0 && ends.length === 0) {
    if (lines.length === 0) return "unchanged";
    next = `${old}${old === "" || old.endsWith("\n") ? "" : "\n"}${old === "" ? "" : "\n"}${block}\n`;
  } else if (begins.length === 1 && ends.length === 1 && ends[0]!.index > begins[0]!.index) {
    next = old.slice(0, begins[0]!.index) + block + old.slice(ends[0]!.index + ends[0]![0].length);
  } else return "damaged";
  if (next === old && present) return "unchanged";
  try {
    writeAtomic(dir, INDEX_FILE, next, mode, { uid });
  } catch {
    // fx-swallow-ok: the index could not be written; the caller says so in a fixed line and the files stand on their own
    return "refused";
  }
  return "ok";
}
