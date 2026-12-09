/**
 * What the claim loop did, said where a person debugging a live machine can see it (D#587 live E2E bug 20): a journal line when a wake arrives and
 * when a claim's answer changes, and a small record of the last wake and the last claim that `fx-runner doctor` prints.
 *
 * Only closed values go in: a job's role and task kind, a run id, a refusal code, a wake source. Never a token, a prompt, a job payload or text the cloud
 * sent (a cloud error code is kept only when it is a short lower-case word, else it is `other`). A run of identical "none" answers is one line, then a count
 * every `SUMMARY_EVERY_MS`, so an idle runner's journal does not grow with every poll.
 */
import { EngineStateError, readJsonNoFollow, writeJsonAtomic } from "../engineBridge/stateFiles.js";
import type { PollEvent } from "./pollLoop.js";

export const LAST_CLAIM_FILE = "last-claim.json";
/** An unchanged answer is summed up in one line this often. */
export const SUMMARY_EVERY_MS = 10 * 60_000;
/** The record is rewritten no more often than this for an unchanged answer. */
export const RECORD_EVERY_MS = 60_000;

export type ClaimResult = "claimed" | "none" | "refused" | "error";

export interface ClaimRecord {
  at: string;
  result: ClaimResult;
  jobKind?: string;
  runId?: string;
  code?: string;
}

export interface LastClaimRecord {
  version: 1;
  /** The last wake the loop acted on, and what raised it (`epoch`, `due`, `no_baseline` or `safety`). */
  wake?: { at: string; source: string };
  claim?: ClaimRecord;
}

const WAKE_SOURCES: readonly string[] = ["epoch", "due", "no_baseline", "safety"];
const RESULTS: readonly string[] = ["claimed", "none", "refused", "error"];
const CODE_SHAPE = /^[a-z][a-z0-9_]{0,39}$/;
const RUN_ID_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;
const KIND_SHAPE = /^[a-z0-9_./-]{1,80}$/;

/** A code from outside is kept only in the shape of a closed code; anything else is `other`. */
function safeCode(code: string | undefined): string | undefined {
  if (code === undefined) return undefined;
  return CODE_SHAPE.test(code) ? code : "other";
}

