/**
 * D#6: what the browser server saw each act of the tester do, so that a point can later be judged by the acts and not by its words. Recorded only: nothing here
 * decides anything. The page is untrusted, so nothing it says is stored: an element's name is reduced to the words of a fixed list, a role to a fixed set, and the
 * rest is counts. What a failed load or a page error was is kept the same way, as a method, a path with its ids taken out and a status, or the error's type.
 */
export const BACK_WORDS = ["keep", "cancel", "no"] as const;
export const CONFIRM_WORDS = ["delete", "remove", "apply", "save", "yes", "ok"] as const;
/** Words that decide nothing: they are kept so that the runs can count the controls that carry them. */
const COUNTED_WORDS = ["close", "menu"] as const;
const WORDS: readonly string[] = [...BACK_WORDS, ...CONFIRM_WORDS, ...COUNTED_WORDS];
export const ACT_ROLES = ["button", "link", "menuitem", "checkbox", "radio", "tab", "option", "select", "field", "region", "other"] as const;
export const ACTS_VERSION = 2;
/** Per journey, and for the whole answer: past either, the journey's list says `more`, so a record that was cut off is known to be. */
export const ACTS_PER_JOURNEY = 60;
export const ACTS_MAX = 600;
export const FAULTS_MAX = 5;
/** How long one look at the page may take: a limit of our own, since a blocked page answers when it likes, or never. */
export const LOOK_MS = 2_000;
const LATE = Symbol("late");

/** Accepted writes kept per journey; past it the list says `sent_more`, so it is never read as whole. */
export const SENT_PER_JOURNEY = 40;

/** Accepted writes the driver keeps for one run; one more marks that journey's list, the current one and every later one `sent_more`. */
export const ACCEPTED_MAX = 2_000;
/** The whole record, as text: past it lists are dropped from the last journey back, and marked. The answer it rides in is refused whole when too large. */
export const RECORD_MAX_CHARS = 256 * 1024;

/**
 * A write the app answered with success (2xx): its method and route in our own words, and the ids in its path (nothing else of the address).
 * A write answered with a redirect is counted in `writes_seen` but not listed, so a journey with more writes counted than listed is unknown, never whole.
 */
export interface AcceptedWrite {
  route: string;
  on?: string[];
}

/** An accepted write as the driver holds it: `by` is the journey that SENT it (not stored). */
export type SentWrite = AcceptedWrite & { by?: string };

/** The driver's list of accepted writes, capped. What the cap turned away is remembered by sender, so no list reads as whole. */
export class AcceptedWrites {
  private readonly list: SentWrite[] = [];
  private turnedAway: Set<string> | undefined;

  add(write: AcceptedWrite, by: string | undefined): void {
    if (this.list.length >= ACCEPTED_MAX) {
      this.turnedAway ??= new Set();
      if (by !== undefined) this.turnedAway.add(by);
      return;
    }
    this.list.push(by === undefined ? write : { ...write, by });
  }

  all(): readonly SentWrite[] {
    return this.list;
  }

  /** The senders of the writes past the cap; undefined while nothing was turned away. */
  lost(): ReadonlySet<string> | undefined {
    return this.turnedAway;
  }
}

export type ActKind = "click" | "double" | "right" | "key" | "type" | "select" | "reload" | "open" | "download";
/** `move` is Tab or an arrow key. */
export type ActKey = "enter" | "space" | "escape" | "delete" | "move" | "other";

/** What is on screen: how many dialogs, how many buttons that back out of something, and the element acted on. */
export interface ActSight {
  dialogs: number;
  backs: number;
  on?: { role: (typeof ACT_ROLES)[number]; words: string[]; only: boolean; popup?: true };
}

export interface Act {
  t: ActKind;
  key?: ActKey;
  role?: string;
  words?: string[];
  /** The element's whole name is that one word. */
  only?: true;
  /** The element says that pressing it opens a menu or another popup. */
  popup?: true;
  before?: { dialogs: number; backs: number };
  after?: { dialogs: number; backs: number };
  /** Writes the browser sent from this act until the next one, and the app's own that are not counted as a save (preferences, the shell session). */
  writes: number;
  quiet: number;
  /**
   * Changes of local or session storage from this act until the next one, and between the act before and this one. Left out when none. Cookies and IndexedDB are
   * not counted, so a missing count never means nothing was stored.
   */
  stored?: number;
  stored_between?: number;
  /** Writes sent between the act before and this one, the look at the page included: no act's own. */
  between?: number;
  quiet_between?: number;
  /** The page could not be looked at for this act. */
  unseen?: true;
  failed?: true;
}

