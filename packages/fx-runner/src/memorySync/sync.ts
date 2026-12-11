/**
 * D#601 memory sync, the way up: what Claude Code wrote in the memory directory of this machine's project goes to the cloud's Memory app as proposed cards, which a person opens and approves there. The Memory queue is
 * the consent; nothing sent here is recalled before then. The cloud's Memory app is the source of truth and this directory is a cache.
 *
 * THREAT MODEL. The adversary is whatever wrote the files (an agent, a repository's hooks) and a compromised cloud. At risk: files outside the memory directory, and a secret leaving the machine. So: only `.md` files that
 * are plain files directly inside the directory are opened, with no link followed (`files.ts`); every directory part is checked not to be a link; a file's text goes into a sync message only (strict schema, 1 KiB body) and
 * never into a log line, a path or the ledger; every sentence this module says is fixed, with counts and a file name that passed the protocol's name pattern, and a cloud reply is read by its schema and its words are never repeated.
 * The secret scan and the size rule are the cloud's too; the size rule is applied here first so a long file never travels.
 *
 * The way down (`down.ts`) shares this module's clocks and its one queue: the signed GET goes only when `not_before` has passed, a failed GET takes the same 5, 10, 20, 60 minute ladder, and there is no loop of its own.
 * A restore is due when the daemon starts and after each setup or engine update has seeded the engine's memories (`baselineNow`); it stays due until a GET is answered. Only this daemon ever writes the directory.
 *
 * Pacing. One message at most every five minutes (the cloud enforces it and answers 429 with the seconds to wait; those seconds are the clock, ours only counts down from the time of the reply). Each message holds at
 * most twenty files. A refused or failed send backs off 5, 10, 20, 60 minutes. `pending_full` (twenty cards already wait) holds files back for an hour; a status-only message may still go.
 */
import { createHash } from "node:crypto";
import { MAX_MEMORY_SYNC_FILES, MEMORY_SYNC_MAX_UNSYNCED, MEMORY_SYNC_MIN_INTERVAL_SECONDS, MemorySyncFile, type MemorySyncMessage } from "@fulcrumaxe/runner-protocol";
import type { MemorySyncDownResult, MemorySyncResult } from "../daemon/client.js";
import type { Clock } from "../daemon/lease.js";
import type { BridgedRepo } from "../engineBridge/settings.js";
import { BODY_MAX_BYTES, bodyBytes, kindOf, parseMemoryFile, whyOf } from "./frontmatter.js";
import { applyDown, ensureMemoryDir, type DownCounts } from "./down.js";
import { listMemoryFiles, readMemoryFile, resolveMemoryDir, type MemoryDir } from "./files.js";
import { KNOWN_STATES, loadLedger, saveLedger, unsavedCount, type FileState, type Ledger } from "./ledger.js";

export const CYCLE_MS = 5 * 60_000;
/** A status-only message is sent when nothing else would be, this often, so the delete-server sheet can tell a fresh count from a stale one (it calls a count older than 15 minutes unknown). */
export const STATUS_REFRESH_MS = 10 * 60_000;
export const BACKOFF_MINUTES = [5, 10, 20, 60] as const;
export const PENDING_FULL_HOLD_MS = 60 * 60_000;

