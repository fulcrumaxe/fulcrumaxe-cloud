/**
 * D#845 MC-8b: the Claude sign-in on a managed server, run for the cloud's `claude_login_start`, `claude_login_code` and `claude_logout` machine commands.
 *
 * One sign-in at a time. The CLI's own sign-in command is started inside util-linux `script` (a pty) with a fixed argument vector: the command line is one constant string, nothing is interpolated into
 * it, and the code the person types never goes anywhere near an argument vector. The CLI prints a link and then waits at a prompt. The runner reports the link, once it passes the protocol's pattern, and
 * the cloud shows it to the person. When the person types the code on the cloud, the cloud sends `claude_login_code`; the runner takes the code from the cloud once (a second fetch is 410), writes it to the
 * CLI's standard input (the code, then its Enter as a separate write 300 ms later) and waits for the CLI to say it signed in. It then reports `done` or `failed`. The credential the CLI saves stays on this machine and is never read here.
 *
 * What is kept: everything the CLI prints up to the moment the code is written goes to a 0600 log (at most 1 MiB) under the state directory, and only a link that passes the pattern leaves the machine.
 * A pty echoes what is typed into it, so once the code is written the CLI's output is only matched in memory against two fixed phrases and is never written to the log, to a report or to the journal. The code is
 * held in one local until it is written and is never put in a message, a log line, a report, an argument or a file. A failure is reported as a short fixed word, never as text the CLI printed.
 *
 * Linux only: it serves the servers the cloud creates. Any other platform refuses the start and says so to the cloud, as does a start that cannot go ahead (busy, no CLI, a log that cannot be opened):
 * the request is reported `failed` at once instead of waiting for it to expire.
 */
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, rmSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";
import { CLAUDE_AUTH_ORIGINS, CLAUDE_AUTH_URL_PATTERN, type MachineCommandAck, type MachineLoginReport } from "@fulcrumaxe/runner-protocol";
import { realUserTrust, withFrontPathDirs, withoutUntrustedPathDirs, type UserTrust } from "../sandbox/userOwnedTools.js";
import { shellQuote, type TrustedLoginStart } from "./claudeLoginTrust.js";
import { SETUP_TOKEN_SUBCOMMAND, VM_TOKEN_PREFIX, VmTokenError } from "../credentials/vmToken.js";

/** The name the CLI is resolved by, from the child's search path. Only a test host (a stand-in found by name) uses it as the command: production runs the trusted ABSOLUTE path (`ClaudeLoginHost.trustedStart`), never a name. */
export const CLAUDE_CLI_NAME = "claude";
/**
 * The token command prints a long token, and a hard wrap at the terminal's width would split it. The pty `script` makes is 80 columns by default and the CLI reads the width from the pty (the `COLUMNS` variable does not
 * move it), so the shell inside `script` sets the pty's size first: this statement runs before the CLI. `;` not `&&`: a machine without `stty` still runs the CLI, and the stored token is then refused when a wrap is suspected
 * (`tokenAmbiguous`) instead of the sign-in failing outright. `stty` is looked up on the child's PATH, which has had its untrusted directories removed (`childEnv`); it is on the declared server tool list (`ENGINE_HOST_COMMANDS`).
 */
