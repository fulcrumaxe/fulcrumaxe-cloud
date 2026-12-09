/**
 * D#845 bugs 33 and 47 (12-08 live install, host mode): what a bridged engine checkout and its state directory need before the headless team lead runs in it, made by the runner itself and never by an engine script
 * (an engine script would run unsandboxed on the host). Run by `engine-bridge enable` and again by `engine-host start`; every step is idempotent and none replaces anything that exists.
 *
 *  1. A git author identity, repo-local only: `fulcrumaxe engine (<host>)` / `engine@<host>.invalid`, appended to `<root>/.git/config` ONLY when that file has no `user.name` and no `user.email` of its own. A person's identity is never
 *     overwritten, no machine-wide git config is touched, and the engine never authors as a person. (A machine-wide identity of the person's is not looked at: the checkout's own config is the only place read.)
 *  2. The engine's state, as the engine's `scripts/coldstart-project.sh` makes it (lines 239-318 of the engine's main): the state directory (0700 here), the empty placeholders `state.db`, `audit.jsonl`, `agent-feed.jsonl` and
 *     `circuit-breaker-history.jsonl` in it, its `blackboard/` directory, `<root>/.autonomous-team/loop-metrics.jsonl`, and the links `state.db`, `stats.duckdb` and `audit.jsonl` in `.autonomous-team/` pointing into the state directory.
 *     Not made: `stats.duckdb` itself. The script initialises it with python's duckdb module, and an empty file is rejected by DuckDB ("not a valid DuckDB database file"); DuckDB creates the file through the link when the engine first opens it.
 *     Not made either: the dial allowlist the script seeds (`provision-dial-allowlist.sh`), which is an engine script.
 *
 * Nothing follows a link: every directory is judged by `lstat` (a link, or a directory another user owns, is `unusable` and nothing is changed there), every file is made with `O_CREAT | O_EXCL | O_NOFOLLOW`, a name that already exists
 * in any form (real file, link, dangling link) is left exactly as it is, and `.git/config` is opened with `O_NOFOLLOW` and judged by the handle.
 */
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, symlinkSync, writeSync } from "node:fs";
import path from "node:path";

export type PrepWord = "done" | "unchanged" | "unusable";
export interface CheckoutPrep {
  /** `done`: an identity was written; `unchanged`: the checkout already has one; `unusable`: `.git/config` is not a plain file of this user. */
  identity: PrepWord;
  /** `done`: something was made; `unchanged`: all was there; `unusable`: the state directory, or `.autonomous-team`, is not a plain directory of this user. */
  state: PrepWord;
}

const CONFIG_MAX_BYTES = 1024 * 1024;
const PLACEHOLDERS = ["state.db", "audit.jsonl", "agent-feed.jsonl", "circuit-breaker-history.jsonl"] as const;
const LINKED = ["state.db", "stats.duckdb", "audit.jsonl"] as const;

/** The machine name as a path- and email-safe word: letters, digits, dots and hyphens; `machine` when nothing is left. */
export function machineWord(hostname: string): string {
  const kept = hostname.replace(/[^A-Za-z0-9.-]/g, "").replace(/^[.-]+|[.-]+$/g, "").slice(0, 63);
  return kept === "" ? "machine" : kept;
}

export const engineIdentity = (hostname: string): { name: string; email: string } => {
  const host = machineWord(hostname);
  return { name: `fulcrumaxe engine (${host})`, email: `engine@${host.toLowerCase()}.invalid` };
};

/** True when this git config text sets `user.name` or `user.email` to something, or has an `[include]` / `[includeIf ...]` section (an included file may hold the identity and is not followed, so it counts as present). An empty `name =` is unset. */
export function configHasIdentity(text: string): boolean {
  let inUser = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      if (/^\[include(if\b[^\]]*)?\]/i.test(line)) return true;
      inUser = /^\[user\]/i.test(line);
      const rest = line.replace(/^\[user\]\s*/i, "");
      if (inUser && /^(name|email)\s*=\s*\S/i.test(rest)) return true;
      continue;
    }
    if (inUser && /^(name|email)\s*=\s*\S/i.test(line)) return true;
  }
  return false;
}