/** Every line this module says. None includes file text or cloud text. */
export const SYNC_COPY = {
  noProject: "fx-runner: memory sync: no project is set up on this machine, so nothing is looked at",
  ambiguousProject: "fx-runner: memory sync: more than one project is set up on this machine, so nothing is looked at",
  bridgeUnreadable: "fx-runner: memory sync: the project settings could not be read, so nothing is looked at",
  dirUnsafe: "fx-runner: memory sync: the memory directory is a link or not a directory, so nothing is read",
  ledgerReset: "fx-runner: memory sync: the sync record was damaged and was started again",
  ledgerWrite: "fx-runner: memory sync: the sync record could not be saved",
  scanFailed: "fx-runner: memory sync: the memory directory could not be listed",
  cycleFailed: "fx-runner: memory sync: a check failed and will be tried again",
  capabilityMissing: "fx-runner: memory sync: your workspace did not accept memory sync from this runner; trying again later",
  rateLimited: (minutes: number): string => `fx-runner: memory sync: your workspace asked for a pause; waiting ${minutes} minutes`,
  sendFailed: (minutes: number): string => `fx-runner: memory sync: the send failed; waiting ${minutes} minutes`,
  pendingFull: "fx-runner: memory sync: your workspace has 20 memories waiting for review, so no more are sent until some are decided",
  tooLarge: (n: number): string => `fx-runner: memory sync: ${n} ${n === 1 ? "file is" : "files are"} over 1 KB and ${n === 1 ? "was" : "were"} not sent; shorten ${n === 1 ? "it" : "them"}`,
  refusedSecret: (name: string): string => `fx-runner: memory sync: ${name} looks like it holds a secret and was not sent`,
  refusedInvalid: (name: string): string => `fx-runner: memory sync: ${name} was not accepted (text or size) and will not be sent again unless it changes`,
  skipped: (n: number): string => `fx-runner: memory sync: ${n} ${n === 1 ? "file was" : "files were"} skipped (no frontmatter, no text, or an unsafe entry such as a link or a file with more than one hard link)`,
  sent: (stored: number, known: number, refused: number): string => `fx-runner: memory sync: sent; ${stored} saved for review, ${known} already known, ${refused} not accepted`,
  deletedLocally: (n: number): string => `fx-runner: memory sync: ${n} synced ${n === 1 ? "file was" : "files were"} removed on this machine; the saved ${n === 1 ? "memory is" : "memories are"} untouched`,
  restored: (c: DownCounts): string => `fx-runner: memory sync: restored from your workspace: ${c.written} written, ${c.unchanged} already there, ${c.removed} removed, ${c.conflicts} edited here (your file is kept; the saved text sits beside it as .cloud.md), ${c.keptEdited} edited and no longer saved (kept), ${c.blocked} not written because the name was taken or a file could not be changed, ${c.invalid} not valid`,
  indexRefused: "fx-runner: memory sync: MEMORY.md was not changed (a link, a file with more than one name, unreadable text or too large); the memory files themselves were written",
  indexDamaged: "fx-runner: memory sync: MEMORY.md has a damaged fx-memory block and was not changed; the memory files themselves were written",
  downFailed: (minutes: number): string => `fx-runner: memory sync: asking for the saved memories failed; waiting ${minutes} minutes`,
  replyOdd: "fx-runner: memory sync: the answer named a file that was not sent; it was ignored",
} as const;

export interface MemorySyncDeps {
  stateDir: string;
  uid: number | undefined;
  clock: Clock;
  /** `<home>/.claude`: the engine host is started with HOME only, so this is where the engine's Claude writes; the daemon's own `CLAUDE_CONFIG_DIR` is not consulted. */
  configDir: string;
  /** The repositories this machine runs the engine for (`engine-bridge.json`). */
  repos: () => { ok: true; repos: readonly BridgedRepo[] } | { ok: false };
  /** True once the latest answered hello kept `mem_sync_v1`. */
  accepted: () => boolean;
  send: (message: MemorySyncMessage) => Promise<MemorySyncResult>;
  /** The signed GET of the approved memories of this machine's project. */
  fetchDown: () => Promise<MemorySyncDownResult>;
  say: (line: string) => void;
}

export type CycleOutcome = "no_project" | "unsafe" | "absent" | "not_accepted" | "waiting" | "quiet" | "sent" | "rate_limited" | "refused" | "failed";

export interface MemorySync {
  /** One look and, when due, one send. Never throws. Calls queue: a call while another runs waits for it. */
  cycle(options?: { force?: boolean }): Promise<CycleOutcome>;
  /** Runs `cycle` every five minutes until `signal` aborts, and sooner when `kick` is called. */
  run(signal: AbortSignal): Promise<void>;
  /** Asks for a cycle soon (an engine session ended, a machine job finished). */
  kick(): void;
  /** Records the files now in the directory that the ledger has not seen as the engine's own (after a setup or an engine update seeded them), then restores the saved memories: the engine's seed comes first. */
  baselineNow(): Promise<void>;
}

const sha256Hex = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");