export const WIDE_TERMINAL_STTY = "stty cols 1000 rows 50;";
/** The command for a CLI name: one string the caller controls, never the person's input. */
export const loginCommandFor = (cliName: string = CLAUDE_CLI_NAME, token = false): string => (token ? `${WIDE_TERMINAL_STTY} ${cliName} ${SETUP_TOKEN_SUBCOMMAND}` : `${cliName} auth login --claudeai`);
/** The pty arguments for a CLI name: `script -q -e -c <command> /dev/null` (`-e` returns the command's exit status). `token`: the long-lived token command instead of the sign-in command (bug 93). */
export const loginArgsFor = (cliName: string = CLAUDE_CLI_NAME, token = false): readonly string[] => Object.freeze(["-q", "-e", "-c", loginCommandFor(cliName, token), "/dev/null"]);
/** The one command, as one constant string (the spike's command, Ruling 52.10). */
export const CLAUDE_LOGIN_COMMAND = loginCommandFor();
/** The pty arguments for the production name. */
export const CLAUDE_LOGIN_ARGS: readonly string[] = loginArgsFor();
export const CLAUDE_LOGOUT_ARGS: readonly string[] = Object.freeze(["auth", "logout"]);
/** The whole sign-in, from the start to the end of it. */
export const CLAUDE_LOGIN_LIMIT_MS = 10 * 60 * 1000;
/** How long the CLI has to print its link. */
export const CLAUDE_LINK_LIMIT_MS = 60 * 1000;
export const CLAUDE_LOGOUT_LIMIT_MS = 60 * 1000;
export const CLAUDE_LOGIN_LOG_MAX_BYTES = 1_048_576;
/** The directory under the state directory that holds the logs. */
export const CLAUDE_LOGIN_LOG_DIR = "login";
/** A sign-in log older than this is removed when the runner starts. */
export const CLAUDE_LOGIN_LOG_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** The directory under the state directory the CLI is started in: fixed, 0700, and emptied before each start. */
export const CLAUDE_LOGIN_CWD_DIR = "login-cwd";
/** The code and its Enter are two writes this far apart: the CLI's terminal UI may read one chunk "code\r" as a paste, in which the carriage return is text and not a submit. */
export const CLAUDE_SUBMIT_DELAY_MS = 300;
/** Token flow: how long a CLI that has printed a token line may keep running before one Enter is sent (it may wait for a key), and how long after that before it is ended. */
export const CLAUDE_TOKEN_LINGER_MS = 20 * 1000;
/** After the first signal the child's tree has this long to go before everything left is killed. */
export const CLAUDE_KILL_GRACE_MS = 1500;
/** The token command prints a long token: besides the `stty` in its command (`WIDE_TERMINAL_STTY`, which sets the pty width), the environment asks for the same width (`COLUMNS`/`LINES`, in case the CLI reads them). The stored token is also refused when a wrap is suspected (`tokenAmbiguous`). */
const WIDE_TERMINAL: Readonly<Record<string, string>> = Object.freeze({ COLUMNS: "1000", LINES: "50" });
const REPORT_ATTEMPTS = 3;
const REPORT_RETRY_MS = 2000;
const TAIL_MAX = 8192;
const SUCCESS_PHRASE = "Login successful.";
const REFUSED_PHRASE = "Invalid code";
const UUID_LOWER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** One process below the one we started, as the entry point's process table reads it. `start` tells a reused pid from the process that was seen. */
export interface LoginProc {
  pid: number;
  pgid: number;
  start: string;
}
/** What the kill needs from the machine; the entry point reads the process table and sends the signals, so this file names neither. */
export interface LoginKillPorts {
  /** Signals a process (positive) or a whole process group (negative). A target that is already gone is not an error. */
  signal(target: number, sig: "SIGTERM" | "SIGKILL"): void;
  /** Every process below `root`, however deep (children, their children), with its process group and start time. */
  below(root: number): LoginProc[];
  /** The process now at `pid`, or undefined when there is none. */
  look(pid: number): LoginProc | undefined;
  after(ms: number, fn: () => void): void;
}

/**
 * Ends a sign-in's process tree. `script` is the leader of the process group we started, but it starts the command it runs in a NEW session on the pty, so a signal to `script`'s group never
 * reaches the CLI. So: the tree below `script` is read first (the CLI's own session and group are among it), SIGTERM goes to `script`'s group (it passes the signal on) and to each of those groups,
 * and after a short grace SIGKILL goes to every group and every process of the tree that is still the same process (checked by its start time, so a reused pid is never signalled).
 */
export function killLoginTree(ports: LoginKillPorts, rootPid: number, graceMs: number = CLAUDE_KILL_GRACE_MS): void {
  const known = new Map<number, LoginProc>();
  const remember = (): void => {
    for (const p of ports.below(rootPid)) if (!known.has(p.pid)) known.set(p.pid, p);
  };
  const groups = (): Set<number> => new Set([...known.values()].map((p) => p.pgid).filter((g) => g > 1 && g !== rootPid));
  const rootStart = ports.look(rootPid)?.start;
  remember();
  ports.signal(-rootPid, "SIGTERM");
  for (const g of groups()) ports.signal(-g, "SIGTERM");
  ports.after(graceMs, () => {
    remember();
    // `script`'s own group, unless its pid has since gone to another process (a group that still has members keeps its number, so a pid that is gone is still this group's).
    const rootNow = ports.look(rootPid);
    if (rootNow === undefined || rootNow.start === rootStart) ports.signal(-rootPid, "SIGKILL");
    for (const p of known.values()) {
      const now = ports.look(p.pid);
      if (now === undefined || now.start !== p.start) continue;
      if (now.pgid > 1 && now.pgid !== rootPid) ports.signal(-now.pgid, "SIGKILL");
      ports.signal(p.pid, "SIGKILL");
    }
  });
}

/** The process table, read through two ports the entry point fills (the stat file of a pid, and the pids there are), so this file names no path. */
export function readProcessTable(read: { pids(): number[]; stat(pid: number): string | undefined }): Pick<LoginKillPorts, "below" | "look"> {
  // The name (field 2) may hold spaces and brackets, so the fields are counted after its closing bracket: state, ppid, pgrp, session, ... start time is the 20th of them (field 22 of the line).
  const one = (pid: number): (LoginProc & { ppid: number }) | undefined => {
    const text = read.stat(pid);
    if (text === undefined) return undefined;
    const rest = text.slice(text.lastIndexOf(")") + 2).split(" ");
    const ppid = Number(rest[1]);
    const pgid = Number(rest[2]);
    const start = rest[19];
    return Number.isSafeInteger(ppid) && Number.isSafeInteger(pgid) && start !== undefined && start !== "" ? { pid, ppid, pgid, start } : undefined;
  };
  return {
    look: (pid) => {
      const p = one(pid);
      return p === undefined ? undefined : { pid: p.pid, pgid: p.pgid, start: p.start };
    },
    below: (root) => {
      const kids = new Map<number, Array<LoginProc & { ppid: number }>>();
      for (const pid of read.pids()) {
        const p = one(pid);
        if (p !== undefined) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p]);
      }
      const out: LoginProc[] = [];
      const queue = [root];
      for (let next = queue.shift(); next !== undefined && out.length < 256; next = queue.shift()) {
        for (const p of kids.get(next) ?? []) {
          out.push({ pid: p.pid, pgid: p.pgid, start: p.start });
          queue.push(p.pid);
        }
      }
      return out;
    },
  };
}