interface Counted {
  writes: number;
  quiet: number;
  stored?: number;
}

/** Where a quoted fact was in what the server had handed the tester for that point: before its first act, after its last one, and on a page loaded again after that. */
export interface FactReads {
  before: FactRead;
  after: FactRead;
  reloaded: FactRead;
  /** From the first act to the last one: what appeared and went again, such as a question that was backed out of. */
  between?: FactRead;
}
/**
 * `seen`: it was in what was read then. `absent`: it was not in what was read then, and that included a look with nothing left out. `unread`: anything else, so
 * nothing is known. `absent` is weak: no point may pass on it alone, a deletion least of all.
 */
export type FactRead = "seen" | "absent" | "unread";

interface Kept {
  /** One per dom_fact of the point's steps, in their order; the fact itself is not kept. */
  facts?: FactReads[];
  list: Act[];
  more: boolean;
  /** Writes of this journey's time that no act holds: past the cap, or with no act after them. */
  loose?: Counted;
  /**
   * An empty or short list is never proof that an act saved nothing: a save the app starts on a timer (seen 1.5 s after a click) is listed under the next point,
   * and the clicking point's list is empty with no mark.
   * The accepted writes this journey sent, in the order they were accepted (`n`, across the run), each with the place in `list` of the act before it (-1 before any). For the stored record only. */
  sent?: (AcceptedWrite & { act: number; n: number })[];
  sent_more?: true;
}

export interface ActRecord {
  journeys: Record<string, Kept>;
  /** Writes sent while no journey was current. With each act's own and between, and each journey's loose, they add up to every write. */
  rest?: Counted;
}

/**
 * Runs in the page, on the element given or on the focused one. `readSight` holds its answer to the fixed shape, but the page can still say what it likes within it:
 * a delete button can be reported as a cancel, with a dialog that is not there. Page words and dialog counts may hold a point, never pass one alone.
 */
export const SIGHT_SCRIPT = `((el) => {
  const words = ${JSON.stringify(WORDS)};
  const back = ${JSON.stringify(BACK_WORDS)};
  const type = (e) => (e.getAttribute('type') || '').toLowerCase();
  const pressable = (e) => e.tagName === 'INPUT' && ['button', 'submit', 'reset'].includes(type(e));
  const roleOf = (e) => {
    const role = (e.getAttribute('role') || '').toLowerCase();
    if (['button', 'link', 'menuitem', 'checkbox', 'radio', 'tab', 'option', 'region'].includes(role)) return role;
    if (e.tagName === 'BUTTON' || e.tagName === 'SUMMARY' || pressable(e)) return 'button';
    if (e.tagName === 'A') return 'link';
    if (e.tagName === 'SELECT') return 'select';
    if (e.tagName === 'INPUT' && (type(e) === 'checkbox' || type(e) === 'radio')) return type(e);
    return e.tagName === 'INPUT' || e.tagName === 'TEXTAREA' ? 'field' : 'other';
  };
  const nameOf = (e) => e.getAttribute('aria-label') || (pressable(e) ? e.value : e.textContent) || e.getAttribute('title') || '';
  const said = (e) => String(nameOf(e)).toLowerCase().split(/[^\\p{L}]+/u).filter(Boolean);
  const visible = (e) => e.getClientRects().length > 0 && e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const count = (selector, test) => Math.min(999, [...document.querySelectorAll(selector)].filter((e) => visible(e) && test(e)).length);
  const sight = {
    dialogs: count('dialog[open],[role=dialog],[role=alertdialog],[aria-modal="true"]', () => true),
    backs: count('button,[role=button],input[type=button],input[type=submit]', (e) => said(e).some((w) => back.includes(w))),
  };
  const target = el || document.activeElement;
  if (!target || target === document.body || target === document.documentElement) return sight;
  const role = roleOf(target);
  // The name of a thing that holds other things is their names too: only a control's is read.
  const all = ['other', 'region', 'field', 'select'].includes(role) ? [] : said(target);
  sight.on = { role, words: words.filter((w) => all.includes(w)), only: all.length === 1 && words.includes(all[0]) };
  if (!['false', null].includes(target.getAttribute('aria-haspopup'))) sight.on.popup = true;
  return sight;
})`;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const count = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 999;

