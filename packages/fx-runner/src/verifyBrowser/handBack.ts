import type { RefusalList, RefusalRecord } from "./refusals.js";

/**
 * D#6: a pass that lacks evidence the cloud will ask for is handed back to the tester, so it can still do the check. This only asks again. It judges nothing:
 * the cloud's own rule (`isEvidencedPass`) reads the answer exactly as before, and after the last hand-back the words are kept as the tester gave them.
 */

/** How many times one job hands an answer back. */
export const MAX_HAND_BACKS = 2;

export interface Observed {
  /** The journeys our cloud says need a reload. */
  needsReload: ReadonlySet<string>;
  /** State-changing requests the browser counted during the journey. A view-only journey that wrote needs a reload too. */
  writes: (journey: string) => number;
  /** Reloads since the journey's last counted write. */
  reloads: (journey: string) => number;
  /** Whether the fact was read after the journey's last reload. */
  readAfterReload: (journey: string, fact: string) => boolean;
  /** Where points are saved: whether the fact was read on a page loaded after the journey's last action. It is what the cloud asks of a change the browser keeps. */
  readAfterAction?: (journey: string, fact: string) => boolean;
  /** Whether the tester acted on the page in the journey. */
  acted?: (journey: string) => boolean;
}

interface Answered {
  id: string;
  result: string;
  reloaded: boolean;
  undo_checked: boolean;
  put_back_by_server?: boolean;
  judged_without_acting?: boolean;
  kept?: string;
  steps: Array<{ did: string; dom_fact: string }>;
}

/** What each passed journey still lacks, one line a journey; empty when nothing is missing. Journey ids and our own words only. */
export function missingEvidence(journeys: readonly Answered[], seen: Observed): string[] {
  const lines: string[] = [];
  for (const j of journeys) {
    if (j.result !== "pass") continue;
    const lacks: string[] = [];
    if (seen.needsReload.has(j.id) || seen.writes(j.id) > 0) {
      if (seen.reloads(j.id) === 0) lacks.push("no reload after the last change, followed by a read of the page");
      else if (!j.steps.some((s) => seen.readAfterReload(j.id, s.dom_fact))) lacks.push("no step quotes a page fact read after the reload with nothing typed, chosen or keyed since it");
      else if (!j.reloaded) lacks.push('"reloaded" is false');
    }
    // A point the tester acted on and says it changed nothing is asked for the same read: the cloud passes a backed-out change only from one.
    if (lacks.length === 0 && (j.kept === "browser" || (j.kept === "nothing" && seen.acted?.(j.id) === true)) && seen.writes(j.id) === 0 &&seen.readAfterAction !== undefined && !j.steps.some((s) => seen.readAfterAction!(j.id, s.dom_fact))) {
      lacks.push("no step quotes a page fact read after a reload with nothing clicked or typed since");
    }
    if (!j.undo_checked && j.put_back_by_server !== true) lacks.push("the undo check");
    if (!j.steps.some((s) => s.did.trim() !== "")) lacks.push("no step saying what you did and what the page showed");
    if (lacks.length > 0) lines.push(`${j.id}: ${lacks.join("; ")}`);
  }
  return lines;
}

/** The journey each line of `missingEvidence` names. */
export const lackingIds = (lines: readonly string[]): ReadonlySet<string> => new Set(lines.map((line) => line.slice(0, line.indexOf(":"))));

/** An answer as the server writes it: the tester's journeys with the server's own facts beside them. */
/** Why a fault the tester reported cannot be relied on: what it looked at was cut off, or had words hidden from it. */
export type SeenFailUnsure = "page_too_large" | "text_hidden" | "text_unseen";

export interface Written {
  journeys: Array<Answered & { console_errors: number; /** Set by the server only, on a `blocked` it made of a reported `fail`. */ seen_fail_unsure?: SeenFailUnsure; /** Set by the server only, on a `blocked` reported while a text on the page could not be seen. */ unseen_text?: true; /** The tester's own quote of a fault a person can see; read and removed before the answer is written. */ visible_fault?: string }>;
  writes_seen?: Record<string, number>;
  reloads_seen?: Record<string, number>;
  /** Sandbox only: the journeys where a quoted page fact was read after a reload that came after the journey's first action. */
  seen_after_reload?: string[];
  /** Sandbox only: the journeys with no change where a quoted page fact was read after the journey's own last reload. */
  seen_on_reload?: string[];
  /** Sandbox only: the journeys where the tester acted on the page. */
  acted?: string[];
  refusals?: RefusalRecord;
}

const merged = (a: Record<string, number> | undefined, b: Record<string, number> | undefined, ids: ReadonlySet<string> | undefined, pick: (x: number, y: number) => number): Record<string, number> | undefined => {
  if (a === undefined) return b;
  const out: Record<string, number> = { ...b };
  for (const [id, n] of Object.entries(a)) if (ids === undefined || ids.has(id)) out[id] = out[id] === undefined ? n : pick(n, out[id]);
  return Object.keys(out).length === 0 ? undefined : out;
};

