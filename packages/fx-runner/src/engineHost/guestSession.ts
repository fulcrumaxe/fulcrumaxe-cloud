/**
 * D#845 ON-13b1: the engine session's supervisor and its channel. The same module runs in two places: as `fx-engine-supervisor` inside a microVM (started by the guest's `engine-bridge.py`, which carries vsock port 5255 to the
 * unix socket below) and as the program held in an engine session's systemd unit on the standard tier (`fx-runner __engine-supervise`, which replaces the idle holder). It wraps EB-12a's `createSupervisor` and adds only:
 *  - the channel: ONE request per connection on a private unix socket, the frame being a 4-byte big-endian length and that many bytes of JSON (the guest agent's own frame; at most `FRAME_MAX`), and for `token_put` `size` raw bytes
 *    after it. The operations are a closed list, an unknown one or a key outside its shape is `bad_request`, and every reply is `{ok:true,...}` or `{ok:false,code}` with a code of `ChannelCode`: never text of the stream, a path or an error.
 *      - `tick {kind, name?}` (ON-13b2): `kind` is `loop`, `start_day` or `checkin` (with a row key as `name`); the first one starts the host (the session config is read, every EB-12a refusal still applies) and the ticker
 *        (`guestTicks.ts`: EB-12b's single flight, queued kinds and fixed templates; the loop, check-in and start-of-day ticks then come from its own timers). No text travels: every message the host gets is a template of `prompts.ts`.
 *      - `command {command}`: the signed `EngineCommand` the runner forwards is checked again here against the key this build pins for the cloud address `session.json` names (`verifyCommandWith`); anything that does not
 *        check out is `command_unverified` and reaches nothing. A verified one goes to the ticker, and its outcome is a line of `engine-host-outcomes.jsonl`.
 *      - `stop {reason?}`: wipes the credential FIRST, then ends the host through the supervisor's own stop (close stdin, then the kill path). A stopped session takes no further tick: the next start is a new supervisor.
 *      - `events_read {after, stream?}`: the engine events the supervisor wrote (`engine-host-events.jsonl`; `stream: "outcomes"` reads the command outcomes instead, and `stream: "engine"` the engine's OWN `engine-events.jsonl`, which the host never opens: it is the guest's file, read
 *        here and nowhere else), whole lines from byte `after`, at most `EVENTS_READ_MAX` bytes; `ends` is the byte offset just past each line, so the reader can keep an exact cursor; `reset` when the file is shorter than `after` (it rotated).
 *      - `token_put {name:"claude", size}`: 1..4096 printable ASCII bytes follow the frame (no JSON field carries them). They are held in ONE buffer that is zeroed by the next `token_put` and by every `stop`, handed to the host's
 *        environment at launch as the subscription variable and nowhere else, and never logged, echoed, spooled or put in an event. Node cannot zero the copies it makes (the latin1 string, the merged environment object and libuv's envp copy), so zeroing the buffer is NOT enough on its own. The guarantee the snapshot needs is that the PROGRAM ENDS:
 *        after a channel `stop` and after `crash_loop` the supervisor exits (`finished()`, which `runEngineSupervise` waits for), the bridge kills the group, the guest kernel's `init_on_free=1` zeroes the pages and init starts a fresh
 *        supervisor with no credential. The real-VM test greps a RAM snapshot taken after the channel `stop` for the token.
 *      - `token_put {name:"github", size}` (ON-18): the repository token, written whole to ONE 0600 file on a tmpfs (`runtime.repoTokenFile`, the host's `FX_ENGINE_REPO_TOKEN_FILE`; no-follow, replaced by a rename), zeroed and removed by every `stop`, never in the environment, a log or an event. A guest with no such file refuses it.
 *  - `usage_tick`: every `result` line with all four token totals becomes one `usage_tick` engine event (raw counts only; the cloud prices them, never the engine). A turn with no usage is not a tick ("not recorded", never zero).
 *  - the 20 MB rotating log (`openHostLog`) and the event spool, in the session's state directory (the guest root is read-only: `/vercel/sandbox/...` is the writable place).
 * Restarts (1, 2, 5 minutes) and `crash_loop` are the supervisor's. Nothing here starts a program: the runtime hands in `launch`, the kill path and the clock.
 */
import { chmodSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { ENGINE_DURATION_S_MAX, MODEL_TIER_PATTERN, ROW_KEY_PATTERN, type EngineCommandAck } from "@fulcrumaxe/runner-protocol";
import { SUBSCRIPTION_TOKEN_VAR } from "../job/cleanEnv.js";
import { listenAtSocket } from "../unixSocketPath.js";
import type { EngineHostHandle } from "../engineBridge/halt.js";
import { ensurePrivateDir, readJsonNoFollow } from "../engineBridge/stateFiles.js";
import { keyringFor, type PinnedKeyrings } from "../keyring.js";
import { openAnsweredStore } from "./answered.js";
import { openLoopPauseStore } from "./loopPause.js";
import { askLine } from "./askNet.js";
import { fetchArgs, originArgs, repoHttpsUrl } from "./checkoutOrigin.js";
import { ghConfigDirOf, wipeGhHosts, writeGhHosts } from "./ghConfig.js";
import { prepareGhShim } from "./ghShim.js";
import type { ProcessReport, ProcessSpec } from "./inboxReader.js";
import { engineScriptRel } from "./engineScripts.js";
import { createTokenGate } from "./tokenGate.js";
import { createTeamLogPoller, endingOf, loggableTail, type TeamLogPoller } from "./teamLogPoller.js";
import { engineVenvDirs } from "./venvPath.js";
import { realUserTrust, withFrontPathDirs, type UserTrust } from "../sandbox/userOwnedTools.js";
import { credentialModeOf, tickSettingsOf } from "./hostConfig.js";
import { createAgentFeed, createEventSpool, ENGINE_EVENTS_FILE, SPOOL_FILE, SPOOL_MAX_BYTES } from "./hostFeeds.js";
import { acquireHostLock, isRepoGhId, openHostLog, type BridgeState } from "./hostFiles.js";
import { createGuestTicks, OUTCOMES_FILE, verifyCommandWith, type GuestTicks } from "./guestTicks.js";
import { openSessionStore } from "./session.js";
import { createSupervisor, type HostChild, type HostSpawnSpec, type StopReason, type Supervisor, type TurnResult } from "./supervisor.js";

/** The guest vsock port `engine-bridge.py` listens on (the agent's is 5252, the two relays' 5253 and 5254). */
export const CHANNEL_PORT = 5255;
/** D#587 bug 118: how long the background history fetch waits for the repository token, how often it looks, how many fetches it tries and how far apart. */
export const HISTORY_TOKEN_WAIT_MS = 5 * 60_000;
export const HISTORY_TOKEN_POLL_MS = 1_000;
export const HISTORY_FETCH_TRIES = 3;
export const HISTORY_RETRY_MS = 5 * 60_000;
export const CHANNEL_OPS = ["tick", "command", "stop", "events_read", "token_put"] as const;
export type ChannelOp = (typeof CHANNEL_OPS)[number];
export const TICK_KINDS = ["loop", "start_day", "checkin"] as const;
/** The reasons a channel `stop` may carry: the supervisor's own words, so the `host_stopped` event says which. A halt is `halted`. */
export const STOP_REASONS = ["stopped_by_person", "machine_shutdown", "halted", "operate_off"] as const;
export type ChannelStopReason = (typeof STOP_REASONS)[number];
export const FRAME_MAX = 128 * 1024;
export const TOKEN_MAX = 4096;
export const EVENTS_READ_MAX = 64 * 1024;
export const CONNECTION_IDLE_MS = 30_000;
/** The one line the program prints once it listens; the standard tier's unit waits for it (it said the same while it was an idle holder). */
export const SESSION_READY_LINE = "fx-engine-session-ready";
export const SESSION_CONFIG_FILE = "session.json";
export const CHANNEL_SOCKET = "channel.sock";
/**
 * D#845 MC-9b2: the engine's state directory inside a session is `<dir>/team`, pinned for the host as `AUTONOMOUS_TEAM_STATE_DIR` (the engine's own first rule for where it keeps its memory) and made 0700 here. It holds only the
 * team's notes; the supervisor's own files (log, spool, lock, socket, session config) stay beside it in `<dir>`, so a move carries the one and never the other.
 */
export const ENGINE_STATE_SUBDIR = "team";

export type ChannelCode = "bad_request" | "command_unverified" | "no_session_config" | "stopped" | "refused" | "host_not_running" | "host_ended" | "internal";
export type ChannelReply = { ok: true; [key: string]: unknown } | { ok: false; code: ChannelCode; reason?: string };

/** What the machine gives the module; `scripts/engine-supervise-host.mjs` is the one real implementation (src/ never names a child-spawning module). */
export interface GuestRuntime {
  uid: number;
  ownPid: number;
  claudePath: string;
  /** A fixed allowlist, never a credential. */
  env: Record<string, string>;
  /** ON-18: where the repository token (`token_put github`) is kept: ONE file on a tmpfs, 0600, replaced whole and zeroed at every stop. Its path is the host's `FX_ENGINE_REPO_TOKEN_FILE`; left out, the guest takes no repository token. */
  repoTokenFile?: string;
  /** D#587 bugs 107/114: how long a tick waits for the first repository token (tokenGate.ts); left out, `TOKEN_WAIT_MS`. A test seam. */
  repoTokenWaitMs?: number;
  /** D#587 bug 118: how long the background history fetch waits before trying again after a failure; left out, `HISTORY_RETRY_MS`. A test seam. */
  historyRetryMs?: number;
  launch: (spec: HostSpawnSpec) => HostChild;
  /** D#587 bug 98b: runs one short process to its end (killed at the spec's timeout; true only for exit 0), for the engine's team-log poll and the ask script. Left out, neither runs. */
  runProcess?: ((spec: ProcessSpec) => Promise<boolean>) | undefined;
  /** D#587 bug 90 (session): the user-owned rule that decides whether the checkout's `.venv/bin` may go on the host's PATH. Left out, the real one. */
  trust?: UserTrust | undefined;
  isAlive: (pid: number) => boolean;
  startOf: (pid: number) => string | undefined;
  killHost: (handle: EngineHostHandle) => Promise<unknown>;
  killScope: (unit: string) => Promise<void>;
  now: () => number;
  after: (ms: number, fn: () => void) => () => void;
}

export interface GuestSessionOptions {
  /** The session's state directory (0700, owned by `runtime.uid`). */
  dir: string;
  runtime: GuestRuntime;
  /** ON-13b2: the pinned keys a signed command is checked against, by cloud address (the build's own table by default; a test hands in its own). */
  keyrings?: PinnedKeyrings | undefined;
}

export interface GuestSession {
  request(header: unknown, body?: Buffer): Promise<ChannelReply>;
  /** Listens on `socketPath` (0600, one request per connection). */
  serve(socketPath: string): Promise<{ close(): Promise<void> }>;
  /** The supervisor ended (a stop, `crash_loop`, a refusal while restarting); undefined while it runs or before it started. */
  ended(): StopReason | undefined;
  /** Settles once a channel `stop` has been answered or the supervisor has ended on its own (`crash_loop`): the credential is wiped and the PROGRAM must now exit, so no copy of the token survives in its memory. */
  finished(): Promise<void>;
}

const KEYS: Record<ChannelOp, readonly string[]> = { tick: ["kind", "name"], command: ["command"], stop: ["reason"], events_read: ["after", "stream"], token_put: ["name", "size"] };
const PRINTABLE = /^[\x21-\x7e]+$/;
const fail = (code: ChannelCode, reason?: string): ChannelReply => (reason === undefined ? { ok: false, code } : { ok: false, code, reason });
const isInt = (v: unknown, min: number, max: number): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;

/** Writes every byte: `write` may take fewer than asked, and half a token must never be renamed into place. A write that takes nothing is an error (the loop would never end). */
export function writeAll(fd: number, data: Buffer, write: (fd: number, buffer: Buffer, offset: number, length: number) => number = writeSync): void {
  let done = 0;
  while (done < data.length) {
    const n = write(fd, data, done, data.length - done);
    if (n <= 0) throw new Error("short_write");
    done += n;
  }
}

export function createGuestSession(options: GuestSessionOptions): GuestSession {
  const { dir, runtime: rt } = options;
  ensurePrivateDir(dir, rt.uid);
  const stateDir = path.join(dir, ENGINE_STATE_SUBDIR);
  ensurePrivateDir(stateDir, rt.uid);
  const log = openHostLog(dir, rt.uid);
  const spool = createEventSpool({ dir, uid: rt.uid, now: rt.now });
  let secret: Buffer | undefined;
  // Every repository token put in this session, newest last, kept only so the host log can match a copy of one (an older one may still be in output the host is writing). Not cleared by `wipe`: the host's last output
  // is written after it, and this program ends with the session.
  const repoTokensSeen: string[] = [];
  const redactTokens = (text: string): string => repoTokensSeen.reduce((acc, token) => (token === "" ? acc : acc.split(token).join("[redacted]")), text);
  let operating = true;
  let started = false;
  let ended: StopReason | undefined;
  let windowStart = rt.now();
  let finish: () => void = () => undefined;
  const finished = new Promise<void>((resolve) => void (finish = resolve));
  /** Zeroes a token file in place (never opened through a link) and removes the name. A missing file is the wanted state. */
  const wipeOne = (file: string): void => {
    let fd = -1;
    try {
      fd = openSync(file, constants.O_WRONLY | constants.O_NOFOLLOW);
      const size = fstatSync(fd).size;
      if (size > 0) writeSync(fd, Buffer.alloc(size));
    } catch {
      // fx-swallow-ok: no file (or one that cannot be opened without following a link) holds nothing of ours; the unlink below removes whatever name is there
    } finally {
      if (fd !== -1) closeSync(fd);
    }
    try {
      unlinkSync(file);
    } catch {
      // fx-swallow-ok: no file is the wanted state
    }
  };
  /** The token file and its temporary name: a rename that failed after the write must not leave a whole token behind. */
  const wipeRepoToken = (): void => {
    const file = rt.repoTokenFile;
    if (file === undefined) return;
    wipeOne(file);
    wipeOne(`${file}.new`);
    wipeGhHosts(ghConfigDirOf(file)); // D#587 bug 101: the gh config holds the same token (on the standard tier this view is read-only, and the runner empties it itself)
  };
  /** The token goes to a new file first (created exclusively, never followed, 0600) and replaces the old whole, so the engine never reads half of it. Whatever fails after the file exists removes it again. */
  const putRepoToken = (token: Buffer): void => {
    const file = rt.repoTokenFile as string;
    const temp = `${file}.new`;
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
    let fd: number;
    try {
      fd = openSync(temp, flags, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // a name already there (a link, a file left by a crash) is removed without being followed, then the exclusive create is tried once more
      wipeOne(temp);
      fd = openSync(temp, flags, 0o600);
    }
    let done = false;
    try {
      try {
        writeAll(fd, token);
      } finally {
        closeSync(fd);
      }
      renameSync(temp, file);
      done = true;
    } finally {
      if (!done) wipeOne(temp);
    }
  };
  const wipe = (): void => {
    secret?.fill(0);
    secret = undefined;
    wipeRepoToken();
  };
  const tokenGate = createTokenGate({ file: rt.repoTokenFile, now: rt.now, ...(rt.repoTokenWaitMs === undefined ? {} : { waitMs: rt.repoTokenWaitMs }), log: (line) => void log.write(`engine session ticker: ${line}\n`) });
  let ticks: GuestTicks | undefined;
  const outcomes = openHostLog(dir, rt.uid, SPOOL_MAX_BYTES, OUTCOMES_FILE);
  const config = (): { repo_gh_id: string; repo_checkout: string; runner_id?: string; cloud_origin?: string; repo_slug?: string } | undefined => {
    try {
      const raw = readJsonNoFollow(dir, SESSION_CONFIG_FILE, rt.uid) as { repo_gh_id?: unknown; repo_checkout?: unknown; runner_id?: unknown; cloud_origin?: unknown; repo_slug?: unknown } | null | undefined;
      const id = raw?.repo_gh_id;
      const checkout = raw?.repo_checkout;
      const short = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 && v.length <= 256 ? v : undefined);
      const [runner, origin] = [short(raw?.runner_id), short(raw?.cloud_origin)];
      const slug = repoHttpsUrl(raw?.repo_slug) === undefined ? undefined : (raw?.repo_slug as string);
      return typeof id === "string" && isRepoGhId(id) && typeof checkout === "string" && path.isAbsolute(checkout) && path.normalize(checkout) === checkout ? { repo_gh_id: id, repo_checkout: checkout, ...(slug === undefined ? {} : { repo_slug: slug }), ...(runner === undefined ? {} : { runner_id: runner }), ...(origin === undefined ? {} : { cloud_origin: origin }) } : undefined;
    } catch {
      // fx-swallow-ok: a config that cannot be read safely is no config; the tick answers `no_session_config` and nothing is started
      return undefined;
    }
  };
  /** Raw counts of one window of the host's model use; the window is the time since the previous `result`. */
  const usageTick = (turn: TurnResult): void => {
    const at = rt.now();
    const seconds = Math.min(ENGINE_DURATION_S_MAX, Math.max(0, Math.round((at - windowStart) / 1000)));
    windowStart = at;
    if (turn.usage === undefined) return;
    const tier = turn.model !== undefined && MODEL_TIER_PATTERN.test(turn.model) ? turn.model : "unknown";
    spool.write({ kind: "usage_tick", model_tier: tier, input_tokens: turn.usage.input, output_tokens: turn.usage.output, cache_read_tokens: turn.usage.cache_read, cache_write_tokens: turn.usage.cache_write, window_s: seconds });
  };
  // D#587 bug 98: a `gh` in front of the host's PATH that signs in with the repository token file at every call (ghShim.ts). With no token file, or no `gh` on the PATH, the host runs as before.
  const ghEnv: Record<string, string> = {};
  if (rt.repoTokenFile !== undefined && rt.env["PATH"] !== undefined) {
    const shim = prepareGhShim(dir, rt.env["PATH"]);
    if (shim === undefined) void log.write("fx-engine-supervisor: gh_shim_skipped (no gh on the session PATH)\n");
    else ghEnv["PATH"] = `${shim.shimDir}:${rt.env["PATH"]}`;
  } else if (rt.repoTokenFile !== undefined) void log.write("fx-engine-supervisor: gh_shim_skipped (the session has no PATH)\n"); // D#587 bug 99: this skip was silent, and a live session ran 19 ticks on a gh with no login
  // The host's environment, also the poll's and the ask script's: the `gh` they call is the shim (PATH first), so it signs in with the repository token file at each call.
  // D#587 bug 101: GH_CONFIG_DIR names the gh config beside the token file (ghConfig.ts), so a gh reached through ANY PATH (the engine's own `export PATH=...; gh ...`) reads the same token. It is set after
  // the given names, so no value of the given environment moves it.
  const baseEnv: Record<string, string> = { ...rt.env, AUTONOMOUS_TEAM_STATE_DIR: stateDir, ...(rt.repoTokenFile === undefined ? {} : { FX_ENGINE_REPO_TOKEN_FILE: rt.repoTokenFile, GH_CONFIG_DIR: ghConfigDirOf(rt.repoTokenFile), ...ghEnv }) };
  // D#587 bug 90, as on the machine host: the engine checkout's `.venv/bin` goes first on the PATH of the host and of the engine scripts it runs (the poll, the ask), when it exists, is trusted and lies inside the checkout.
  // Looked up at each use: the checkout's own deps step may make it after the session starts.
  const hostEnv = (): Record<string, string> => {
    let checkout: string | undefined;
    let slug: string | undefined;
    try {
      const cfg = config();
      checkout = cfg?.repo_checkout;
      slug = cfg?.repo_slug;
    } catch {
      // fx-swallow-ok: a config that cannot be read adds no venv and no repository name; the tick answers `no_session_config` on its own
    }
    const env = withFrontPathDirs(baseEnv, engineVenvDirs(checkout, rt.trust ?? realUserTrust()));
    // D#587 bug 118: the engine's scripts name the repository from `<engine root>/.autonomous-team/config.json` and then `AUTONOMOUS_TEAM_REPO`. On a layout 2 install the engine root is `.fulcrumaxe/engine`, which has no config.json (the
    // project's is at the checkout's `.autonomous-team`), so the team-log poll found no repository and exited before its first `gh` call. The runner already holds a validated slug (the session config), a name and not a credential.
    return slug === undefined ? env : { ...env, AUTONOMOUS_TEAM_REPO: slug };
  };
  const supervisor: Supervisor = createSupervisor({
    stateDir: dir,
    // D#587 bug 23: the host's `--add-dir` and the files it may not edit are the engine's own directory, not the supervisor's `dir` (the engine state is `<dir>/team`).
    engineStateDir: stateDir,
    home: rt.env.HOME ?? dir,
    uid: rt.uid,
    platform: "linux",
    claudePath: rt.claudePath,
    // The VM (or the unit) is the boundary: the host is started directly, and the kill path is its group of programs.
    scopeAvailable: async () => true,
    wrapLaunch: (program, args) => ({ file: program, args }),
    readBridgeState: (): BridgeState | undefined => {
      const c = config();
      return c === undefined ? undefined : { ...c, bridge_enabled: true, operate_enabled: operating, written_at: rt.now() };
    },
    launch: rt.launch,
    get env() {
      return hostEnv();
    },
    redactValues: () => repoTokensSeen,
    secretEnv: () => (secret === undefined ? undefined : { [SUBSCRIPTION_TOKEN_VAR]: secret.toString("latin1") }),
    log,
    emit: (e) => void spool.write(e),
    now: rt.now,
    after: rt.after,
    isAlive: rt.isAlive,
    startTimeOf: rt.startOf,
    isOurHost: (h) => rt.isAlive(h.pid) && h.start_time !== undefined && rt.startOf(h.pid) === h.start_time,
    claimer: { pid: rt.ownPid, start: rt.startOf(rt.ownPid) },
    acquireLock: () => acquireHostLock(dir, rt.uid, { ownPid: rt.ownPid, isAlive: rt.isAlive, startOf: rt.startOf }),
    killHost: rt.killHost,
    killScope: rt.killScope,
    sessionStore: openSessionStore(dir, rt.uid),
    observer: {
      onTurn: (turn) => {
        usageTick(turn);
        ticks?.ticker.onTurn(turn);
      },
      onExit: () => ticks?.ticker.onHostExit(),
      onCompaction: () => ticks?.ticker.onCompaction(),
    },
  });
  void supervisor.stopped.then((reason) => {
    ended = reason;
    wipe();
    ticks?.ticker.close();
    outcomes.close();
    finish();
  });
  /** The ticker, made once the host is up: it needs the repository id the config names. */
  /** The poll over the PATH as it is now: made again only when the PATH changed (a venv appeared), so its one-time log lines stay one-time. */
  function sessionPoller(checkout: string, runProcess: NonNullable<GuestRuntime["runProcess"]>): TeamLogPoller {
    let made: { path: string | undefined; poller: TeamLogPoller } | undefined;
    return {
      run: () => {
        const env = hostEnv();
        if (made === undefined || made.path !== env["PATH"]) made = { path: env["PATH"], poller: createTeamLogPoller({ stateDir, checkout, env, runProcess, redact: redactTokens, log: (line) => void log.write(`engine session team-log poll: ${line}\n`) }) };
        return made.poller.run();
      },
    };
  }
  function startTicks(repoGhId: number, checkout: string): GuestTicks {
    // D#587 bug 119: the engine writes `engine-events.jsonl` into its state directory (`<dir>/team`, AUTONOMOUS_TEAM_STATE_DIR), not into the supervisor's own `dir`; both reads below named `dir` and found no file
    const feed = createAgentFeed({ dir: stateDir, uid: rt.uid });
    const made = createGuestTicks({
      send: (text) => tokenGate.ready() && supervisor.send(text), // D#587 bugs 107/114: a tick waits (bounded) for the repository token (tokenGate.ts)
      touch: () => supervisor.touch(),
      emit: (e) => void spool.write(e),
      now: rt.now,
      after: rt.after,
      settings: () => tickSettingsOf(checkout, rt.uid),
      credentialMode: () => credentialModeOf(supervisor.keySource()),
      repoGhId,
      // the VM or the unit is the boundary; what can stop a command here is the session's own end (a halt is a stop of the session: nothing is applied after it)
      gate: () => (operating ? undefined : "operate_off"),
      answered: openAnsweredStore(dir, rt.uid),
      loopPause: openLoopPauseStore(dir, rt.uid, (line) => void log.write(`engine session ticker: ${line}\n`)),
      agentEvents: feed.poll,
      log: (line) => void log.write(`${line}\n`),
      outcome: (name, ack: EngineCommandAck) => outcomes.write(`${JSON.stringify({ name, ack })}\n`),
      ...(rt.runProcess === undefined
        ? {}
        : {
            // D#587 bug 98b: the same two routes the machine engine host has (commands/engineHost.ts), run in the session's checkout with the host's environment.
            teamLogPoller: sessionPoller(checkout, rt.runProcess),
            raiseHostAsk: (excerpt: string, done: (ok: boolean) => void): void => {
              const hhmm = new Date(rt.now()).toTimeString().slice(0, 5);
              void (rt.runProcess as NonNullable<typeof rt.runProcess>)({ file: "bash", args: [engineScriptRel(checkout, "rotate-team-log.sh") ?? "scripts/rotate-team-log.sh", "comment", askLine(hhmm, excerpt)], cwd: checkout, env: hostEnv(), timeoutMs: 60_000 }).then(done, () => done(false));
            },
          }),
    });
    made.ticker.start();
    return made;
  }

  /**
   * D#587 bug 113: the checkout gets its `origin`, tracking and credential helper (checkoutOrigin.ts) before the host starts, and then its real history in the background. A slug that is missing or not a plain one,
   * or a runtime with no process runner, skips it with one fixed line; a step that fails is logged and never fails the start (the engine then reports the missing remote itself, as before).
   */
  async function giveOrigin(slug: string | undefined, checkout: string): Promise<void> {
    const run = rt.runProcess;
    const url = repoHttpsUrl(slug);
    if (run === undefined || url === undefined) {
      void log.write(`engine session origin: skipped (${run === undefined ? "no process runner" : "no valid repository name in the session config"})\n`);
      return;
    }
    const spec = (made: { file: string; args: string[] }, timeoutMs: number): ProcessSpec => ({ ...made, cwd: checkout, env: hostEnv(), timeoutMs });
    const ok = await run(spec(originArgs(url), 30_000)).catch(() => false);
    void log.write(`engine session origin: ${ok ? "set" : "failed"}\n`);
    if (!ok) return;
    void fetchHistory(run, spec);
  }

  /**
   * D#587 bug 118: the history fetch is the first thing that needs the repository token, and the program starts it before the runner's first `token_put github` (about 15 s after the start), so with a fetch started at once the
   * credential helper found an empty file and git failed with no way to ask. It now waits (bounded, `HISTORY_TOKEN_WAIT_MS`) for the token file to hold something, then fetches; a fetch that fails is tried again
   * (`HISTORY_FETCH_TRIES` in all, `HISTORY_RETRY_MS` apart), and each outcome is one log line that says how it ended and the last of git's own error output (redacted). A session that stops ends the loop.
   */
  async function fetchHistory(run: NonNullable<GuestRuntime["runProcess"]>, spec: (made: { file: string; args: string[] }, timeoutMs: number) => ProcessSpec): Promise<void> {
    const sleepFor = (ms: number): Promise<void> => new Promise((resolve) => void rt.after(ms, resolve));
    const tokenThere = (): boolean => {
      const file = rt.repoTokenFile;
      if (file === undefined) return true;
      try {
        const info = lstatSync(file, { throwIfNoEntry: false });
        return info !== undefined && info.isFile() && info.size > 0;
      } catch {
        // fx-swallow-ok: a file that cannot be examined is the same as no token; the bounded wait below and its one line say so
        return false;
      }
    };
    const waitStart = rt.now();
    while (!tokenThere() && rt.now() - waitStart < (rt.repoTokenWaitMs ?? HISTORY_TOKEN_WAIT_MS)) {
      if (!operating || ended !== undefined) return;
      await sleepFor(HISTORY_TOKEN_POLL_MS);
    }
    if (!tokenThere()) void log.write("engine session origin: history fetch goes ahead with no repository token (none arrived in time)\n");
    for (let attempt = 1; attempt <= HISTORY_FETCH_TRIES; attempt++) {
      if (!operating || ended !== undefined) return;
      let report: ProcessReport | undefined;
      const fetched = await run({ ...spec(fetchArgs(), 15 * 60_000), report: (r) => void (report = r) }).catch(() => false);
      if (fetched) {
        void log.write("engine session origin: history fetch done\n");
        return;
      }
      const tail = report === undefined ? "" : loggableTail(report.stderr, redactTokens);
      void log.write(`engine session origin: history fetch failed (${endingOf(report)}${tail === "" ? "" : `; its error output: ${tail}`}); attempt ${String(attempt)} of ${String(HISTORY_FETCH_TRIES)}\n`);
      if (attempt < HISTORY_FETCH_TRIES) await sleepFor(rt.historyRetryMs ?? HISTORY_RETRY_MS);
    }
  }

  async function tick(kind: (typeof TICK_KINDS)[number], name: string | undefined): Promise<ChannelReply> {
    if (!operating) return fail("stopped");
    if (ended !== undefined) return fail("host_ended", ended);
    let first = false;
    if (!started) {
      const cfg = config();
      if (cfg === undefined) return fail("no_session_config");
      await giveOrigin(cfg.repo_slug, cfg.repo_checkout);
      const result = await supervisor.start();
      if (!result.ok) return fail("refused", result.reason);
      started = first = true;
      ticks = startTicks(Number(cfg.repo_gh_id), cfg.repo_checkout);
    }
    return ticks?.ticker.request(kind, name) === true ? { ok: true, started: first } : fail("bad_request");
  }

  /** The signed command, checked again here (see `guestTicks.ts`), then applied by the ticker. `command_unverified` for everything that does not check out, and for a session with no key pinned for its cloud. */
  function command(raw: unknown): ChannelReply {
    const cfg = config();
    const keyring = cfg?.cloud_origin === undefined ? undefined : keyringFor(cfg.cloud_origin, options.keyrings);
    const verified = cfg?.runner_id === undefined || keyring === undefined ? undefined : verifyCommandWith(raw, { keyring, runnerId: cfg.runner_id, repoGhId: Number(cfg.repo_gh_id), now: new Date(rt.now()) });
    if (verified === undefined) return fail("command_unverified");
    if (!operating) return fail("stopped");
    if (ended !== undefined) return fail("host_ended", ended);
    return ticks === undefined ? fail("host_not_running") : { ok: true, name: ticks.submit(verified) };
  }

  async function stop(reason: ChannelStopReason): Promise<ChannelReply> {
    operating = false;
    wipe(); // before the host is touched: nothing that can still launch it holds the credential
    if (started) await supervisor.stop(reason);
    else {
      supervisor.cleanup();
      outcomes.close();
    }
    finish();
    // `pid` is this program's own: the guest answers before it exits, and the runner confirms it is gone (through the guest agent) before anything is snapshotted
    return { ok: true, survivors: supervisor.survivors(), token_wiped: secret === undefined, pid: rt.ownPid };
  }

  function eventsRead(after: number, file: string, base: string = dir): ChannelReply {
    let fd = -1;
    try {
      // O_NONBLOCK: a FIFO planted at the engine's file name must not hold this synchronous open (and the whole supervisor) until a writer comes; it is then refused by the regular-file check below
      fd = openSync(path.join(base, file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const st = fstatSync(fd);
      if (!st.isFile() || st.uid !== rt.uid || (st.mode & 0o022) !== 0) return { ok: true, lines: [], ends: [], next: 0, reset: false };
      const reset = after > st.size;
      const from = reset ? 0 : after;
      const buf = Buffer.alloc(Math.min(st.size - from, EVENTS_READ_MAX));
      const got = readSync(fd, buf, 0, buf.length, from);
      const whole = buf.subarray(0, buf.subarray(0, got).lastIndexOf(0x0a) + 1);
      // a window with no line end in it (a line longer than the window) would stall the reader for ever: it is handed over as one junk line spanning the window, which the reader judges and drops
      if (whole.length === 0 && got > 0 && got === buf.length && buf.length === EVENTS_READ_MAX) return { ok: true, lines: ["#"], ends: [from + got], next: from + got, reset };
      const lines = whole.toString("utf8").split("\n").slice(0, -1);
      // the end of each line in the FILE's bytes (a line of invalid UTF-8 would not re-encode to its own length, so the reader cannot work this out from the text)
      let end = from;
      const ends = whole.toString("latin1").split("\n").slice(0, -1).map((raw) => (end += raw.length + 1));
      return { ok: true, lines, ends, next: from + whole.length, reset };
    } catch {
      // fx-swallow-ok: no spool yet (nothing has happened) or one that cannot be read safely reads as no events; the caller asks again from where it was
      return { ok: true, lines: [], ends: [], next: after, reset: false };
    } finally {
      if (fd !== -1) closeSync(fd);
    }
  }

  async function request(header: unknown, body?: Buffer): Promise<ChannelReply> {
    if (typeof header !== "object" || header === null || Array.isArray(header)) return fail("bad_request");
    const h = header as Record<string, unknown>;
    const op = h["op"];
    if (typeof op !== "string" || !(CHANNEL_OPS as readonly string[]).includes(op)) return fail("bad_request");
    if (Object.keys(h).some((k) => k !== "op" && !KEYS[op as ChannelOp].includes(k))) return fail("bad_request");
    try {
      switch (op as ChannelOp) {
        case "tick": {
          const kind = h["kind"];
          const name = h["name"];
          const known = (TICK_KINDS as readonly unknown[]).includes(kind);
          const shaped = kind === "checkin" ? typeof name === "string" && ROW_KEY_PATTERN.test(name) : name === undefined;
          return known && shaped ? await tick(kind as (typeof TICK_KINDS)[number], name as string | undefined) : fail("bad_request");
        }
        case "command":
          return command(h["command"]);
        case "stop": {
          const reason = h["reason"] ?? "stopped_by_person";
          return (STOP_REASONS as readonly unknown[]).includes(reason) ? await stop(reason as ChannelStopReason) : fail("bad_request");
        }
        case "events_read": {
          const stream = h["stream"] ?? "events";
          return isInt(h["after"], 0, Number.MAX_SAFE_INTEGER) && (stream === "events" || stream === "outcomes" || stream === "engine") ? stream === "engine" ? eventsRead(h["after"], ENGINE_EVENTS_FILE, stateDir) : eventsRead(h["after"], stream === "events" ? SPOOL_FILE : OUTCOMES_FILE) : fail("bad_request");
        }
        case "token_put": {
          const size = h["size"];
          const name = h["name"];
          if ((name !== "claude" && name !== "github") || !isInt(size, 1, TOKEN_MAX) || body === undefined || body.length !== size || !PRINTABLE.test(body.toString("latin1"))) return fail("bad_request");
          if (!operating) return fail("stopped");
          if (name === "github") {
            if (rt.repoTokenFile === undefined) return fail("refused");
            putRepoToken(body);
            // D#587 bug 101: the same token as gh's own login, so a gh reached through any PATH is signed in. The shim works without it, so a failure is logged (fixed words) and the put stands.
            try {
              writeGhHosts(ghConfigDirOf(rt.repoTokenFile), body, rt.uid);
            } catch {
              // fx-swallow-ok: the fixed line below is the whole failure; the token file (and the shim that reads it) is already in place
              void log.write("fx-engine-supervisor: gh_config_failed (the gh config directory could not be written; only the gh shim signs in)\n");
            }
            repoTokensSeen.push(body.toString("latin1"));
            if (repoTokensSeen.length > 4) repoTokensSeen.shift();
            return { ok: true };
          }
          secret?.fill(0);
          secret = Buffer.from(body);
          return { ok: true };
        }
      }
    } catch {
      // fx-swallow-ok: nothing a handler throws may reach the peer as text; the fixed code is the whole answer
      return fail("internal");
    }
  }

  async function serve(socketPath: string): Promise<{ close(): Promise<void> }> {
    // A socket a dead supervisor left is replaced; anything else at the name (a link, a file) is refused by the listen below.
    if (lstatSync(socketPath, { throwIfNoEntry: false })?.isSocket() === true) unlinkSync(socketPath);
    const server = net.createServer((sock) => void connection(sock));
    server.on("error", () => undefined);
    await listenAtSocket(server, socketPath); // a name over sun_path is reached through its directory, or refused with its length: never cut
    chmodSync(socketPath, 0o600);
    return { close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
  }

  /** One request: frame, optional raw bytes (token_put), one reply frame, close. Every buffer a token passed through is zeroed. */
  async function connection(sock: net.Socket): Promise<void> {
    sock.setTimeout(CONNECTION_IDLE_MS, () => sock.destroy());
    sock.on("error", () => undefined);
    let buf = Buffer.alloc(0);
    const iterator = sock[Symbol.asyncIterator]();
    const take = async (n: number): Promise<Buffer> => {
      while (buf.length < n) {
        const next = await iterator.next();
        if (next.done === true) throw new Error("closed");
        const old = buf;
        buf = Buffer.concat([old, next.value as Buffer]);
        old.fill(0);
        (next.value as Buffer).fill(0);
      }
      const out = Buffer.from(buf.subarray(0, n));
      buf.fill(0, 0, n);
      buf = buf.subarray(n);
      return out;
    };
    let reply: ChannelReply = fail("bad_request");
    let body: Buffer | undefined;
    try {
      const length = (await take(4)).readUInt32BE(0);
      if (length > 0 && length <= FRAME_MAX) {
        const header = JSON.parse((await take(length)).toString("utf8")) as unknown;
        const size = (header as { size?: unknown } | null)?.size;
        if ((header as { op?: unknown } | null)?.op === "token_put" && isInt(size, 1, TOKEN_MAX)) body = await take(size);
        reply = await request(header, body);
      }
    } catch {
      // fx-swallow-ok: a frame that does not parse, or a peer that went away, is `bad_request` (or nothing to answer to)
    } finally {
      body?.fill(0);
      buf.fill(0);
    }
    const out = Buffer.from(JSON.stringify(reply));
    const frame = Buffer.alloc(4 + out.length);
    frame.writeUInt32BE(out.length, 0);
    out.copy(frame, 4);
    sock.end(frame);
  }

  return { request, serve, ended: () => ended, finished: () => finished };
}