const isOurDir = (p: string, uid: number): boolean | undefined => {
  const st = lstatSync(p, { throwIfNoEntry: false });
  if (st === undefined) return undefined;
  return st.isDirectory() && !st.isSymbolicLink() && st.uid === uid;
};

function ensureIdentity(root: string, hostname: string, uid: number): PrepWord {
  const gitDir = path.join(root, ".git");
  if (isOurDir(gitDir, uid) !== true) return "unusable";
  let fd: number;
  try {
    fd = openSync(path.join(gitDir, "config"), constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW);
  } catch {
    // fx-swallow-ok: the closed word `unusable`; a missing, linked or unreadable config is left as it is
    return "unusable";
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== uid || st.size > CONFIG_MAX_BYTES || (st.mode & 0o022) !== 0) return "unusable";
    // read through the same handle: no name is looked up again
    const text = readFileSync(fd, "utf8");
    if (configHasIdentity(text)) return "unchanged";
    const id = engineIdentity(hostname);
    writeSync(fd, `${text === "" || text.endsWith("\n") ? "" : "\n"}[user]\n\tname = ${id.name}\n\temail = ${id.email}\n`);
    return "done";
  } catch {
    // fx-swallow-ok: the closed word `unusable`
    return "unusable";
  } finally {
    closeSync(fd);
  }
}

/** Makes the empty file when the name is free in every form; true when it was made. */
function placeholder(file: string): boolean {
  if (lstatSync(file, { throwIfNoEntry: false }) !== undefined) return false;
  try {
    closeSync(openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644));
    return true;
  } catch {
    // fx-swallow-ok: a name taken between the look and the open is left as it is
    return false;
  }
}

function ensureState(root: string, stateDir: string, uid: number): PrepWord {
  if (!path.isAbsolute(stateDir)) return "unusable";
  const team = path.join(root, ".autonomous-team");
  if (isOurDir(team, uid) !== true) return "unusable";
  let made = false;
  let present = isOurDir(stateDir, uid);
  if (present === undefined) {
    try {
      mkdirSync(stateDir, { mode: 0o700 });
      made = true;
      present = isOurDir(stateDir, uid);
    } catch {
      // fx-swallow-ok: the closed word `unusable`
      return "unusable";
    }
  }
  if (present !== true) return "unusable";
  for (const name of PLACEHOLDERS) made = placeholder(path.join(stateDir, name)) || made;
  const board = path.join(stateDir, "blackboard");
  if (lstatSync(board, { throwIfNoEntry: false }) === undefined) {
    try {
      mkdirSync(board, { mode: 0o700 });
      made = true;
    } catch {
      // fx-swallow-ok: left as it is; the next run tries again
    }
  }
  made = placeholder(path.join(team, "loop-metrics.jsonl")) || made;
  for (const name of LINKED) {
    const link = path.join(team, name);
    if (lstatSync(link, { throwIfNoEntry: false }) !== undefined) continue; // a link, a real file, a dangling link: never replaced
    try {
      symlinkSync(path.join(stateDir, name), link);
      made = true;
    } catch {
      // fx-swallow-ok: a name taken between the look and the link is left as it is
    }
  }
  return made ? "done" : "unchanged";
}

/** Never throws. `uid` is the runner's own user id: everything it changes must belong to it. */
export function prepareEngineCheckout(input: { root: string; stateDir: string; hostname: string; uid: number }): CheckoutPrep {
  if (!path.isAbsolute(input.root) || input.root.includes("\0")) return { identity: "unusable", state: "unusable" };
  return { identity: ensureIdentity(input.root, input.hostname, input.uid), state: ensureState(input.root, input.stateDir, input.uid) };
}

/** One fixed line for a result that changed or could not change something; undefined when nothing needs saying. Never a path. */
export function prepLine(result: CheckoutPrep): string | undefined {
  const bad = [result.identity === "unusable" ? "the checkout's git identity" : undefined, result.state === "unusable" ? "the engine's state files" : undefined].filter((x) => x !== undefined);
  if (bad.length > 0) return `engine-bridge: could not set up ${bad.join(" and ")} (the checkout or state directory is not a plain one of this user); nothing there was changed`;
  if (result.identity === "done" || result.state === "done") return `engine-bridge: set up the engine's git identity and state files${result.identity === "done" ? " (git identity added)" : ""}`;
  return undefined;
}