/** Every entry of both, so one that was recorded stays recorded. */
function bothLists(a: RefusalList | undefined, b: RefusalList | undefined): RefusalList {
  const key = (e: RefusalList["entries"][number]) => `${e.method} ${e.path} ${e.kind} ${e.why}`;
  const entries = new Map((a?.entries ?? []).map((e) => [key(e), e]));
  for (const e of b?.entries ?? []) entries.set(key(e), { ...e, count: Math.max(e.count, entries.get(key(e))?.count ?? 0) });
  const wrote = [...new Set([...(a?.wrote ?? []), ...(b?.wrote ?? [])])];
  return { entries: [...entries.values()], more: (a?.more ?? false) || (b?.more ?? false), ...(a?.saved === true || b?.saved === true ? { saved: true as const, wrote } : {}) };
}

/**
 * `after` with the browser's facts from `before` wherever those count more against a pass, for the journeys in `ids` (all of them when undefined). After a hand-back a later fact
 * must never make an earlier answer easier to accept: writes are never lowered or dropped, reloads never raised, and a refusal once recorded stays.
 */
export function stricter<T extends Written>(before: Written, after: T, ids?: ReadonlySet<string>): T {
  const writes = merged(before.writes_seen, after.writes_seen, ids, Math.max);
  const reloads = merged(before.reloads_seen, after.reloads_seen, ids, Math.min);
  let refusals = after.refusals;
  if (before.refusals !== undefined) {
    const now = refusals ?? before.refusals;
    const journeys = { ...now.journeys };
    for (const [id, list] of Object.entries(before.refusals.journeys)) if (ids === undefined || ids.has(id)) journeys[id] = bothLists(list, now.journeys[id]);
    refusals = { ...now, journeys, outside: bothLists(before.refusals.outside, now.outside) };
  }
  // Never added for a journey the earlier answer did not have it for.
  const still = (kept: string[] | undefined, now: string[] | undefined) => (kept === undefined ? now : now?.filter((id) => (ids !== undefined && !ids.has(id)) || kept.includes(id)));
  const seen = still(before.seen_after_reload, after.seen_after_reload);
  const onReload = still(before.seen_on_reload, after.seen_on_reload);
  // What was once done is never taken back.
  const acted = before.acted === undefined ? after.acted : [...new Set([...before.acted, ...(after.acted ?? [])])];
  return { ...after, ...(acted === undefined ? {} : { acted }), ...(writes === undefined? {} : { writes_seen: writes }), ...(reloads === undefined ? {} : { reloads_seen: reloads }), ...(seen === undefined ? {} : { seen_after_reload: seen }), ...(onReload === undefined ? {} : { seen_on_reload: onReload }),...(refusals === undefined ? {} : { refusals }) };
}

/**
 * The journeys a submit did not call a pass; "all" when what it said cannot be read. The envelope is read as `groundAnswer` reads it, an object or its JSON text. A call with no
 * envelope said nothing, so it names none.
 */
export function notPassed(args: unknown): ReadonlySet<string> | "all" {
  let envelope = (args as { envelope?: unknown } | null | undefined)?.envelope;
  if (envelope === undefined) return new Set();
  if (typeof envelope === "string") {
    try {
      envelope = JSON.parse(envelope);
    } catch {
      // fx-swallow-ok: text that is not JSON cannot be read, which is the strict answer
      return "all";
    }
  }
  const journeys = (envelope as { journeys?: unknown } | null)?.journeys;
  if (!Array.isArray(journeys)) return "all";
  const ids = new Set<string>();
  for (const j of journeys as Array<{ id?: unknown; result?: unknown } | null>) {
    if (typeof j?.id !== "string") return "all";
    if (j.result !== "pass") ids.add(j.id);
  }
  return ids;
}

/** Takes back the passes the tester no longer claims: they become "blocked" with no evidence. Never "fail", which only an accepted answer may say. */
export function withdraw<T extends Written>(answer: T, ids: ReadonlySet<string> | "all"): T {
  return { ...answer, journeys: answer.journeys.map((j) => (j.result === "pass" && (ids === "all" || ids.has(j.id)) ? { ...j, result: "blocked", steps: [], undo_checked: false, reloaded: false } : j)) };
}

/** D#6: `unchanged`: the lacking journeys the tester says changed nothing. Their result is not there after a reload, so no reload that lacks it is a fault. */
export const handBackText = (lines: readonly string[], unchanged: readonly string[] = []): string =>
  `Not final yet. These passes lack evidence:\n${lines.join("\n")}\nFor each one: call begin_journey with its id, do what is missing, then submit_answer again with every journey. A reload counts only when you read the page again after it and quote what you read. ${unchanged.length === 0 ? "If" : `For ${unchanged.join(", ")}, which you say changed nothing, judge the result by what you read right after your action: the read after the reload shows that nothing was kept or changed that the journey does not say is there, and a dialog, menu or question that is closed then is no fault. Where the journey itself says what is there after a reload, that must be on the page then; if it is not, the answer is "fail". For a journey not named here: if`} the page does not show the result after the reload, "fail" is the right answer; if you cannot tell, "blocked" is. Both are good answers. Never state a reload or an undo check you did not do.`;
