import type { FactRead, FactReads } from "./acts.js";
import { FAULTS_MAX } from "./acts.js";
/**
 * D#749 V2c-2a: what the page actually showed the model, kept as the server returned it (cleaned and cut, before the fence), one log per journey. The answer is
 * checked against the journey's own log, so a fact the model quotes has to be page text the server really handed over while that journey was being checked.
 */
/**
 * The browser-call budget grows with the journeys the job holds: 30 calls for each, never under 90 and never over 600. The 30-minute `MAX_JOB_MS` stays the hard bound. The server
 * learns each journey when its `begin_journey` call arrives, so the budget is worked out from the distinct journeys begun so far.
 */
export const CALLS_PER_JOURNEY = 30;
export const MIN_CALLS = 150; // a 3-journey check ran out of calls at 90
export const MAX_CALLS = 600;
export function callBudget(journeys: number): number {
  return Math.min(MAX_CALLS, Math.max(MIN_CALLS, journeys * CALLS_PER_JOURNEY));
}
export const MAX_JOB_MS = 30 * 60 * 1000;
export const MAX_CONSOLE_KEPT = 5;

const NUMBER_TOKEN = /-?\d[\d,]*(?:\.\d+)?/g;

/** Case-folded text with one space between words: how a quoted fact is compared with the log. */
export function norm(text: string): string {
  return text.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

/** Every number written in a text, as a number (`1,204.5` is 1204.5). */
export function numbersIn(text: string): number[] {
  return [...text.matchAll(NUMBER_TOKEN)].map((m) => Number(m[0].replace(/,/g, ""))).filter((n) => Number.isFinite(n));
}

interface Scope {
  seen: string[];
  /** For each entry of `seen`, how many reloads the browser had performed when it was read. */
  at: number[]; changed: number[];
  /** The piece came from a look at the page that left nothing out. */
  whole: boolean[];
  nums: Set<number>;
  /** The page's console errors while this journey was current, without those the browser logs for a request that was refused; `refused` counts those. */
  errors: number;
  refused: number;
  lines: string[];
  /** The kinds of failed load and page error (acts.ts), each once, the first few. */
  faults: string[];
}

export class Trace {
  private readonly scopes = new Map<string, Scope>();
  private current: Scope | undefined;
  private calls = 0;

  constructor(private readonly startedAt: number) {}

  /** Starts a journey's log, or switches back to one already started. Facts are checked against that journey's log only. */
  begin(id: string): void {
    let scope = this.scopes.get(id);
    if (scope === undefined) {
      scope = { seen: [], at: [], changed: [], whole: [], nums: new Set(), errors: 0, refused: 0, lines: [], faults: [] };
      this.scopes.set(id, scope);
    }
    this.current = scope;
  }
  started(): boolean {
    return this.current !== undefined;
  }
  /**
   * Records page content the model was shown, in the current journey's log. Only what the page held goes here: never a tool's input (a path, a wait text), never our
   * own status words or labels, or the model could write its own evidence by asking for it.
   */
  observe(text: string, reloads = 0, changed = 0, whole = false): void {
    if (this.current === undefined) return;
    // Nothing may be quoted across a place where something was left out or masked, so each stretch between two marks is seen on its own.
    for (const piece of text.split(/\[(?:covered|redacted)\]/)) {
      this.current.seen.push(norm(piece));
      this.current.at.push(reloads);
      this.current.changed.push(changed);
      this.current.whole.push(whole);
    }
    for (const n of numbersIn(text)) this.current.nums.add(n);
  }
  sawFact(journey: string, fact: string): boolean {
    const f = norm(fact);
    return f !== "" && (this.scopes.get(journey)?.seen.some((s) => s.includes(f)) ?? false);
  }
  /** Whether the fact was read, in this journey, once the browser had performed `reloads` reloads: that is, after the reload that made the count. */
  sawFactSince(journey: string, fact: string, reloads: number): boolean {
    const f = norm(fact);
    const scope = this.scopes.get(journey);
    return f !== "" && scope !== undefined && scope.seen.some((s, i) => scope.at[i]! >= reloads && s.includes(f));
  }
  /** Whether anything at all was read, in this journey, once the browser had performed `reloads` reloads. */
  readSince(journey: string, reloads: number): boolean {
    return this.scopes.get(journey)?.at.some((at) => at >= reloads) ?? false;
  }
  /** Whether the fact was read on a page loaded after the latest write at that moment, with at least `acts` writing acts of the journey done by then (`observe`'s `changed`). */
  sawFactAfterChange(journey: string, fact: string, acts: number): boolean {
    const f = norm(fact);
    const scope = this.scopes.get(journey);
    return f !== "" && scope !== undefined && scope.seen.some((s, i) => scope.changed[i]! >= acts && s.includes(f));
  }
  /**
   * The fact in what was read before the journey's first act (`first`, a mark), after its last act on the same page, and on a page loaded again after that
   * (`last`: the mark and the reload count when it acted). Without an act everything read is before.
   */
  factReads(journey: string, fact: string, acted?: { first: number; last: number; reloads: number }): FactReads {
    const f = norm(fact);
    const scope = this.scopes.get(journey);
    const read = (take: (i: number) => boolean): FactRead => {
      // An empty piece is no read: a page wholly covered or blank says nothing about what is not there.
      const had = scope?.seen.flatMap((s, i) => (s !== "" && take(i) ? [i] : [])) ?? [];
      if (f !== "" && had.some((i) => scope!.seen[i]!.includes(f))) return "seen";
      // Only a look that left nothing out can say "not there": a waited-for line, one element's text, a cut list or a masked page cannot.
      return had.some((i) => scope!.whole[i]) ? "absent" : "unread";
    };
    if (acted === undefined) return { before: read(() => true), after: "unread", reloaded: "unread" };
    return {
      before: read((i) => i < acted.first),
      between: read((i) => i >= acted.first && i < acted.last),
      after: read((i) => i >= acted.last && scope!.at[i]! <= acted.reloads),
      reloaded: read((i) => i >= acted.last && scope!.at[i]! > acted.reloads),
    };
  }
  /** How much has been read in this journey; `sawFactFrom` looks only at what came after such a mark. */
  mark(journey: string): number {
    return this.scopes.get(journey)?.seen.length ?? 0;
  }
  sawFactFrom(journey: string, fact: string, mark: number): boolean {
    const f = norm(fact);
    return f !== "" && (this.scopes.get(journey)?.seen.slice(mark).some((s) => s.includes(f)) ?? false);
  }
  sawNumber(journey: string, n: number): boolean {
    return this.scopes.get(journey)?.nums.has(n) ?? false;
  }
  /** Counts a browser call; false once the budget of calls (which grows with the journeys begun) is used. */
  takeCall(): boolean {
    this.calls += 1;
    return this.calls <= callBudget(this.scopes.size);
  }
  expired(now: number): boolean {
    return now - this.startedAt > MAX_JOB_MS;
  }
  /** Kept with the journey that is current when the browser reports it. What is logged before any journey begins is no journey's. */
  console(type: string, text: string, refusedLoad = false): void {
    const scope = this.current;
    if (scope === undefined) return;
    if (type === "error") scope[refusedLoad ? "refused" : "errors"] += 1;
    // Refused loads are counted only, so they cannot push the page's own errors out of the few lines kept.
    if (!refusedLoad && scope.lines.length < MAX_CONSOLE_KEPT) scope.lines.push(`${type}: ${text.slice(0, 200)}`);
  }
  /** The current journey's console, as the tester may read it. */
  /** Kept with the current journey, each kind once. */
  fault(kind: string): void {
    const kept = this.current?.faults;
    if (kept !== undefined && kept.length < FAULTS_MAX && !kept.includes(kind)) kept.push(kind);
  }
  faultsOf(journey: string): readonly string[] {
    return this.scopes.get(journey)?.faults ?? [];
  }
  consoleHere(): { errors: number; refused: number; lines: readonly string[] } {
    return this.current ?? { errors: 0, refused: 0, lines: [] };
  }
  errorsOf(journey: string): number {
    return this.scopes.get(journey)?.errors ?? 0;
  }
  /** The journey's first console error that was kept, for whoever reads the stored result. */
  firstErrorOf(journey: string): string | undefined {
    return this.scopes.get(journey)?.lines.find((line) => line.startsWith("error: "))?.slice("error: ".length);
  }
}