/** What the entry point starts: no shell, an environment from a fixed allowlist, the leader of its own process group. */
export interface LoginSpawnSpec {
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** D#845 ON-19c: start the process with no pipe at all (standard input, output and error all ignored), for a command whose answer is its exit status and whose output must never reach the runner (it may be a token). */
  ignoreStdio?: boolean;
}
export interface LoginChild {
  write(text: string): void;
  onOutput(cb: (text: string) => void): void;
  /** Called once, with the exit status, or `null` for a start that failed or a signal. */
  onExit(cb: (code: number | null) => void): void;
  /** Ends the child and everything it started (see `killLoginTree`). */
  kill(): void;
}
export interface ClaudeLoginHost {
  launch(spec: LoginSpawnSpec): LoginChild;
  /** The absolute path of the installed CLI, or undefined when there is none. */
  locateClaude(): string | undefined;
  /** D#845 ON-19c: the absolute path of the installed `gh`, or undefined when there is none. Absent: no GitHub sign-in can start. */
  locateGh?(): string | undefined;
  /**
   * CWE-426: for the located `gh`, the trusted directories to put first on the child's PATH and, when `needsScript`, the trusted absolute path of `script` (`ghLoginTrust.trustedGhStart`). `{ ok: false }`, or no such method:
   * nothing that runs `gh` is started. Test hosts supply a stub.
   */
  trustedGhStart?(gh: string, needsScript: boolean): { ok: true; script: string | undefined; frontDirs: string[] } | { ok: false };
  /** CWE-426: when `locateGh` found nothing because a `gh` WAS found and every copy was refused, the fixed path-free sentence of why; undefined when there is simply none (or a trusted one). Absent: a missing `gh` is all that is ever reported. */
  ghRefusal?(): string | undefined;
  /**
   * CWE-426: the user-owned rule's answers. Every sign-in child (gh, the Claude CLI) is started with only the PATH entries it trusts (`withoutUntrustedPathDirs`), so a program the CLI starts by name (git, a browser
   * opener) is never taken from a directory another user could write to. Left out, the real machine's answers (`realUserTrust()`) apply: it fails closed. A test passes its own.
   */
  trust?: UserTrust;
  /**
   * The name the sign-in command runs a STAND-IN CLI by (looked up on the child's search path); only a test sets it. Absent (every real host): `trustedStart` is required, the sign-in runs `script` and the CLI by absolute path, and
   * both start with the trusted interpreter's directory first on the child's PATH (CWE-426).
   */
  cliName?: string;
  /**
   * CWE-426: for the located CLI, the directories to put first on the child's PATH (its trusted interpreter) and, when `needsScript`, the trusted absolute path of `script`. `{ ok: false }`: something cannot be trusted and
   * nothing is started. Required unless `cliName` names a stand-in.
   */
  trustedStart?(claude: string, needsScript: boolean): TrustedLoginStart;
  /** The fixed-allowlist environment (no credential, no `BROWSER`, no `DISPLAY`); `PATH` is extended here with the CLI's own directory. */
  env(): Record<string, string>;
}

export type CodeResult = { kind: "code"; code: string } | { kind: "gone" } | { kind: "error" };
export type ReportResult = { kind: "recorded" } | { kind: "refused"; status: number } | { kind: "error" };
/** The runner's two calls on one request; the cloud's own answers are described in `MachineLoginReport`. */
export interface LoginCloud {
  report(requestId: string, report: MachineLoginReport): Promise<ReportResult>;
  takeCode(requestId: string): Promise<CodeResult>;
}

/**
 * Bug 93: the stored relay token (the engine sessions' own credential). A sign-in runs the CLI's token command and stores what it prints when the request's purpose is `engine_token`, or when the machine's own model
 * credential IS that token (`active`: the microVM engine, the same condition as the hello's `model_auth_present`; a plain host sign-in there would produce nothing the machine uses). `write` stores a token the CLI printed
 * (it throws `VmTokenError` for a wrong shape or an unsafe file) and `clear` removes the stored token (true when there was one). The token goes nowhere else: not to the log, a report, the journal, an argument or the cloud.
 */
export interface TokenStore {
  active(): boolean;
  write(token: string): void;
  clear(): boolean;
}