export function readSight(value: unknown): ActSight | undefined {
  if (!isObject(value) || !count(value.dialogs) || !count(value.backs)) return undefined;
  const sight: ActSight = { dialogs: value.dialogs, backs: value.backs };
  const on = value.on;
  if (on === undefined) return sight;
  if (!isObject(on) || !ACT_ROLES.includes(on.role as never) || !Array.isArray(on.words) || typeof on.only !== "boolean") return undefined;
  return { ...sight, on: { role: on.role as never, words: WORDS.filter((w) => (on.words as unknown[]).includes(w)), only: on.only, ...(on.popup === true ? { popup: true as const } : {}) } };
}

export const actKey = (key: string): ActKey => {
  const word = key.toLowerCase();
  if (word === "tab" || /^arrow(up|down|left|right)$/.test(word)) return "move";
  return word === "enter" || word === "space" || word === "escape" || word === "delete" ? word : "other";
};

/** Path parts that are our own route words. Any other part is an id to us, letters only included: a person's name can be one. */
const ROUTE_WORDS: ReadonlySet<string> = new Set(
  [
    "abandon accept account action-rules activity adopt-plan agents answer api app-bridge-calls app-installs approve approve-batch approve-rules apps ask-settings asks assets assistant attest",
    "audit audit-log auth autostart-envelope back-to-discussion billing bridge bring budgets build-concurrency calls cancel candidates catalog check checkout-session clear close commands comments",
    "confirm context context-rules context-settings core corrections create-intent csp-report decide decide-batch decision-asks decision-settings decisions delete delete-data delete-orphan",
    "delete-with-project deliveries deny details device dial disconnect-all discovery discussions dismiss done edit engine engine-command engine-quantity envelope-margin envelopes estimate events",
    "export fill-gaps finish follow-up follow-ups gap-check gates generate github github-identity halt handoff health hetzner history image insight install install-url interview-manifests",
    "interview-sessions interview-settings issues keep labs lanes latest link log lookup machine-credentials machine-servers machine-ssh-keys machines make-item memory merge merge-ready messages",
    "mode model-connection model-limits new-project-interview not-sure notices notification-preferences oauth onboarding open open-pr pairing park paths pause pending-counts plan plan-imports",
    "plan-writeback poll portal-session prd preflight preset preview priority probe proposals public-branch question queue queue-again quote reapprove reboot receipts redeliver reject release",
    "remove-from-queue render reopen replace repos request-changes reset respec restore restore-previous resume resync retry retry-push reversals reverse revert review reviewed revisions revoke",
    "revoke-mine roles rollback rotate-secret rum run-actions run-limits runner runner-concurrency runner-routing runners runs scaleway scopes setting settings setup-checkout setup-requests shell",
    "signals site-versions sites skip stalled-items start stats stripe sub-items sync-cancel sync-checkout sync-status system test timeline tokens track treat-as-feature twin twin-create twins",
    "uninstall usage v1 vercel-connection verify-again verify-attempts verify-judgement verify-judgement-bug verify-settings verify-sign-in versions visual-qa wallpapers watch webhook-endpoints",
    "withdraw withdraw-approval work-items",
  ].flatMap((line) => line.split(" ")),
);

const METHOD = /^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The method and the path in our route words, and the path's parts as they came. */
function named(method: string, url: string): { line: string; parts: string[] } {
  let parts: string[] = ["", ""];
  try {
    parts = new URL(url).pathname.split("/").slice(0, 9);
  } catch {
    // fx-swallow-ok: an address that does not parse is reported without a path
  }
  const path = parts.map((part) => (part === "" || ROUTE_WORDS.has(part) ? part : ":id")).join("/");
  return { line: `${METHOD.test(method) ? method : "OTHER"} ${path.slice(0, 120)}`, parts };
}

export const failedLoadKind = (method: string, url: string, status: number): string => `request failed: ${named(method, url).line} ${status}`;

