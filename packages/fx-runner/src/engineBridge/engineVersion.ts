/**
 * The engine's version, from one of three places below the configured repository root. The engine's own source repo has `engine/manifest.json`; a project with the engine
 * installed has no `engine/` directory and records the version in `.autonomous-team/engine-install.json` instead. The manifest is read first. Only when it is absent
 * (no `engine/` directory, or no manifest in it) is the install record read; an `engine/` that is unsafe, or a manifest that is unsafe or has no usable version, is refused
 * with no fallback. A layout 2 install also keeps its version in `.fulcrumaxe/engine/VERSION`, plain text: that is the third source, read only when neither of the two above is
 * there (the same rule: an unsafe or unusable record is refused, not skipped). Every file is read with no link followed (its directory is judged by `lstat`, the file by the handle it
 * was opened with) and refused when it is another user's, open to others, or over 64 KiB. The version must be a dotted number (`ENGINE_VERSION_PATTERN`): anything else is no version,
 * and the repo's bridge does not start.
 */
import { closeSync, lstatSync, readSync } from "node:fs";
import path from "node:path";
import { ENGINE_VERSION_PATTERN, layoutOf, type EngineLayout } from "@fulcrumaxe/runner-protocol";
import { FileRefused, openPlain } from "./cursor.js";
import { healGroupWrite, REAL_HEAL_OPS, type HealOps } from "./privateGroupHeal.js";

const MANIFEST_MAX_BYTES = 64 * 1024;

export type VersionRefusal = "no_manifest" | "unsafe_manifest" | "bad_version";

type VersionAnswer = { ok: true; version: string } | { ok: false; why: VersionRefusal };

/** The version, or the closed word for why there is none. Nothing the file holds is returned or put in a message except a version that passed the pattern. */
export function readEngineVersion(repoRoot: string, uid: number | undefined, heal: HealOps = REAL_HEAL_OPS): VersionAnswer {
  if (!path.isAbsolute(repoRoot)) return { ok: false, why: "unsafe_manifest" };
  const sources: Array<[readonly string[], string, (text: string) => unknown]> = [
    [["engine"], "manifest.json", jsonVersion],
    [[".autonomous-team"], "engine-install.json", jsonVersion],
    [[".fulcrumaxe", "engine"], "VERSION", plainVersion],
  ];
  let answer: VersionAnswer = { ok: false, why: "no_manifest" };
  for (const [dirNames, fileName, parse] of sources) {
    answer = readVersionFile(repoRoot, dirNames, fileName, uid, parse, heal);
    if (answer.ok || answer.why !== "no_manifest") return answer;
  }
  return answer;
}

/**
 * How the install is laid out, read with the same safety rules as the version: the install record's `layout` first, then whether `.fulcrumaxe/engine/VERSION` is there.
 * Null when there is no install, when a file is unsafe, or when the record names a layout that is neither 1 nor 2: never layout 1 by default for a file that could not be read.
 */
export function readEngineLayout(repoRoot: string, uid: number | undefined, heal: HealOps = REAL_HEAL_OPS): EngineLayout | null {
  if (!path.isAbsolute(repoRoot)) return null;
  const record = readSmallFile(repoRoot, [".autonomous-team"], "engine-install.json", uid, heal);
  const marker = readSmallFile(repoRoot, [".fulcrumaxe", "engine"], "VERSION", uid, heal);
  if (record.kind === "unsafe" || marker.kind === "unsafe") return null;
  const paths = marker.kind === "text" ? [".fulcrumaxe/engine/VERSION"] : [];
  if (record.kind === "absent") return layoutOf({ paths });
  try {
    return layoutOf({ record: JSON.parse(record.text), paths });
  } catch {
    // fx-swallow-ok: a record that is not JSON says nothing about the layout; the parser's words could quote the file
    return null;
  }
}

type SmallFile = { kind: "absent" } | { kind: "unsafe" } | { kind: "text"; text: string };

/** One candidate file `<root>/<dirNames...>/<fileName>`: absent when a directory or the file is not there, unsafe for a link, a foreign or writable-by-others file, or one over 64 KiB. */
function readSmallFile(repoRoot: string, dirNames: readonly string[], fileName: string, uid: number | undefined, heal: HealOps): SmallFile {
  let dirPath = repoRoot;
  for (const name of dirNames) {
    dirPath = path.join(dirPath, name);
    let dir: ReturnType<typeof lstatSync>;
    try {
      dir = lstatSync(dirPath, { throwIfNoEntry: false });
    } catch {
      // fx-swallow-ok: a repo root that is a file (ENOTDIR) or cannot be searched (EACCES) is one closed refusal for this repo, never a throw into the others' pass; the error names a path
      return { kind: "unsafe" };
    }
    if (dir === undefined) return { kind: "absent" };
    if (dir.isSymbolicLink() || !dir.isDirectory() || (uid !== undefined && dir.uid !== uid)) return { kind: "unsafe" };
  }
  let opened: ReturnType<typeof openPlain>;
  const file = path.join(dirPath, fileName);
  try {
    try {
      opened = openPlain(file, 0o022, undefined, uid);
    } catch (error) {
      // The one fault the runner mends itself: group-write left by a umask of 002 on a file of this user's own private group. Anything else, or a mend that did not take, is the refusal below.
      if (!(error instanceof FileRefused) || error.reason !== "open_permissions" || !healGroupWrite(file, uid, heal)) throw error;
      opened = openPlain(file, 0o022, undefined, uid);
    }
  } catch {
    // fx-swallow-ok: a link, a foreign or writable-by-others file is one closed refusal; the error names a path
    return { kind: "unsafe" };
  }
  if (opened === null) return { kind: "absent" };
  try {
    if (opened.stat.size > MANIFEST_MAX_BYTES) return { kind: "unsafe" };
    const buf = Buffer.alloc(opened.stat.size);
    readSync(opened.fd, buf, 0, buf.length, 0);
    return { kind: "text", text: buf.toString("utf8") };
  } finally {
    closeSync(opened.fd);
  }
}

/** The version in a JSON file. The engine's generators write `engine_version`; `version` is the name the plan used for it. */
function jsonVersion(text: string): unknown {
  try {
    const parsed = JSON.parse(text) as { engine_version?: unknown; version?: unknown } | null;
    return parsed !== null && typeof parsed === "object" ? (parsed.engine_version ?? parsed.version) : undefined;
  } catch {
    // fx-swallow-ok: a file that is not JSON is "no usable version"; the parser's words could quote the file
    return undefined;
  }
}

/** The version in a plain text file: the whole text, with one trailing line end allowed. */
const plainVersion = (text: string): unknown => text.replace(/\r?\n$/, "");

function readVersionFile(repoRoot: string, dirNames: readonly string[], fileName: string, uid: number | undefined, parse: (text: string) => unknown, heal: HealOps): VersionAnswer {
  const file = readSmallFile(repoRoot, dirNames, fileName, uid, heal);
  if (file.kind === "absent") return { ok: false, why: "no_manifest" };
  if (file.kind === "unsafe") return { ok: false, why: "unsafe_manifest" };
  const version = parse(file.text);
  return typeof version === "string" && ENGINE_VERSION_PATTERN.test(version) ? { ok: true, version } : { ok: false, why: "bad_version" };
}