export type Refusal = NonNullable<MachineCommandAck["refusal"]>;
export type Outcome = { ok: true } | { ok: false; refusal: Refusal };

export interface ClaudeLoginRunner {
  /** `purpose` is the signed start command's: `engine_token` runs the token command and stores the engine's credential; absent is the host sign-in. */
  start(requestId: string, purpose?: "engine_token"): Promise<Outcome>;
  code(requestId: string): Promise<Outcome>;
  logout(): Promise<Outcome>;
  /** Resolves when no sign-in is running (tests, and a stopping daemon). */
  idle(): Promise<void>;
  /**
   * For the leak test: how much text the most recently ended sign-in still holds in memory, as LENGTHS only (never the text): the token, the line buffer, the output tail and the pending line. All zero once `finish` ran; a
   * sign-in that has not ended, or none yet, answers `undefined`.
   */
  endedHeld?(): { token: number; lineBuf: number; tail: number; pending: number } | undefined;
}

interface Session {
  requestId: string;
  child: LoginChild;
  logFd: number | undefined;
  logBytes: number;
  /** Complete lines are matched; the unfinished last one waits for its newline. */
  pending: string;
  tail: string;
  linkReported: boolean;
  codeWritten: boolean;
  sawSuccess: boolean;
  /** The token flow (bug 93): the CLI's output after the code is read line by line for the one token line, in memory only. */
  useToken: boolean;
  lineBuf: string;
  token: string | undefined;
  /** The token line was followed by another line made only of token characters: it may have been wrapped, so nothing is stored. */
  tokenAmbiguous: boolean;
  /** True from the token line until a blank line or a line with a space ends what could still be its continuation. */
  tokenOpen: boolean;
  /** The token flow's linger watch has been started (once, at the first sign of a token line). */
  lingerArmed: boolean;
  finished: boolean;
  cancel: Array<() => void>;
  settleStart: (outcome: Outcome) => void;
}

/** The child's environment with the untrusted directories dropped from its PATH (CWE-426), when the host supplies the rule's answers. The one place both sign-ins (and gh) do it. */
export const childEnv = (host: Pick<ClaudeLoginHost, "trust">, env: Record<string, string>): Record<string, string> => withoutUntrustedPathDirs(env, host.trust ?? realUserTrust());

/**
 * What a sign-in or sign-out starts, decided once from the host (CWE-426): the child's environment with the trusted interpreter's directories first on its PATH, and for a sign-in the absolute `script` path and the
 * command's CLI word (the absolute CLI path as one shell-quoted word, so the shell inside `script` never looks `claude` up by name). A stand-in host (`cliName`) keeps the by-name start its test is about. `undefined`:
 * nothing can be trusted (no `trustedStart`, an untrusted interpreter or `script`, or a path that cannot be quoted) and nothing is started.
 */
function launchPlan(host: ClaudeLoginHost, claude: string, signIn: boolean): { env: Record<string, string>; command: string; file: string | undefined } | undefined {
  const base = { ...host.env(), PATH: `${path.dirname(claude)}:${host.env()["PATH"] ?? ""}` };
  if (host.cliName !== undefined) return { env: base, command: host.cliName, file: undefined };
  const trusted = host.trustedStart?.(claude, signIn);
  if (trusted === undefined || !trusted.ok) return undefined;
  const env = childEnv(host, withFrontPathDirs(base, trusted.frontDirs));
  if (!signIn) return { env, command: CLAUDE_CLI_NAME, file: undefined };
  const quoted = shellQuote(claude);
  if (quoted === undefined || trusted.script === undefined) return undefined;
  return { env, command: quoted, file: trusted.script };
}

/** The text with terminal control sequences and carriage returns taken out, so a line can be matched. */
const CONTROL = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]|\r/g;
const clean = (text: string): string => text.replace(CONTROL, "");

/** The OSC-8 hyperlink targets on a raw line (`ESC ] 8 ; params ; URL` ended by BEL or `ESC \`). An empty target only closes a link. */
const OSC8 = /\x1b\]8;[^;\x07\x1b]*;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;

/** One candidate link: `valid` when it passes the pattern and the one sign-in origin set, else `bad`. */
function judge(url: string): { kind: "valid"; url: string } | { kind: "bad" } {
  if (!CLAUDE_AUTH_URL_PATTERN.test(url)) return { kind: "bad" };
  try {
    return CLAUDE_AUTH_ORIGINS.includes(new URL(url).origin) ? { kind: "valid", url } : { kind: "bad" };
  } catch {
    // fx-swallow-ok: a link that does not parse is a bad link, in fixed words
    return { kind: "bad" };
  }
}

/**
 * A link on a complete line (raw, escapes allowed): `valid` when it passes the pattern and the sign-in origins, `bad` when a link-shaped word is there and does not.
 * The visible text is preferred. An OSC-8 target is the fallback when the label shows no link (a future CLI may print "click here"); when both are valid
 * and differ, the line is `bad` (a label that differs from its target is a spoof signal). The link is never logged here.
 */
