/**
 * D#601 memory sync: the runner's own record of what became of each memory file, in the state directory (`memory-sync.json`, 0600, one writer, replaced by temp file and rename). It holds file names, hashes, one
 * fixed word per file and two clocks, never a byte of a file's text. A file whose hash was sent, refused or known is never sent again; a changed hash is a new attempt.
 */
import { readPrivateFile, writePrivateFile } from "../config.js";

/**
 * `pending`: new or changed, not sent yet. `sent`: the cloud stored it as a proposed card. `duplicate` and `previously_rejected`: the cloud already knows these words. `refused_secret`, `refused_invalid`: the cloud refused it.
 * `too_large`: the body is over 1 KiB, never sent. `baseline`: byte-equal to what the engine seeded. `cloud_copy`: a file the cloud wrote down and nobody edited. `skipped`: no readable frontmatter or no body.
 * `deleted_locally`: a file that was sent and is gone from the machine; the card is untouched.
 */
export type FileState = "pending" | "sent" | "duplicate" | "previously_rejected" | "refused_secret" | "refused_invalid" | "too_large" | "baseline" | "cloud_copy" | "skipped" | "deleted_locally";

/** A hash the cloud has dealt with: while a file keeps it, the file is not sent again. */
export const KNOWN_STATES: ReadonlySet<FileState> = new Set(["sent", "duplicate", "previously_rejected", "refused_secret", "refused_invalid"]);
/** What the delete-server sheet counts as not saved: written on this machine, not in the cloud, and not going to get there by itself. */
export const UNSAVED_STATES: ReadonlySet<FileState> = new Set(["pending", "too_large", "refused_secret"]);

export interface FileEntry {
  /** sha256 of the file bytes; null when the file was too big to read (it is then judged by size and time alone). */
  sha: string | null;
  state: FileState;
  size: number;
  mtimeMs: number;
}
export interface Ledger {
  v: 1;
  repo_gh_id: number;
  /** False until the first look at the directory: that look records what is there as the engine's own. */
  initialised: boolean;
  baseline: string[];
  files: Record<string, FileEntry>;
  /** No message of any kind before this time (epoch ms): the cloud's five-minute limit and its answers to a refused or failed send. */
  not_before: number;
  /** No file is sent before this time: twenty cards already wait for review. A status-only message may still go. */
  hold_until: number;
  /** How many failed sends in a row (the step of the 5, 10, 20, 60 minute ladder). */
  failures: number;
  reported_unsynced: number | null;
  reported_at: number;
}

export const FILE_NAME = "memory-sync.json";

export const freshLedger = (repoGhId: number): Ledger => ({ v: 1, repo_gh_id: repoGhId, initialised: false, baseline: [], files: Object.create(null) as Record<string, FileEntry>, not_before: 0, hold_until: 0, failures: 0, reported_unsynced: null, reported_at: 0 });

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const STATES = new Set<string>(["pending", "sent", "duplicate", "previously_rejected", "refused_secret", "refused_invalid", "too_large", "baseline", "cloud_copy", "skipped", "deleted_locally"]);

/** The ledger for `repoGhId`, a fresh one when there is none or it is another repository's, and `unreadable` when the file is damaged (the caller says so and starts fresh). */
export function loadLedger(stateDir: string, repoGhId: number): { ledger: Ledger; unreadable: boolean } {
  let text: string | undefined;
  try {
    text = readPrivateFile(stateDir, FILE_NAME);
  } catch {
    // fx-swallow-ok: a file that cannot be read safely is reported as `unreadable` by the caller, which starts a fresh ledger
    return { ledger: freshLedger(repoGhId), unreadable: true };
  }
  if (text === undefined) return { ledger: freshLedger(repoGhId), unreadable: false };
  try {
    const raw: unknown = JSON.parse(text);
    if (!isRecord(raw) || raw.v !== 1 || !isRecord(raw.files) || !Array.isArray(raw.baseline)) throw new Error("shape");
    if (raw.repo_gh_id !== repoGhId) return { ledger: freshLedger(repoGhId), unreadable: false };
    // No prototype: a stored name such as `__proto__` is then an ordinary key, never the object's own prototype.
    const files: Record<string, FileEntry> = Object.create(null) as Record<string, FileEntry>;
    for (const [name, e] of Object.entries(raw.files)) {
      if (isRecord(e) && typeof e.state === "string" && STATES.has(e.state) && (typeof e.sha === "string" || e.sha === null) && typeof e.size === "number" && typeof e.mtimeMs === "number") {
        files[name] = { sha: e.sha, state: e.state as FileState, size: e.size, mtimeMs: e.mtimeMs };
      }
    }
    const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
    return {
      ledger: {
        v: 1,
        repo_gh_id: repoGhId,
        initialised: raw.initialised === true,
        baseline: raw.baseline.filter((s): s is string => typeof s === "string" && /^[0-9a-f]{64}$/.test(s)),
        files,
        not_before: num(raw.not_before),
        hold_until: num(raw.hold_until),
        failures: num(raw.failures),
        reported_unsynced: typeof raw.reported_unsynced === "number" ? raw.reported_unsynced : null,
        reported_at: num(raw.reported_at),
      },
      unreadable: false,
    };
  } catch {
    // fx-swallow-ok: a damaged ledger is reported as `unreadable` by the caller, which starts a fresh one
    return { ledger: freshLedger(repoGhId), unreadable: true };
  }
}

export const saveLedger = (stateDir: string, ledger: Ledger): void => writePrivateFile(stateDir, FILE_NAME, `${JSON.stringify(ledger)}\n`);

export const unsavedCount = (ledger: Ledger): number => Object.values(ledger.files).filter((e) => UNSAVED_STATES.has(e.state)).length;