export function acceptedWrite(method: string, url: string): AcceptedWrite {
  const { line, parts } = named(method, url);
  const on = parts.filter((part) => ID.test(part)).map((part) => part.toLowerCase());
  return { route: line, ...(on.length === 0 ? {} : { on }) };
}

export const pageErrorKind = (name: string): string => `page error: ${/^(?:[A-Z][A-Za-z]{0,30})?(?:Error|Exception)$/.test(name) ? name : "Error"}`;

export interface ActDriver {
  writes(): number;
  quietWrites?(): number;
  stored?(): number;
  /** Every accepted write so far, oldest first; the list only grows. */
  accepted?(): readonly SentWrite[];
  /** The senders of accepted writes the driver did not keep; undefined while it kept them all. */
  lostWrites?(): ReadonlySet<string> | undefined;
  look?(ref?: string): Promise<unknown>;
}

interface Open {
  act: Act;
  driver: ActDriver;
  writes: number;
  quiet: number;
  stored: number;
}

const counted = (driver: ActDriver): Required<Counted> => ({ writes: driver.writes(), quiet: driver.quietWrites?.() ?? 0, stored: driver.stored?.() ?? 0 });

/** Drops whole lists, the writes' before the acts', from the last journey back until the record fits; each dropped list says so. */
function cutToSize(record: ActRecord): void {
  const over = (): boolean => JSON.stringify(record).length > RECORD_MAX_CHARS;
  const kept = Object.values(record.journeys).reverse();
  for (const journey of kept) {
    if (!over()) return;
    if (journey.sent === undefined) continue;
    delete journey.sent;
    journey.sent_more = true;
  }
  for (const journey of kept) {
    if (!over()) return;
    // A missing list of facts is read as unknown, like a cut list of acts.
    if (journey.facts === undefined) continue;
    delete journey.facts;
    journey.more = true;
  }
  for (const journey of kept) {
    if (!over()) return;
    if (journey.list.length === 0) continue;
    journey.list = [];
    journey.more = true;
  }
}

export class ActLog {
  private readonly journeys = new Map<string, Kept>();
  private current: Kept | undefined;
  private readonly rest: Counted = { writes: 0, quiet: 0 };
  private total = 0;
  private last: Open | undefined;
  /** How far each driver's writes have been placed. */
  private readonly placed = new Map<ActDriver, Required<Counted>>();
  private readonly taken = new Map<ActDriver, number>();
  /** The driver turned a write away: no list from here on is whole. */
  private full = false;
  /** A look went unanswered: the document is not asked again until a reload or an open brings another. */
  private blind = false;

  constructor(private readonly lookMs = LOOK_MS) {}

  journey(id: string): void {
    this.settle();
    this.last = undefined;
    if (!this.journeys.has(id) && this.journeys.size < 100) this.journeys.set(id, { list: [], more: false });
    this.current = this.journeys.get(id);
    if (this.full && this.current !== undefined) this.current.sent_more = true;
  }

  /** Before the act: what is on screen and, for a click or an Enter or Space, what is acted on. */
  async before(driver: ActDriver, journey: string | undefined, act: { t: ActKind; key?: ActKey }, ref?: string): Promise<void> {
    // Sealed before the look: a write sent while we look is between acts, not the earlier act's.
    this.seal();
    this.last = undefined;
    if (!this.placed.has(driver)) this.placed.set(driver, { writes: 0, quiet: 0, stored: 0 });
    const kept = journey === undefined ? undefined : this.journeys.get(journey);
    if (kept === undefined) return;
    if (kept.list.length >= ACTS_PER_JOURNEY || this.total >= ACTS_MAX) {
      kept.more = true;
      return;
    }
    const sight = await this.sight(driver, ref);
    if (act.t === "reload" || act.t === "open") this.blind = false;
    const entry: Act = { ...act, writes: 0, quiet: 0 };
    if (sight === undefined) entry.unseen = true;
    else {
      entry.before = { dialogs: sight.dialogs, backs: sight.backs };
      // A key other than Enter or Space is not a press of what has the focus.
      const presses = act.t === "click" || act.t === "double" || act.t === "right" || act.t === "download" || act.key === "enter" || act.key === "space";
      if (presses && sight.on !== undefined) Object.assign(entry, { role: sight.on.role, words: sight.on.words, ...(sight.on.only ? { only: true as const } : {}), ...(sight.on.popup ? { popup: true as const } : {}) });
    }
    // Before the act is in the list: what came in during the look is between acts.
    this.take(driver);
    kept.list.push(entry);
    this.total += 1;
    const at = counted(driver);
    const placed = this.placed.get(driver)!;
    if (at.writes > placed.writes) entry.between = at.writes - placed.writes;
    if (at.quiet > placed.quiet) entry.quiet_between = at.quiet - placed.quiet;
    if (at.stored > placed.stored) entry.stored_between = at.stored - placed.stored;
    this.placed.set(driver, at);
    this.last = { act: entry, driver, ...at };
  }