export function findLink(line: string): { kind: "valid"; url: string } | { kind: "bad" } | undefined {
  const found = clean(line).match(/https?:\/\/\S+/);
  const visible = found === null ? undefined : judge(found[0]);
  const target = [...line.matchAll(OSC8)].map((m) => m[1]!).find((t) => t !== "");
  if (visible !== undefined && target !== undefined && visible.kind === "valid") {
    const t = judge(target);
    return t.kind === "valid" && t.url !== visible.url ? { kind: "bad" } : visible;
  }
  if (visible !== undefined) return visible;
  return target === undefined ? undefined : judge(target);
}

function openLog(dir: string, requestId: string, uid: number | undefined): number {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const st = lstatSync(dir);
  if (!st.isDirectory() || (uid !== undefined && st.uid !== uid) || (st.mode & 0o077) !== 0) throw new Error("the sign-in log directory is not safe");
  const fd = openSync(path.join(dir, `${requestId}.log`), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  if (!fstatSync(fd).isFile()) {
    closeSync(fd);
    throw new Error("the sign-in log is not a file");
  }
  return fd;
}

/** The fixed directory the CLI starts in: made 0700 when it is missing, checked (a directory, ours, 0700) and emptied; anything in it is removed without following a link. */
export function prepareWorkDir(dir: string, uid: number | undefined): string {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const st = lstatSync(dir);
  if (!st.isDirectory() || (uid !== undefined && st.uid !== uid) || (st.mode & 0o077) !== 0) throw new Error("the sign-in working directory is not safe");
  for (const name of readdirSync(dir)) rmSync(path.join(dir, name), { recursive: true, force: true });
  return dir;
}

const LOG_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.log$/;

/** Removes the sign-in logs older than the keep time. Only plain files named like a request's log are touched; the directory itself must be a real directory. Returns how many went. */
export function pruneLoginLogs(dir: string, nowMs: number): number {
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (st === undefined || !st.isDirectory()) return 0;
  let removed = 0;
  for (const name of readdirSync(dir)) {
    if (!LOG_NAME.test(name)) continue;
    const file = path.join(dir, name);
    const f = lstatSync(file, { throwIfNoEntry: false });
    if (f === undefined || !f.isFile() || f.mtimeMs > nowMs - CLAUDE_LOGIN_LOG_KEEP_MS) continue;
    unlinkSync(file);
    removed++;
  }
  return removed;
}

export function createClaudeLoginRunner(config: {
  host: ClaudeLoginHost | undefined;
  platform: NodeJS.Platform;
  cloud: LoginCloud;
  stateDir: string;
  uid?: number | undefined;
  /** Whether this machine is a server the cloud manages (the install path's own marker). Sign-in commands run only then; anywhere else each is refused as unsupported. */
  managed: () => boolean;
  /** The clock, in ms (the log prune). */
  now?: () => number;
  /** Bug 93: where the stored relay token lives. Absent: the sign-in only ever runs the CLI's own login. */
  tokens?: TokenStore;
  /** Calls `fn` after `ms`; returns a function that cancels it. */
  after: (ms: number, fn: () => void) => () => void;
  log: (line: string) => void;
}): ClaudeLoginRunner {
  let active: Session | undefined;
  /** The session that ended last (`endedHeld` only measures it; it is replaced by the next one). */
  let lastEnded: Session | undefined;
  let ending: Promise<void> = Promise.resolve();
  let loggingOut = false;
  const logDir = path.join(config.stateDir, CLAUDE_LOGIN_LOG_DIR);
  const workDir = path.join(config.stateDir, CLAUDE_LOGIN_CWD_DIR);
  try {
    pruneLoginLogs(logDir, (config.now ?? Date.now)());
  } catch {
    // fx-swallow-ok: a log that cannot be removed stays; the next start tries again
    config.log("fx-runner: old sign-in logs could not be removed");
  }

  const sleep = (ms: number): Promise<void> => new Promise((resolve) => void config.after(ms, resolve));

  /** Writes to the 0600 log until the cap; nothing else ever receives the CLI's text. */
  const logLine = (s: Session, text: string): void => {
    if (s.logFd === undefined || s.logBytes >= CLAUDE_LOGIN_LOG_MAX_BYTES) return;
    const room = CLAUDE_LOGIN_LOG_MAX_BYTES - s.logBytes;
    const chunk = Buffer.from(text, "utf8").subarray(0, room);
    try {
      writeSync(s.logFd, chunk);
      s.logBytes += chunk.length;
    } catch {
      // fx-swallow-ok: a log that cannot be written is dropped; the sign-in itself goes on
      s.logFd = undefined;
    }
  };

  /** One report, with a short retry for a network failure only. A refusal (the request is over, 409 or 404) is final and never changes the outcome on this machine. */
  const reportOnce = async (requestId: string, report: MachineLoginReport): Promise<ReportResult> => {
    let last: ReportResult = { kind: "error" };
    for (let attempt = 0; attempt < REPORT_ATTEMPTS; attempt++) {
      last = await config.cloud.report(requestId, report);
      if (last.kind !== "error") return last;
      if (attempt < REPORT_ATTEMPTS - 1) await sleep(REPORT_RETRY_MS);
    }
    return last;
  };

  /** Ends a session once: stops the child and the timers, closes the log, says how it ended (unless that is already known to the cloud) and lets the start command settle. */
  const finish = (s: Session, how: { state: "done" } | { state: "failed"; code: string }): Promise<void> => {
    if (s.finished) return Promise.resolve();
    s.finished = true;
    s.token = undefined;
    s.lineBuf = "";
    s.tail = "";
    s.pending = "";
    lastEnded = s;
    for (const cancel of s.cancel) cancel();
    s.child.kill();
    logLine(s, `\n[fx-runner] sign-in ended: ${how.state}${how.state === "failed" ? ` (${how.code})` : ""}\n`);
    if (s.logFd !== undefined) {
      try {
        closeSync(s.logFd);
      } catch {
        // fx-swallow-ok: a log that is already closed needs nothing more
      }
      s.logFd = undefined;
    }
    if (active === s) active = undefined;
    // Fixed words only (never CLI text): the journal said nothing about why a sign-in ended, which hid a refused link.
    if (how.state === "failed") config.log(`fx-runner: the Claude sign-in ended: ${how.code}`);
    // A start still waiting for its link is answered here: the sign-in never got that far.
    s.settleStart({ ok: false, refusal: "failed" });
    const done = reportOnce(s.requestId, how.state === "done" ? { state: "done" } : { state: "failed", failure_code: how.code }).then((r) => {
      // A late `done` (409: the request expired or was cancelled while the code was being typed) is not an error here: the machine is signed in, and the cloud derives the card's state from the machine itself.
      if (r.kind === "refused") config.log(`fx-runner: the cloud no longer takes a report for this sign-in (${r.status})`);
      else if (r.kind === "error") config.log("fx-runner: the sign-in report could not be sent");
    });
    ending = ending.then(() => done);
    return done;
  };

  const onText = (s: Session, text: string): void => {
    if (s.finished) return;
    if (!s.codeWritten) {
      // Everything the CLI prints before the code exists is the log's.
      logLine(s, text);
      // Raw text: the line is cleaned inside findLink, which also reads an OSC-8 target.
      s.pending += text;
      let nl = s.pending.indexOf("\n");
      while (nl >= 0 && !s.linkReported) {
        const line = s.pending.slice(0, nl);
        s.pending = s.pending.slice(nl + 1);
        const link = findLink(line);
        if (link?.kind === "bad") {
          void finish(s, { state: "failed", code: "bad_link" });
          return;
        }
        if (link?.kind === "valid") {
          s.linkReported = true;
          void reportLink(s, link.url);
          return;
        }
        nl = s.pending.indexOf("\n");
      }
      if (s.pending.length > TAIL_MAX) s.pending = s.pending.slice(-TAIL_MAX);
      return;
    }
    // After the code: only two fixed phrases (and, in the token flow, the one token line) are looked for, in memory, and nothing the CLI prints is kept.
    if (s.useToken) takeTokenLines(s, clean(text), false);
    s.tail = (s.tail + clean(text)).slice(-TAIL_MAX);
    if (s.tail.includes(SUCCESS_PHRASE)) s.sawSuccess = true;
    else if (s.tail.includes(REFUSED_PHRASE)) void finish(s, { state: "failed", code: "invalid_code" });
    if (s.useToken && !s.finished && !s.lingerArmed && (s.token !== undefined || s.lineBuf.includes(VM_TOKEN_PREFIX))) armLinger(s);
  };

  /**
   * The token flow, once a token line has been seen: the CLI should exit by itself. If it is still running after the grace, one Enter is sent (in case it waits for a key); if it is still running after a second grace,
   * it is ended, and the held token is stored only when it is unambiguous AND the CLI said it succeeded. Any other case is `no_exit`. Nothing the CLI printed is kept.
   */
  const armLinger = (s: Session): void => {
    s.lingerArmed = true;
    s.cancel.push(
      config.after(CLAUDE_TOKEN_LINGER_MS, () => {
        if (s.finished) return;
        s.child.write("\r");
        s.cancel.push(
          config.after(CLAUDE_TOKEN_LINGER_MS, () => {
            if (s.finished) return;
            takeTokenLines(s, "", true);
            if (!s.sawSuccess || s.token === undefined || s.tokenAmbiguous) void finish(s, { state: "failed", code: "no_exit" });
            else void finish(s, storeToken(s));
          }),
        );
      }),
    );
  };

  /** The token flow: complete lines of cleaned output (and the unfinished last one when `last`) are tested for a line of its own that starts with the token prefix and is printable without spaces. Held in memory only. */
  const takeTokenLines = (s: Session, text: string, last: boolean): void => {
    s.lineBuf = (s.lineBuf + text).slice(-TAIL_MAX);
    const lines = s.lineBuf.split("\n");
    s.lineBuf = last ? "" : (lines.pop() ?? "");
    for (const line of lines) {
      const t = line.trim();
      const bare = /^[\x21-\x7e]+$/.test(t);
      // The prefix twice in one line (two tokens run together, or a token and a wrapped copy of it) is not one token: refused whole, never a guessed half. A second prefix line after the token is the same.
      if (t.split(VM_TOKEN_PREFIX).length > 2 || (s.token !== undefined && t.includes(VM_TOKEN_PREFIX))) s.tokenAmbiguous = true;
      if (s.token === undefined) {
        if (t.startsWith(VM_TOKEN_PREFIX) && bare) {
          s.token = t;
          s.tokenOpen = true;
        }
      } else if (s.tokenOpen) {
        // A line of token characters right after the token line may be its wrapped continuation: the token is then not known whole. A blank line or a line with a space (a sentence) ends the question.
        if (bare) s.tokenAmbiguous = true;
        else s.tokenOpen = false;
      }
    }
  };

  /** The token flow's end: the CLI exited 0 and printed a token line; it is stored through the one writer. Fixed words for every way it can fail. */
  const storeToken = (s: Session): { state: "done" } | { state: "failed"; code: string } => {
    const token = s.token;
    s.token = undefined;
    if (token === undefined) return { state: "failed", code: "no_token" };
    if (s.tokenAmbiguous) return { state: "failed", code: "token_format" };
    try {
      config.tokens!.write(token);
      return { state: "done" };
    } catch (error) {
      // fx-swallow-ok: reported in fixed words (a token of the wrong shape, or a file that could not be written); the error's own text may name a path and is never kept
      return { state: "failed", code: error instanceof VmTokenError && error.code === "vm_token_format" ? "token_format" : "token_unsaved" };
    }
  };

  const reportLink = async (s: Session, url: string): Promise<void> => {
    const r = await reportOnce(s.requestId, { state: "awaiting_code", auth_url: url });
    if (r.kind === "recorded") {
      s.settleStart({ ok: true });
      return;
    }
    // The cloud would not take the link (it is over, or unreachable): nobody can type a code for it, so the sign-in ends here. Reporting again would only be refused too.
    await finish(s, { state: "failed", code: r.kind === "refused" ? "link_refused" : "link_unsent" });
  };

  const onExit = (s: Session, code: number | null): void => {
    if (s.finished) return;
    if (!s.linkReported) void finish(s, { state: "failed", code: "no_link" });
    else if (!s.codeWritten) void finish(s, { state: "failed", code: "exited_early" });
    else if (s.useToken && code === 0) {
      takeTokenLines(s, "", true);
      void finish(s, storeToken(s));
    } else if (code === 0 && s.sawSuccess) void finish(s, { state: "done" });
    else void finish(s, { state: "failed", code: s.tail.includes(REFUSED_PHRASE) ? "invalid_code" : "login_failed" });
  };

  /** A start that cannot go ahead: the request is reported failed now, so the person sees why instead of waiting for it to expire. */
  const refuseStart = async (requestId: string, failureCode: string, refusal: Refusal): Promise<Outcome> => {
    await reportOnce(requestId, { state: "failed", failure_code: failureCode });
    return { ok: false, refusal };
  };

  return {
    async start(requestId, purpose) {
      if (!UUID_LOWER.test(requestId)) return { ok: false, refusal: "failed" };
      if (config.platform !== "linux" || config.host === undefined) return await refuseStart(requestId, "unsupported_platform", "unsupported");
      if (!config.managed()) return await refuseStart(requestId, "not_managed", "unsupported");
      if (active !== undefined || loggingOut) return await refuseStart(requestId, "busy", "busy");
      const claude = config.host.locateClaude();
      if (claude === undefined) return await refuseStart(requestId, "claude_missing", "failed");
      let logFd: number;
      try {
        logFd = openLog(logDir, requestId, config.uid);
      } catch (error) {
        // fx-swallow-ok: a log that cannot be opened is a start that does not go ahead; an existing one means this request was already started here (no report: it is already known)
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return { ok: false, refusal: "failed" };
        return await refuseStart(requestId, "log_unwritable", "failed");
      }
      // Decided once per start, from the machine as it is now: the token flow, or the CLI's own login.
      const useToken = purpose === "engine_token" || config.tokens?.active() === true;
      if (useToken && config.tokens === undefined) return await refuseStart(requestId, "token_unavailable", "unsupported");
      const plan = launchPlan(config.host, claude, true);
      if (plan === undefined) {
        closeSync(logFd);
        return await refuseStart(requestId, "claude_missing", "failed");
      }
      let child: LoginChild;
      try {
        child = config.host.launch({ file: plan.file ?? "script", args: [...loginArgsFor(plan.command, useToken)], cwd: prepareWorkDir(workDir, config.uid), env: useToken ? { ...plan.env, ...WIDE_TERMINAL } : plan.env });
      } catch {
        // fx-swallow-ok: a start that throws (or a working directory that is not safe) is reported in fixed words
        closeSync(logFd);
        return await refuseStart(requestId, "start_failed", "failed");
      }
      return await new Promise<Outcome>((settleStart) => {
        const s: Session = { requestId, child, logFd, logBytes: 0, pending: "", tail: "", linkReported: false, codeWritten: false, sawSuccess: false, useToken, lineBuf: "", token: undefined, tokenAmbiguous: false, tokenOpen: false, lingerArmed: false, finished: false, cancel: [], settleStart };
        active = s;
        s.cancel.push(
          config.after(CLAUDE_LINK_LIMIT_MS, () => {
            if (!s.linkReported) void finish(s, { state: "failed", code: "no_link" });
          }),
        );
        s.cancel.push(config.after(CLAUDE_LOGIN_LIMIT_MS, () => void finish(s, { state: "failed", code: "timeout" })));
        child.onOutput((text) => onText(s, text));
        child.onExit((code) => onExit(s, code));
      });
    },

    async code(requestId) {
      if (!config.managed()) return { ok: false, refusal: "unsupported" };
      const s = active;
      if (s === undefined || s.requestId !== requestId || !s.linkReported || s.codeWritten || s.finished) return { ok: false, refusal: "failed" };
      // Marked before the fetch so a second command for the same request cannot take a second code.
      s.codeWritten = true;
      const taken = await config.cloud.takeCode(requestId);
      if (taken.kind !== "code") {
        // 410 is a code that is not there any more (late, taken, or the request is over); an error leaves it unknown whether the cloud gave it up. Both end the sign-in: fail closed.
        await finish(s, { state: "failed", code: taken.kind === "gone" ? "code_gone" : "code_fetch_failed" });
        return { ok: false, refusal: "failed" };
      }
      if (s.finished) return { ok: false, refusal: "failed" };
      logLine(s, "\n[fx-runner] the code was written; the CLI's output is no longer kept\n");
      // The code first, its Enter apart and later: one chunk "code\r" may be read as a paste, whose carriage return is not a submit.
      s.child.write(taken.code);
      s.cancel.push(
        config.after(CLAUDE_SUBMIT_DELAY_MS, () => {
          if (!s.finished) s.child.write("\r");
        }),
      );
      return { ok: true };
    },

    async logout() {
      if (config.platform !== "linux" || config.host === undefined || !config.managed()) return { ok: false, refusal: "unsupported" };
      if (active !== undefined || loggingOut) return { ok: false, refusal: "busy" };
      const claude = config.host.locateClaude();
      // Bug 93: the stored relay token goes first (removing it is what signs a token machine out; a machine that never had one is already without it).
      const tokenMachine = config.tokens?.active() === true;
      if (config.tokens !== undefined) {
        try {
          config.tokens.clear();
        } catch {
          // fx-swallow-ok: a token file that cannot be removed is a failed sign-out, in fixed words; the error's own text may name a path
          config.log("fx-runner: the stored Claude token could not be removed");
          return { ok: false, refusal: "failed" };
        }
      }
      // No CLI to ask: on a token machine the token was all there was to remove.
      if (claude === undefined) return tokenMachine ? { ok: true } : { ok: false, refusal: "failed" };
      loggingOut = true;
      try {
        const plan = launchPlan(config.host, claude, false);
        if (plan === undefined) return { ok: false, refusal: "failed" };
        let child: LoginChild;
        try {
          child = config.host.launch({ file: claude, args: [...CLAUDE_LOGOUT_ARGS], cwd: prepareWorkDir(workDir, config.uid), env: plan.env });
        } catch {
          // fx-swallow-ok: a start that throws (or a working directory that is not safe) is a failed sign-out, in fixed words
          return { ok: false, refusal: "failed" };
        }
        child.onOutput(() => undefined);
        return await new Promise<Outcome>((resolve) => {
          const cancel = config.after(CLAUDE_LOGOUT_LIMIT_MS, () => {
            child.kill();
            resolve(tokenMachine ? { ok: true } : { ok: false, refusal: "failed" });
          });
          child.onExit((code) => {
            cancel();
            // On a token machine the CLI's own login may never have existed (its exit status for "not signed in" is not recorded), so the token's removal decides; the status is still named in the journal.
            if (code !== 0 && tokenMachine) config.log("fx-runner: the Claude CLI's sign-out did not succeed; the stored token is removed");
            resolve(code === 0 || tokenMachine ? { ok: true } : { ok: false, refusal: "failed" });
          });
        });
      } finally {
        loggingOut = false;
      }
    },

    async idle() {
      await ending;
    },

    endedHeld() {
      return lastEnded === undefined ? undefined : { token: lastEnded.token?.length ?? 0, lineBuf: lastEnded.lineBuf.length, tail: lastEnded.tail.length, pending: lastEnded.pending.length };
    },
  };
}