function isIso(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

/** Reads the record, or undefined when it is absent, a link, unsafe or not in the record's shape (each field is checked again; nothing is trusted from the file). */
export function readLastClaim(stateDir: string, uid: number | undefined): LastClaimRecord | undefined {
  if (uid === undefined) return undefined;
  let raw: unknown;
  try {
    raw = readJsonNoFollow(stateDir, LAST_CLAIM_FILE, uid);
  } catch (error) {
    if (error instanceof EngineStateError) return undefined; // fx-swallow-ok: an unsafe or damaged record is shown as "none recorded"
    throw error;
  }
  if (raw === null || typeof raw !== "object") return undefined;
  const o = raw as { wake?: { at?: unknown; source?: unknown } | null; claim?: { at?: unknown; result?: unknown; jobKind?: unknown; runId?: unknown; code?: unknown } | null };
  const out: LastClaimRecord = { version: 1 };
  if (o.wake !== undefined && o.wake !== null && isIso(o.wake.at) && typeof o.wake.source === "string" && WAKE_SOURCES.includes(o.wake.source)) out.wake = { at: o.wake.at, source: o.wake.source };
  const c = o.claim;
  if (c !== undefined && c !== null && isIso(c.at) && typeof c.result === "string" && RESULTS.includes(c.result)) {
    out.claim = {
      at: c.at,
      result: c.result as ClaimResult,
      ...(typeof c.jobKind === "string" && KIND_SHAPE.test(c.jobKind) ? { jobKind: c.jobKind } : {}),
      ...(typeof c.runId === "string" && RUN_ID_SHAPE.test(c.runId) ? { runId: c.runId } : {}),
      ...(typeof c.code === "string" && CODE_SHAPE.test(c.code) ? { code: c.code } : {}),
    };
  }
  return out.wake === undefined && out.claim === undefined ? undefined : out;
}

/** The words for one claim answer: `claimed <kind> <run>`, `none`, `refused <code>`, `error <code>`. */
export function describeClaim(claim: ClaimRecord): string {
  if (claim.result === "claimed") return `claimed${claim.jobKind === undefined ? "" : ` ${claim.jobKind}`}${claim.runId === undefined ? "" : ` ${claim.runId}`}`;
  if (claim.result === "none") return "none";
  return `${claim.result} ${claim.code ?? "unknown"}${claim.runId === undefined ? "" : ` ${claim.runId}`}`;
}

/** What `doctor` prints about the record: the last wake and the last claim, each with its time. */
export function lastClaimLines(record: LastClaimRecord | undefined): { wake: string; claim: string } {
  return {
    wake: record?.wake === undefined ? "none recorded" : `${record.wake.source} at ${record.wake.at}`,
    claim: record?.claim === undefined ? "none recorded" : `${describeClaim(record.claim)} at ${record.claim.at}`,
  };
}

export interface ClaimJournalDeps {
  stateDir: string;
  uid: number | undefined;
  now: () => number;
  /** One journal line (the caller adds its own prefix). */
  say: (line: string) => void;
}

export interface ClaimJournal {
  note(event: PollEvent): void;
}

interface Answer {
  result: ClaimResult;
  jobKind?: string | undefined;
  runId?: string | undefined;
  code?: string | undefined;
}

/** The claim answer an event stands for, or undefined for an event that is not one (a job error, a held-back change, the wake fallback). */
function answerOf(event: PollEvent): Answer | undefined {
  switch (event.event) {
    case "idle":
    case "rate_limited":
      return { result: "none" };
    case "claimed":
      return { result: "claimed", jobKind: event.jobKind, runId: event.runId };
    case "discarded":
      return { result: "refused", code: "discarded", runId: event.runId };
    case "refused":
      return { result: "refused", code: event.reason, runId: event.runId };
    case "sandbox_unavailable":
      return { result: "refused", code: safeCode(event.reason) };
    case "error":
      return { result: "error", code: safeCode(event.code) ?? `http_${event.status}` };
    default:
      return undefined;
  }
}

export function createClaimJournal(deps: ClaimJournalDeps): ClaimJournal {
  let record: LastClaimRecord = { version: 1 };
  let lastKey: string | undefined;
  let repeats = 0;
  let lastSaid = 0;
  let lastWritten = 0;
  let pendingWake: string | undefined;

  const save = (): void => {
    lastWritten = deps.now();
    if (deps.uid === undefined) return;
    try {
      writeJsonAtomic(deps.stateDir, LAST_CLAIM_FILE, record, deps.uid);
    } catch {
      // fx-swallow-ok: the record is a debugging aid; a write that fails (the directory is not ours, the disk is full) never stops claiming, and the error text is not logged
    }
  };
  const iso = (): string => new Date(deps.now()).toISOString();

  return {
    note(event) {
      if (event.event === "wake_claim") {
        pendingWake = event.reason;
        record = { ...record, wake: { at: iso(), source: event.reason } };
        deps.say(`wake received (${event.reason}); claiming`);
        save();
        return;
      }
      const answer = answerOf(event);
      if (answer === undefined) return;
      const key = `${answer.result}:${answer.code ?? ""}`;
      const now = deps.now();
      const changed = key !== lastKey || answer.result === "claimed";
      const after = pendingWake;
      pendingWake = undefined;
      const claim: ClaimRecord = { at: iso(), result: answer.result, ...(answer.jobKind === undefined ? {} : { jobKind: answer.jobKind }), ...(answer.runId === undefined ? {} : { runId: answer.runId }), ...(answer.code === undefined ? {} : { code: answer.code }) };
      if (changed || after !== undefined) {
        // A run of repeats the last state had is closed with its count first, so the journal never loses how long it held.
        if (repeats > 0) deps.say(`claim: ${repeats} identical answers before this`);
        deps.say(`claim attempt${after === undefined ? "" : ` after wake (${after})`}: ${describeClaim(claim)}`);
        repeats = 0;
        lastSaid = now;
        lastKey = key;
        record = { ...record, claim };
        save();
        return;
      }
      repeats += 1;
      if (now - lastSaid >= SUMMARY_EVERY_MS) {
        deps.say(`claim: ${describeClaim(claim)} (${repeats} identical answers in the last ${Math.round((now - lastSaid) / 60_000)} min)`);
        repeats = 0;
        lastSaid = now;
      }
      if (now - lastWritten >= RECORD_EVERY_MS) {
        record = { ...record, claim };
        save();
      }
    },
  };
}