  async after(failed = false): Promise<void> {
    const open = this.last;
    if (open === undefined) return;
    if (failed) open.act.failed = true;
    const sight = await this.sight(open.driver);
    if (sight === undefined) open.act.unseen = true;
    else open.act.after = { dialogs: sight.dialogs, backs: sight.backs };
  }

  private async sight(driver: ActDriver, ref?: string): Promise<ActSight | undefined> {
    if (this.blind) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const late = new Promise<typeof LATE>((resolve) => {
        timer = setTimeout(resolve, this.lookMs, LATE);
      });
      const seen = await Promise.race([driver.look?.(ref), late]);
      if (seen !== LATE) return readSight(seen);
      this.blind = true;
      return undefined;
    } catch {
      // fx-swallow-ok: a page that cannot be looked at is recorded as unseen
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  /** The last act takes the writes seen since it, a late one included. */
  private seal(): void {
    const open = this.last;
    if (open === undefined) return;
    const at = counted(open.driver);
    open.act.writes = at.writes - open.writes;
    open.act.quiet = at.quiet - open.quiet;
    if (at.stored > open.stored) open.act.stored = at.stored - open.stored;
    this.placed.set(open.driver, at);
    this.take(open.driver);
  }

  /** Puts the writes accepted since the last time on the journey that sent each, a late answer included; one sent before any journey is nobody's. */
  private take(driver: ActDriver): void {
    const all = driver.accepted?.() ?? [];
    const from = this.taken.get(driver) ?? 0;
    this.taken.set(driver, all.length);
    for (const [i, { by, ...write }] of all.slice(from).entries()) {
      const kept = by === undefined ? undefined : this.journeys.get(by);
      if (kept === undefined) continue;
      if ((kept.sent?.length ?? 0) >= SENT_PER_JOURNEY) kept.sent_more = true;
      else (kept.sent ??= []).push({ ...write, act: kept.list.length - 1, n: from + i });
    }
    const lost = driver.lostWrites?.();
    if (lost === undefined) return;
    this.full = true;
    for (const kept of [this.current, ...[...lost].map((id) => this.journeys.get(id))]) if (kept !== undefined) kept.sent_more = true;
  }

  /** Seals the last act and gives whatever no act holds to the current journey, or to the run when there is none. */
  private settle(): void {
    this.seal();
    for (const [driver, placed] of this.placed) {
      this.take(driver);
      const at = counted(driver);
      const writes = at.writes - placed.writes;
      const quiet = at.quiet - placed.quiet;
      const stored = at.stored - placed.stored;
      if (writes <= 0 && quiet <= 0 && stored <= 0) continue;
      const into = this.current === undefined ? this.rest : (this.current.loose ??= { writes: 0, quiet: 0 });
      into.writes += writes;
      into.quiet += quiet;
      if (stored > 0) into.stored = (into.stored ?? 0) + stored;
      this.placed.set(driver, at);
    }
  }

  report(facts: ReadonlyMap<string, FactReads[]> = new Map()): { acts_v: number; acts: ActRecord } {
    this.settle();
    const rest = this.rest.writes > 0 || this.rest.quiet > 0 || (this.rest.stored ?? 0) > 0 ? { rest: { ...this.rest } } : {};
    const acts: ActRecord = { ...rest, journeys: Object.fromEntries([...this.journeys].map(([id, kept]) => [id, { ...kept, list: kept.list.map((a) => ({ ...a })), ...(facts.has(id) ? { facts: facts.get(id)! } : {}) }])) };
    cutToSize(acts);
    return { acts_v: ACTS_VERSION, acts };
  }
}