export function createMemorySync(deps: MemorySyncDeps): MemorySync {
  let tail: Promise<unknown> = Promise.resolve();
  let kicked = new AbortController();
  let lastLine = "";
  /** A restore is wanted: at start, and after the engine's seed. Cleared only by an answered GET. */
  let downDue = true;
  const say = (line: string): void => {
    // The same line is not said twice in a row: a state that lasts is one line, not one per cycle.
    if (line === lastLine) return;
    lastLine = line;
    deps.say(line);
  };
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = tail.then(fn, fn);
    tail = next.catch(() => undefined);
    return next;
  };
  const persist = (ledger: Ledger): void => {
    try {
      saveLedger(deps.stateDir, ledger);
    } catch {
      // fx-swallow-ok: the record is only a cache of what was sent; the failure is said in a fixed line and the cloud's own duplicate check holds the line meanwhile
      say(SYNC_COPY.ledgerWrite);
    }
  };

  /** The one repository this runner has a project for, or the fixed word why not. */
  function project(): { repo: BridgedRepo } | { outcome: "no_project" } {
    const found = deps.repos();
    if (!found.ok) say(SYNC_COPY.bridgeUnreadable);
    else if (found.repos.length === 0) say(SYNC_COPY.noProject);
    else if (found.repos.length > 1) say(SYNC_COPY.ambiguousProject);
    else return { repo: found.repos[0]! };
    return { outcome: "no_project" };
  }

  /** Updates the ledger from the directory: new and changed files get a state, vanished synced files are noted. `asEngine`: files the ledger has not seen are the engine's own. */
  function scan(ledger: Ledger, dir: string, asEngine: boolean): { skipped: number } {
    let listing;
    try {
      listing = listMemoryFiles(dir);
    } catch {
      // fx-swallow-ok: said in a fixed line; the ledger is left as it was
      say(SYNC_COPY.scanFailed);
      return { skipped: 0 };
    }
    let skipped = Object.entries(listing.skipped).reduce((n, [reason, c]) => n + (reason === "index" ? 0 : c), 0);
    const baseline = new Set(ledger.baseline);
    const seen = new Set<string>();
    for (const file of listing.files) {
      seen.add(file.name);
      const prior = ledger.files[file.name];
      if (prior !== undefined && prior.size === file.size && prior.mtimeMs === file.mtimeMs && prior.state !== "deleted_locally") continue;
      const read = readMemoryFile(dir, file.name, deps.uid);
      if (read.kind === "gone") continue;
      if (read.kind === "refused") {
        skipped++;
        delete ledger.files[file.name];
        continue;
      }
      const entry = (sha: string | null, state: FileState): void => {
        ledger.files[file.name] = { sha, state, size: file.size, mtimeMs: file.mtimeMs };
      };
      if (read.kind === "too_large") {
        // A file the engine itself seeded is the engine's, however big: the baseline rule comes first, so it never counts as unsaved.
        entry(null, asEngine && prior === undefined ? "baseline" : "too_large");
        continue;
      }
      const sha = sha256Hex(read.bytes);
      // Same words as before (only the time moved), or a synced file that came back: what became of them stands, and they are never sent twice.
      if (prior?.sha === sha) {
        entry(sha, prior.state === "deleted_locally" ? "sent" : prior.state);
        continue;
      }
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(read.bytes);
      } catch {
        // fx-swallow-ok: a file that is not text is counted as skipped in the fixed line
        entry(sha, "skipped");
        skipped++;
        continue;
      }
      const parsed = parseMemoryFile(text);
      if (parsed === undefined || parsed.body === "") {
        entry(sha, "skipped");
        skipped++;
      } else if (parsed.meta.fx_memory_id !== undefined && parsed.meta.fx_sha256 === sha256Hex(parsed.body)) entry(sha, "cloud_copy");
      else if (baseline.has(sha) || (asEngine && prior === undefined)) {
        baseline.add(sha);
        entry(sha, "baseline");
      } else if (bodyBytes(parsed.body) > BODY_MAX_BYTES) entry(sha, "too_large");
      else {
        // The same words under another name, already dealt with, are not sent again.
        const twin = Object.entries(ledger.files).find(([n, e]) => n !== file.name && e.sha === sha && KNOWN_STATES.has(e.state));
        entry(sha, twin?.[1].state ?? "pending");
      }
    }
    let gone = 0;
    for (const [name, entry] of Object.entries(ledger.files)) {
      if (seen.has(name)) continue;
      if (entry.state === "sent" || entry.state === "duplicate") {
        gone++;
        ledger.files[name] = { ...entry, state: "deleted_locally" };
      } else if (entry.state !== "deleted_locally") delete ledger.files[name];
    }
    if (gone > 0) say(SYNC_COPY.deletedLocally(gone));
    ledger.baseline = [...baseline];
    return { skipped };
  }

  /**
   * The next message: up to twenty pending files read again now, each held against the hash the ledger has (a file that changed since the scan waits for the next look). `unsynced` is what stays unsaved if
   * every file in the message is taken; the answer's refusals show up in the next status message.
   */
  function build(ledger: Ledger, dir: string, includeFiles: boolean): MemorySyncMessage {
    const files: MemorySyncFile[] = [];
    if (includeFiles) {
      const pending = Object.entries(ledger.files).filter(([, e]) => e.state === "pending").sort((a, b) => a[1].mtimeMs - b[1].mtimeMs || (a[0] < b[0] ? -1 : 1));
      for (const [name, entry] of pending) {
        if (files.length >= MAX_MEMORY_SYNC_FILES) break;
        const read = readMemoryFile(dir, name, deps.uid);
        if (read.kind !== "bytes" || sha256Hex(read.bytes) !== entry.sha) continue;
        const parsed = parseMemoryFile(read.bytes.toString("utf8"));
        const why = parsed === undefined ? undefined : whyOf(parsed.meta);
        const candidate = parsed === undefined ? undefined : MemorySyncFile.safeParse({ name, sha256: entry.sha, kind: kindOf(parsed.meta), body: parsed.body, ...(why === undefined ? {} : { why }) });
        if (candidate?.success === true) files.push(candidate.data);
        else ledger.files[name] = { ...entry, state: "refused_invalid" };
      }
    }
    return { files, unsynced: Math.max(0, Math.min(unsavedCount(ledger) - files.length, MEMORY_SYNC_MAX_UNSYNCED)) };
  }

  const ladder = (ledger: Ledger): number => BACKOFF_MINUTES[Math.min(ledger.failures++, BACKOFF_MINUTES.length - 1)]!;

  /** One GET and, when it is answered, the writes. Returns the directory as it stands after (a fresh server's is made here). The way down never sends a file's text and says only counts. */
  async function downStep(ledger: Ledger, where: MemoryDir, projectRoot: string): Promise<MemoryDir> {
    const result = await deps.fetchDown();
    const now = deps.clock.now().getTime();
    if (result.kind === "refused") {
      // The send that follows in this cycle meets the same refusal and sets the clock; the restore stays due.
      say(SYNC_COPY.capabilityMissing);
      return where;
    }
    if (result.kind !== "down") {
      const minutes = ladder(ledger);
      ledger.not_before = Math.max(ledger.not_before, now + minutes * 60_000);
      say(SYNC_COPY.downFailed(minutes));
      return where;
    }
    ledger.failures = 0;
    downDue = false;
    let dir = where;
    if (dir.kind === "absent" && result.reply.memories.length > 0) dir = ensureMemoryDir({ configDir: deps.configDir, projectRoot });
    if (dir.kind === "unsafe") say(SYNC_COPY.dirUnsafe);
    if (dir.kind !== "dir") return dir;
    const counts = applyDown({ dir: dir.dir, reply: result.reply, uid: deps.uid });
    if (counts.written + counts.removed + counts.conflicts + counts.keptEdited + counts.blocked + counts.invalid > 0) say(SYNC_COPY.restored(counts));
    if (counts.index === "refused") say(SYNC_COPY.indexRefused);
    else if (counts.index === "damaged") say(SYNC_COPY.indexDamaged);
    // What was written is the cloud's own (`cloud_copy`), what was removed is gone: the ledger learns it now, not at the next look.
    scan(ledger, dir.dir, false);
    return dir;
  }

  function apply(ledger: Ledger, sent: MemorySyncMessage, result: MemorySyncResult, now: number): CycleOutcome {
    const nextStep = (): number => ladder(ledger);
    if (result.kind === "sent") {
      ledger.failures = 0;
      ledger.not_before = now + MEMORY_SYNC_MIN_INTERVAL_SECONDS * 1000;
      ledger.reported_unsynced = sent.unsynced;
      ledger.reported_at = now;
      const names = new Set(sent.files.map((f) => f.name));
      let hold = false;
      for (const f of result.reply.files) {
        const entry = ledger.files[f.name];
        if (!names.has(f.name) || entry === undefined) {
          say(SYNC_COPY.replyOdd);
          continue;
        }
        if (f.result === "stored") entry.state = "sent";
        else if (f.result === "duplicate" || f.result === "previously_rejected") entry.state = f.result;
        else if (f.result === "secret_detected") {
          entry.state = "refused_secret";
          say(SYNC_COPY.refusedSecret(f.name));
        } else if (f.result === "invalid_message" || f.result === "invalid_proposal") {
          entry.state = "refused_invalid";
          say(SYNC_COPY.refusedInvalid(f.name));
        } else {
          // `pending_full` and `scope_unresolved`: the file stays pending and files wait an hour. A file the answer did not name (the day's allowance ran out) stays pending too.
          hold = true;
          if (f.result === "pending_full") say(SYNC_COPY.pendingFull);
        }
      }
      if (hold) ledger.hold_until = now + PENDING_FULL_HOLD_MS;
      if (sent.files.length > 0) say(SYNC_COPY.sent(result.reply.stored, result.reply.already_known, result.reply.refused));
      return "sent";
    }
    if (result.kind === "rate_limited") {
      // The cloud's own seconds are the clock; without them, the ladder.
      const seconds = result.retryAfter ?? nextStep() * 60;
      ledger.not_before = now + seconds * 1000;
      say(SYNC_COPY.rateLimited(Math.max(1, Math.ceil(seconds / 60))));
      return "rate_limited";
    }
    const minutes = nextStep();
    ledger.not_before = now + minutes * 60_000;
    if (result.kind === "refused") {
      say(SYNC_COPY.capabilityMissing);
      return "refused";
    }
    say(SYNC_COPY.sendFailed(minutes));
    return "failed";
  }

  async function cycleOnce(options: { force?: boolean } | undefined, asEngine: boolean): Promise<CycleOutcome> {
    const picked = project();
    if ("outcome" in picked) return picked.outcome;
    const loaded = loadLedger(deps.stateDir, picked.repo.repo_gh_id);
    if (loaded.unreadable) say(SYNC_COPY.ledgerReset);
    const ledger = loaded.ledger;
    let where = resolveMemoryDir({ configDir: deps.configDir, projectRoot: picked.repo.repo_root });
    if (where.kind === "unsafe") {
      say(SYNC_COPY.dirUnsafe);
      return "unsafe";
    }
    // The first look at the directory records what is there as the engine's own; an absent directory ends that look too, so what appears later is Claude's.
    const first = !ledger.initialised;
    ledger.initialised = true;
    // The GET waits for the same clock as a send: after a refused or failed call, and for five minutes after a send.
    const wantDown = (): boolean => downDue && deps.accepted() && deps.clock.now().getTime() >= ledger.not_before;
    if (where.kind === "absent" && !wantDown()) {
      if (first) persist(ledger);
      return "absent";
    }
    if (where.kind === "dir") {
      const { skipped } = scan(ledger, where.dir, asEngine || first);
      if (skipped > 0) say(SYNC_COPY.skipped(skipped));
      const tooLarge = Object.values(ledger.files).filter((e) => e.state === "too_large").length;
      if (tooLarge > 0) say(SYNC_COPY.tooLarge(tooLarge));
    }
    if (!deps.accepted()) {
      persist(ledger);
      return "not_accepted";
    }
    // The engine's seed was recorded above, so the restore comes after it; a fresh server has no directory yet and gets one here.
    if (wantDown()) where = await downStep(ledger, where, picked.repo.repo_root);
    if (where.kind !== "dir") {
      persist(ledger);
      return where.kind;
    }
    const now = deps.clock.now().getTime();
    const hasPending = Object.values(ledger.files).some((e) => e.state === "pending");
    const filesAllowed = now >= ledger.hold_until;
    const reportDue = ledger.reported_unsynced !== unsavedCount(ledger) || now - ledger.reported_at >= STATUS_REFRESH_MS || options?.force === true;
    if (now < ledger.not_before || !((hasPending && filesAllowed) || reportDue)) {
      persist(ledger);
      return now < ledger.not_before ? "waiting" : "quiet";
    }
    const message = build(ledger, where.dir, filesAllowed);
    const outcome = apply(ledger, message, await deps.send(message), deps.clock.now().getTime());
    persist(ledger);
    return outcome;
  }

  const api: MemorySync = {
    cycle: (options) =>
      serial(async () => {
        try {
          return await cycleOnce(options, false);
        } catch {
          // fx-swallow-ok: a cycle that threw is said in a fixed line and tried again on the next turn
          say(SYNC_COPY.cycleFailed);
          return "failed";
        }
      }),
    baselineNow: () =>
      serial(async () => {
        downDue = true;
        try {
          await cycleOnce(undefined, true);
        } catch {
          // fx-swallow-ok: the baseline is a convenience; a failure is said in a fixed line and the next cycle looks again
          say(SYNC_COPY.cycleFailed);
        }
      }),
    kick: () => kicked.abort(),
    async run(signal) {
      while (!signal.aborted) {
        // The controller is renewed before the cycle, so a kick during the cycle ends the next sleep at once.
        kicked = new AbortController();
        await api.cycle();
        await deps.clock.sleep(CYCLE_MS, AbortSignal.any([signal, kicked.signal]));
      }
    },
  };
  return api;
}
