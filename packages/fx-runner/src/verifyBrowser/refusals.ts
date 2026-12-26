/**
 * D#6 P4c: which requests were refused while each journey was checked, kept by the browser server from the browser's own network events. Nothing here comes from the model or from page script.
 * A page can add entries by sending requests that are refused, which only counts against it; it cannot remove one, and past the bound the list says so.
 */
export const ANSWER_SCHEMA = 1;
/** How long after the last browser action a journey is held open for late requests; within the server's wait for a quiet moment. */
export const REFUSAL_SETTLE_MS = 2000;
/** Distinct entries kept for one journey; a further one sets `more`. */
export const REFUSAL_ENTRIES_MAX = 20;
export const REFUSAL_PATH_MAX = 200;
/** How many journey ids one run keeps lists for: above the most a row can hold. Past it nothing can pass. */
export const REFUSAL_JOURNEYS_MAX = 100;
/** How many addresses are remembered for the refusals the driver reports itself, outside the browser's events. */
const ADDRESSES_MAX = 500;
/** How many reads answered 2xx are remembered. Past it a pending read counts again, which is the safe side. */
const SHOWN_MAX = 2000;
const COUNT_MAX = 999;
const METHODS = new Set(["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]);
const READS = new Set(["GET", "HEAD", "OPTIONS"]);

/** `401`/`403`: the app or the sandbox firewall answered so. `rule`: the browser's own rule stopped it. `no_response`: a write or a page load ended with no response, or a request had none yet when the record was taken: it may still have been refused. */
export type RefusalWhy = "401" | "403" | "rule" | "no_response";
export interface RefusalEntry {
  method: string;
  /** Without a query, filtered like other page data. A request to another origin reads `(other origin)`: its path is not the app's. */
  path: string;
  kind: "document" | "write" | "read";
  why: RefusalWhy;
  count: number;
}
export interface RefusalList {
  entries: RefusalEntry[];
  more: boolean;
  /** D#6: a write this journey itself sent was answered 2xx. */
  saved?: true;
  /** D#6: those writes, as `METHOD /path` (at most `WRITES_KEPT`). The cloud reads which thing each one makes from its own list. */
  wrote?: string[];
}
const WRITES_KEPT = 20;
export interface RefusalRecord {
  journeys: Record<string, RefusalList>;
  /** Seen before any journey began: stored, and held against none. */
  outside: RefusalList;
}

/** What is kept of one request. Playwright's `Request` fits, and so does one read off a DevTools event. */
export interface SeenRequest {
  method(): string;
  url(): string;
  isNavigationRequest(): boolean;
  /** The request this one is a redirect hop of. */
  redirectedFrom?(): SeenRequest | null;
}

interface Kept {
  entries: Map<string, RefusalEntry>;
  more: boolean;
}

type Journeys = ReadonlyArray<string | undefined>;

/** A write or a page load that ends with no response has an unknown result; a cancelled read changes nothing. */
const unknownIfLost = (request: SeenRequest): boolean => !READS.has(request.method()) || request.isNavigationRequest();

/** The method and path alone, as the app decides access; undefined for an address that does not parse. */
function addressOf(request: SeenRequest): string | undefined {
  try {
    return `${request.method()} ${new URL(request.url()).pathname}`;
  } catch {
    // fx-swallow-ok: an address that does not parse is never taken for one already answered
    return undefined;
  }
}

export class RefusalLog {
  private current: string | undefined;
  /** The journeys that loaded or acted on the document now on screen. A single-page app keeps its document across views, so these build up until a load. */
  private readonly onDocument = new Set<string>();
  /** True while the driver itself is opening or reloading a page. */
  private ours = false;
  private listed = 0;
  private readonly lists = new Map<string | undefined, Kept>();
  /** The journeys each request is charged to: an answer that arrives late is still theirs. */
  private readonly sentIn = new WeakMap<SeenRequest, Journeys>();
  private readonly sentTo = new Map<string, Journeys>();
  /** Requests for the app with no response yet. */
  private readonly pending = new Set<SeenRequest>();
  /** `METHOD /path` of reads the app has answered 2xx in this run: access to them is shown. */
  private readonly shown = new Set<string>();
  /** D#6: the journey each request was sent in (not the others it is charged to), and the journeys one of whose own writes was answered 2xx. */
  private readonly sentBy = new WeakMap<SeenRequest, string>();
  private readonly saving = new Map<string, Set<string>>();
  /** Addresses whose response the driver is about to drop itself, after reading its status. */
  private readonly dropped = new Set<string>();

  constructor(private readonly cleanPath: (path: string) => string = (path) => path) {}

  /** From here on, what is sent is this journey's. A journey that began has a list, empty when nothing was refused: with no list, it cannot pass. */
  journey(id: string): void {
    this.current = id;
    if (this.lists.has(id)) return;
    if (this.listed >= REFUSAL_JOURNEYS_MAX) {
      // No list to keep it in: what follows is nobody's, and the overflow counts against every journey.
      this.current = undefined;
      const outside = this.lists.get(undefined) ?? { entries: new Map(), more: false };
      outside.more = true;
      this.lists.set(undefined, outside);
      return;
    }
    this.listed += 1;
    this.lists.set(id, { entries: new Map(), more: false });
  }

  /** The current journey is about to act on the page: what that page sends from now on may be its doing. */
  acted(): void {
    if (this.current !== undefined) this.onDocument.add(this.current);
  }

  /** The driver is opening or reloading a page: that load is the current journey's alone. */
  opening(ours: boolean): void {
    this.ours = ours;
  }

  /** A new document is on screen: it belongs to the journeys its load request was charged to (without one, to the current journey). */
  newDocument(load?: SeenRequest): void {
    this.onDocument.clear();
    // The old document's reads are cancelled with it, often with no event to say so: like any cancelled read, they are not kept.
    for (const request of this.pending) if (!unknownIfLost(request)) this.pending.delete(request);
    for (const id of (load === undefined ? undefined : this.sentIn.get(load)) ?? [this.current]) if (id !== undefined) this.onDocument.add(id);
  }

  /** The journey a request was sent in; undefined for one sent before any. */
  senderOf(request: SeenRequest): string | undefined {
    return this.sentBy.get(request);
  }

  /** A request left for the app. `own`: it is for the app's origin. */
  sent(request: SeenRequest, own: boolean): void {
    const from = request.redirectedFrom?.() ?? null;
    const charged = (from === null ? undefined : this.sentIn.get(from)) ?? (this.ours && request.isNavigationRequest() ? [this.current] : this.charged());
    this.sentIn.set(request, charged);
    if (own && this.current !== undefined) this.sentBy.set(request, this.current);
    this.sentTo.delete(request.url());
    this.sentTo.set(request.url(), charged);
    if (this.sentTo.size > ADDRESSES_MAX) this.sentTo.delete(this.sentTo.keys().next().value!);
    if (own) this.pending.add(request);
  }

  answered(request: SeenRequest, status: number, own: boolean): void {
    this.pending.delete(request);
    const read = own && status >= 200 && status < 300 && !unknownIfLost(request) ? addressOf(request) : undefined;
    if (read !== undefined && this.shown.size < SHOWN_MAX) this.shown.add(read);
    if (own && (status === 401 || status === 403)) this.refused(request, status === 401 ? "401" : "403", own);
  }

  /** A write of the app's own was answered 2xx. */
  wrote(request: SeenRequest): void {
    const journey = this.sentBy.get(request);
    if (journey === undefined) return;
    const writes = this.saving.get(journey) ?? new Set<string>();
    // Kept as a refused path is: cleaned of anything that must not be stored.
    const address = addressOf(request)?.replace(/ .*/s, (path) => ` ${this.cleanPath(path.slice(1))}`);
    if (address !== undefined && address.length <= 200 && writes.size < WRITES_KEPT) writes.add(address);
    this.saving.set(journey, writes);
  }

  /** The response for this address is dropped by the driver itself, which has read what it needed: its end is not an unknown result. */
  dropping(url: string): void {
    this.dropped.add(url);
  }

  /** The request ended with no response. */
  failed(request: SeenRequest): void {
    const waiting = this.pending.delete(request);
    if (!this.dropped.delete(request.url()) && waiting && unknownIfLost(request)) this.refused(request, "no_response", true);
  }

  refused(request: SeenRequest, why: RefusalWhy, own: boolean): void {
    for (const journey of this.sentIn.get(request) ?? this.sentTo.get(request.url()) ?? this.charged()) this.add(this.lists, journey, this.entry(request, why, own));
  }

  /** The requests with no response at this moment. Taken before the server does more work of its own, so that what the page starts meanwhile is not held to it. */
  waiting(): ReadonlySet<SeenRequest> {
    return new Set(this.pending);
  }

  /**
   * The record as it stands. A write or a page load still waiting for its response is in it as unknown. So is a read, unless it was not yet sent at `asOf`
   * (a timed refresh) or the same read was already answered 2xx (a long poll). A 401 or 403 that did arrive is in it whenever it was sent.
   */
  report(asOf?: ReadonlySet<SeenRequest>): RefusalRecord {
    const lists = new Map<string | undefined, Kept>([...this.lists].map(([id, kept]) => [id, { more: kept.more, entries: new Map([...kept.entries].map(([k, e]) => [k, { ...e }])) }]));
    for (const request of this.pending) if (unknownIfLost(request) || this.counts(request, asOf)) for (const journey of this.sentIn.get(request) ?? this.charged()) this.add(lists, journey, this.entry(request, "no_response", true));
    const listOf = (kept: Kept | undefined): RefusalList => ({ entries: [...(kept?.entries.values() ?? [])], more: kept?.more ?? false });
    return { journeys: Object.fromEntries([...lists].flatMap(([id, kept]) => (id === undefined ? [] : [[id, { ...listOf(kept), ...(this.saving.has(id) ? { saved: true as const, wrote: [...this.saving.get(id)!] } : {}) }]]))), outside: listOf(lists.get(undefined)) };
  }

  private counts(read: SeenRequest, asOf: ReadonlySet<SeenRequest> | undefined): boolean {
    const address = addressOf(read);
    return (asOf === undefined || asOf.has(read)) && (address === undefined || !this.shown.has(address));
  }

  /** Whose a request sent now is: the journey being checked, and every one that loaded or acted on the document on screen, so a late send is not lost to the one that started it. */
  private charged(): Journeys {
    return [...new Set<string | undefined>([this.current, ...this.onDocument])];
  }

  private entry(request: SeenRequest, why: RefusalWhy, own: boolean): RefusalEntry {
    // The method is the page's to choose too: one that is not a known word is kept as `OTHER`, and counted as a write.
    const method = METHODS.has(request.method()) ? request.method() : "OTHER";
    let path = "(other origin)";
    if (own) {
      let raw = "";
      try {
        raw = new URL(request.url()).pathname;
      } catch {
        // fx-swallow-ok: an address that does not parse has no path to keep
      }
      path = raw.length > REFUSAL_PATH_MAX || raw === "" ? "(long or unreadable path)" : this.cleanPath(raw);
    }
    const kind = request.isNavigationRequest() ? "document" : READS.has(method) ? "read" : "write";
    return { method, path, kind, why, count: 1 };
  }

  private add(lists: Map<string | undefined, Kept>, journey: string | undefined, entry: RefusalEntry): void {
    let kept = lists.get(journey);
    if (kept === undefined) lists.set(journey, (kept = { entries: new Map(), more: false }));
    const key = JSON.stringify([entry.method, entry.path, entry.kind, entry.why]);
    const known = kept.entries.get(key);
    if (known !== undefined) known.count = Math.min(COUNT_MAX, known.count + 1);
    else if (kept.entries.size < REFUSAL_ENTRIES_MAX) kept.entries.set(key, entry);
    else kept.more = true;
  }
}
