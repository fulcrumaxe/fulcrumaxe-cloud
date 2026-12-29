import { promises as fs } from "node:fs";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { bypassAllowedFor } from "./bypass.js";
import { proofLine, proofValues } from "./download.js";
import { KEY_NAMES } from "./gestures.js";
import { findChromium, launchDriver, ToolError, type DriverConfig, type PageDriver } from "./driver.js";
import { SIGNED_IN_AS_UNAVAILABLE, groundAnswer, MAX_CONSOLE_ERRORS } from "./ground.js";
import { MAX_HAND_BACKS, handBackText, lackingIds, missingEvidence, notPassed, stricter, withdraw, type SeenFailUnsure, type Written } from "./handBack.js";
import { ANSWER_SCHEMA, REFUSAL_SETTLE_MS, type RefusalLog } from "./refusals.js";
import { isAllowedUrl, parseBase, resolveOpenPath, type BasePin } from "./pin.js";
import { ActLog, actKey } from "./acts.js";
import { cleanPageText, fenced, MAX_RESULT_CHARS, snapshotBody, FIND_MIN, FIND_PLACES, FIND_COUNTED } from "./snapshot.js";
import { MAX_JOB_MS, Trace, numbersIn } from "./trace.js";

const JOURNEY_ID = /^[a-z][a-z0-9_]{0,39}$/;

/**
 * D#749 V2c-2a: the verify browser as a stdio MCP server (newline-delimited JSON-RPC), run by the runner's own binary for one deploy-verifier job. The model drives a
 * browser it never holds: twelve small tools, none that runs a script, reads the network, uploads, downloads or takes an address or a selector. `open` takes a path
 * under the base URL; refs come from the last snapshot. Every result is page text cleaned, cut and fenced as untrusted. `submit_answer` checks the answer against what
 * the page showed and writes the accepted JSON to `answer.json` in the job directory. The process, its streams and its environment arrive as arguments; the entry that
 * wires them to this code is a later change.
 */
type ArgType = "string" | "integer" | "json" | "boolean";
interface ToolDef {
  description: string;
  props: Record<string, { type: ArgType; max?: number; enum?: readonly string[] }>;
  required: readonly string[];
}
const TEXT = { type: "string", max: 500 } as const;
const REF = { type: "string", max: 8 } as const;

/** The closed tool table. The advertised schemas and the argument checks are both built from it, so they cannot drift. */
export const TOOLS: Readonly<Record<string, ToolDef>> = {
  begin_journey: { description: "Start checking a journey, by its id, before any other browser tool; call it again to switch journeys. An answer may quote only what the page showed while that journey was being checked. These tools cannot drag, press a Ctrl or Alt shortcut, choose a file or long-press: when a journey can be done no other way, do not keep searching; answer it \"blocked\" at once, with a step whose \"did\" starts \"needs_gesture: drag\" (or shortcut, file, long_press) and whose dom_fact quotes a line from a snapshot.", props: { id: { type: "string", max: 40 } }, required: ["id"] },
  open: { description: "Open a page of the app by path, for example /items. Takes a path that starts with one slash, never an address.", props: { path: { type: "string", max: 500 } }, required: ["path"] },
  snapshot: { description: "List the visible buttons, links, fields, headings, status elements and named areas with refs (e1, e2, ...), and a slice of the page text. What is covered or not shown is marked and listed apart, and may not be quoted. An area is listed as region: region \"Desktop\" is the empty desktop, which you can right-click. With find, only the places that hold that text are listed: the card or row around it, its controls and its words. Use find once you know what you are looking for; it is much shorter and finds what a full list leaves out. Only the refs of the latest snapshot work.", props: { find: TEXT }, required: [] },
  click: { description: "Click the element with this ref from the latest snapshot. count 2 double-clicks (a desktop-style icon opens its app with a double-click; one click only selects it). A taskbar or toolbar button opens with one click. button \"right\" right-clicks and opens that element's own menu: use it when what a journey names has no button on screen (right-click region \"Desktop\", the empty desktop, for the desktop menu with Wallpaper; an icon, a dock item or a column header for theirs). A menu item with a submenu opens it on a plain click.", props: { ref: REF, count: { type: "integer", max: 2 }, button: { type: "string", enum: ["left", "right"] } }, required: ["ref"] },
  type: { description: "Type text into the text field or textarea with this ref. Password and file fields are refused.", props: { ref: REF, text: TEXT }, required: ["ref", "text"] },
  select: { description: "Choose an option, by its visible label, in the select with this ref.", props: { ref: REF, option: TEXT }, required: ["ref", "option"] },
  press: { description: "Press one key on what has the focus: Enter, Space, Escape, Tab, Delete, Home, End, an arrow key (moves within a menu, the desktop icons, the dock or a row of tabs), or Shift+F10 (opens the focused element's menu, like a right-click). Password and file fields take no key.", props: { key: { type: "string", enum: KEY_NAMES } }, required: ["key"] },
  reload: { description: "Reload the current page.", props: {}, required: [] },
  wait_text: { description: "Wait up to 10 seconds for text to be visible on the page. When it is, the reply holds the text of the row it sits in (a label with its value), which you may quote as a dom_fact.", props: { text: TEXT, seconds: { type: "integer", max: 10 } }, required: ["text"] },
  read_number: { description: "Read the element with this ref and return its text and the number it holds.", props: { ref: REF }, required: ["ref"] },
  download_check: { description: "Click a download control (a button or link that downloads a file, for example \"Download this list\") by its ref, and report what the file response's headers said: status, content-type, file name and length. No file is saved and the body is never read; the transfer is stopped once the headers are in. Only a response from the app itself counts. Use it for a journey whose point is that a download works; quote the status, content-type or file name it returns as a dom_fact or number.", props: { ref: REF }, required: ["ref"] },
  console: { description: "The count of console errors since the start and the first few console messages.", props: {}, required: [] },
  submit_answer: { description: "Submit the final JSON answer once. Every dom_fact must quote the whole line, copied exactly, word for word, from one snapshot taken in that journey (for example `Local-only`), with no description or commentary around it; every number must be one the page showed. Explanations go in did.", props: { envelope: { type: "json" } }, required: ["envelope"] },
};

/**
 * `submit_answer` where finished journeys can be handed in one by one (the sandbox): `more: true` saves and goes on. A run stopped at a limit then keeps what was saved,
 * marked `partial` so the cloud never counts it as a finished check. A runner's server does not offer it.
 */
const SAVING_SUBMIT: ToolDef = {
  description: `Hand in results. With "more": true, save the journeys finished so far (the envelope holds only those) and go on: do this after each journey, once its undo is done. Without "more", the final answer, once. A journey saved as "fail" stays "fail". ${TOOLS.submit_answer!.description.slice(TOOLS.submit_answer!.description.indexOf("Every dom_fact"))}`,
  props: { envelope: { type: "json" }, more: { type: "boolean" } },
  required: ["envelope"],
};
const toolTable = (savesPoints: boolean): Readonly<Record<string, ToolDef>> => (savesPoints ? { ...TOOLS, submit_answer: SAVING_SUBMIT } : TOOLS);

const argSchema = (p: ToolDef["props"][string]): unknown => {
  if (p.type === "json") return { description: "the answer object" };
  if (p.type === "boolean") return { type: "boolean" };
  if (p.type === "integer") return { type: "integer", minimum: 1, maximum: p.max };
  return { type: "string", ...(p.max === undefined ? {} : { maxLength: p.max }), ...(p.enum === undefined ? {} : { enum: [...p.enum] }) };
};

export function toolList(savesPoints = false): Array<{ name: string; description: string; inputSchema: unknown }> {
  return Object.entries(toolTable(savesPoints)).map(([name, def]) => ({
    name,
    description: def.description,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: [...def.required],
      properties: Object.fromEntries(Object.entries(def.props).map(([k, p]) => [k, argSchema(p)])),
    },
  }));
}

/** The arguments of a call, checked against the table: no unknown key, every required key, string values within their length. Undefined when they do not fit. */
function checkArgs(def: ToolDef, args: unknown): Record<string, unknown> | undefined {
  if (args === undefined) args = {};
  if (args === null || typeof args !== "object" || Array.isArray(args)) return undefined;
  const given = args as Record<string, unknown>;
  if (Object.keys(given).some((k) => !Object.hasOwn(def.props, k)) || def.required.some((k) => !Object.hasOwn(given, k))) return undefined;
  for (const [k, v] of Object.entries(given)) {
    const p = def.props[k]!;
    if (p.type === "boolean" && typeof v !== "boolean") return undefined;
    if (p.type === "integer" && (!Number.isInteger(v) || (v as number) < 1 || (v as number) > (p.max ?? 10))) return undefined;
    if (p.type === "string" && (typeof v !== "string" || v.length > (p.max ?? 500) || (p.enum !== undefined && !p.enum.includes(v)))) return undefined;
  }
  return given;
}

/** More than the budget of browser calls, so only a tester that keeps calling after it is spent is cut off. */
const MAX_SPENT = 1_000;
const MAX_COVERED = 50;

/** The tools that act on the page, so what it sends afterwards may be the current journey's doing. */
const ACTIONS: ReadonlySet<string> = new Set(["open", "click", "type", "select", "press", "reload", "download_check"]);

export interface ServerOptions {
  /** The app under test. Everything the browser may reach is this origin. */
  baseUrl: string;
  /** The job directory: holds the browser's HOME and TMPDIR while it runs and receives `answer.json`. */
  jobDir: string;
  input: Readable;
  output: Writable;
  /** The runner's environment, handed in (this code does not read the process's own). */
  hostEnv: Readonly<Record<string, string | undefined>>;
  storageStatePath?: string;
  /** Tests only: accept a self-signed certificate. */
  ignoreHttpsErrors?: boolean;
  executablePath?: string;
  /** The protection bypass secret and the registered cloud origin. The secret reaches the browser only when the base origin equals that origin (bypass.ts). */
  bypassSecret?: string;
  cloudOrigin?: string;
  now?: () => number;
  /** Replaced in tests; the default starts Chromium. */
  openDriver?: (cfg: DriverConfig) => Promise<PageDriver>;
  /** Applied to the answer's JSON just before it is written; the sandbox entry removes credentials and email addresses with it (sandbox.ts). */
  answerFilter?: (json: string) => string;
  /**
   * The journeys that need a reload to count, from our cloud. Given, a pass lacking evidence is handed back to the tester a few times (handBack.ts). Absent (a runner, or a
   * list that could not be read), every answer is taken as given.
   */
  needsReload?: ReadonlySet<string>;
  /** The ids of the check's journeys, from our cloud. Given, an answer that names any other id is refused at submit, with these. */
  journeyIds?: ReadonlySet<string>;
  /** `submit_answer` takes `more: true` (see `SAVING_SUBMIT`). The sandbox entry sets it; a runner's server is unchanged. */
  savesPoints?: boolean;
  /** When set, the answer carries `schema` and `refusals`: what was refused during each journey. The sandbox entry sets it; a runner's answer is unchanged. */
  refusals?: RefusalLog;
  /** The longest the server waits for a quiet moment at a journey boundary (default 3000 ms); tests shorten it. */
  quietMaxMs?: number;
  /** One line for whoever runs the server; the entries write it to stderr. Handed to the driver, never to the model. */
  log?: (line: string) => void;
}

interface Reply {
  text: string;
  error: boolean;
}
const ok = (text: string): Reply => ({ text, error: false });
const fail = (code: string, body = ""): Reply => ({ text: fenced(`error: ${code}`, body), error: true });
/** The closed codes that mean the browser itself is not there (driver.ts), as opposed to one action failing on a page. */
/** After this many replaced pages for one point it is "could not check", and no more is tried. */
export const MAX_HANGS_PER_POINT = 2;
/** The only codes a failed action is answered with. */
const TOOL_CODES: ReadonlySet<string> = new Set(["action_failed", "bad_base_url", "bad_job_dir", "browser_down", "browser_start_failed", "browser_tmp_unavailable", "covered_element", "download_refused", "job_stopped", "no_browser", "no_download_seen", "no_empty_spot", "page_stuck", "page_too_large", "playwright_missing", "refused_element", "refused_key", "stale_ref", "storage_state_foreign", "storage_state_unreadable", "timeout"]);
const BROWSER_DOWN_CODES: ReadonlySet<string> = new Set(["browser_down", "browser_start_failed", "browser_tmp_unavailable", "playwright_missing", "no_browser"]);

export function startVerifyBrowserServer(opts: ServerOptions): { done: Promise<void>; stop: () => Promise<void> } {
  const now = opts.now ?? (() => Date.now());
  const trace = new Trace(now());
  const base: BasePin | undefined = parseBase(opts.baseUrl);
  const open = opts.openDriver ?? launchDriver;
  const scrub = (text: string): string => (opts.bypassSecret === undefined || opts.bypassSecret === "" ? text : text.split(opts.bypassSecret).join("[redacted]"));
  let driver: PageDriver | undefined;
  // What each act was seen to do (acts.ts), kept where refusals are: the sandbox. Recorded only.
  const acts = opts.refusals === undefined ? undefined : new ActLog();
  // Bug 175: the state-changing requests the driver's route counted, attributed to the journey being checked when they were seen. A request that fires after a tool call returned lands in the
  // next settle (the next tool call, a journey switch, or the answer), always under the journey that was current at that moment.
  const journeyWrites = new Map<string, number>();
  // Bug 177: the page reloads (and same-URL navigations) the driver performed, attributed the same way. Every begun journey has an entry, 0 when none: the cloud trusts a claimed `reloaded` only against this.
  const journeyReloads = new Map<string, number>();
  // For each journey, why its latest looks cannot be relied on, if they cannot; a later whole look at the page clears it.
  const poorLook = new Map<string, SeenFailUnsure>();
  // The journeys whose reported fail rests on such a look, fixed when it was reported.
  const unsureFail = new Map<string, SeenFailUnsure>();
  // The journeys whose latest look at the page showed all of it, with no action since.
  const seenWhole = new Set<string>();
  // For each journey, what it waited for or read that is on the page and kept from the eye, and has not been seen since.
  const unseen = new Map<string, Set<string>>();
  // With `savesPoints`: the journeys whose fail was saved with nothing against it. Nothing seen later takes that back.
  const cleanFails = new Set<string>();
  // Per point, how often the page stopped answering and was replaced; and the points that are "could not check" whatever is said of them.
  const hangs = new Map<string, number>();
  /** For a point whose page hung: how much had been read for it when it last did. */
  const hangMark = new Map<string, number>();
  const notCheckable = new Set<string>();
  let browserDown = false;
  // The journeys reported blocked while such a text stood.
  const unseenBlocked = new Set<string>();
  // The browser's reload count as it stood after each journey's last reload: a fact read at that count or later was read after it.
  const lastReloadAt = new Map<string, number>();
  // Item 427: how much had been read for each journey at its first and at its last act, for the record only.
  const actMarks = new Map<string, { first: number; last: number; reloads: number }>();
  // The browser's reload count at each journey's last counted write, and at its last action on the page: only a page loaded past the change can show that it is still there.
  const wroteAt = new Map<string, number>();
  const actedAt = new Map<string, number>();
  let reloadsBase = 0;
  let currentJourney: string | undefined;
  let writesBase = 0;
  // A journey whose count cannot be trusted is left out of `writes_seen` (the cloud then judges it by the text rule). That is when a same-origin WebSocket was opened or sent a frame during it, or is
  // still open while it runs (a frame can save with no request the route counts), and when a request was still in flight, or a write had just been seen, as it ended (the write may land in the next journey).
  const unknownJourneys = new Set<string>();
  let socketBase = 0;
  const QUIET_MS = 500;
  // Where refusals are recorded, a journey is not over until its last action has had this long to send what it started (a delayed or debounced request).
  const settleMs = opts.refusals === undefined ? QUIET_MS : REFUSAL_SETTLE_MS;
  // When the last browser action ended: what a click starts (a debounced or slow first fetch) may not have reached the network yet, so a quiet network right after an action is not yet quiet.
  let lastActionAt = 0;
  // At a journey boundary the browser may still be partway through what the last click started (a delayed fetch, a token request before a save). Wait until no same-origin request is in flight and none has started
  // for QUIET_MS, so what lands is charged to the journey that caused it. Bounded; when it is still not quiet the boundary rule in settleWrites marks the journey unknown, which fails closed.
  const quietWait = async (): Promise<void> => {
    if (driver === undefined) return;
    const limit = Date.now() + (opts.quietMaxMs ?? 3000);
    for (;;) {
      const act = driver.activity();
      // The write age is judged with the start age: the driver stamps a start when the browser reports the request and a write when its route handler runs, a moment later (longer on a loaded machine), so a
      // start can be QUIET_MS old while its write is not. settleWrites calls such a boundary unknown, so the wait must outlast both.
      const quiet = act.inFlight === 0 && (act.lastStartAgoMs === null || act.lastStartAgoMs >= QUIET_MS) && (act.lastWriteAgoMs === null || act.lastWriteAgoMs >= QUIET_MS) && act.socketsOpen === 0 && Date.now() - lastActionAt >= settleMs;
      if (quiet || Date.now() >= limit) return;
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
  };
  const settleWrites = (boundary = false): void => {
    if (driver === undefined) return;
    const total = driver.writes();
    const delta = total - writesBase;
    writesBase = total;
    const act = driver.activity();
    if (currentJourney !== undefined) {
      if (delta > 0) journeyWrites.set(currentJourney, (journeyWrites.get(currentJourney) ?? 0) + delta);
      // Bug 180: a same-origin socket makes the journey unknown only if it sent a frame (socketEvents) or is still open at a boundary (below). One that was refused, or opened, said nothing and closed, cannot have carried a
      // save, and a shell that retries a refused socket with a backoff must not leave every early journey unknown. A live worker still counts at every call: it can open channels the driver does not see.
      if (act.socketEvents !== socketBase || act.workersOpen > 0 || (boundary && act.socketsOpen > 0)) unknownJourneys.add(currentJourney);
      if (boundary && (act.inFlight > 0 || (act.lastWriteAgoMs !== null && act.lastWriteAgoMs < QUIET_MS) || (act.lastStartAgoMs !== null && act.lastStartAgoMs < QUIET_MS))) unknownJourneys.add(currentJourney);
    }
    socketBase = act.socketEvents;
    // A journey's reload count means the reloads since its last counted write: a write seen in this batch replaces the count with what the driver says came after it, and a batch with no write adds its reloads.
    const reloadsTotal = driver.reloads();
    const reloadsDelta = reloadsTotal - reloadsBase;
    reloadsBase = reloadsTotal;
    if (currentJourney !== undefined) {
      if (reloadsDelta > 0) lastReloadAt.set(currentJourney, reloadsTotal);
      if (delta > 0) wroteAt.set(currentJourney, reloadsTotal - driver.reloadsSinceWrite());
      if (delta > 0) journeyReloads.set(currentJourney, driver.reloadsSinceWrite());
      else if (reloadsDelta > 0) journeyReloads.set(currentJourney, (journeyReloads.get(currentJourney) ?? 0) + reloadsDelta);
    }
  };
  let accepted = false;
  let handBacks = 0;
  // A handed-back answer is already written, so a job that ends before the tester answers again keeps what it had. Later calls may only make it stricter: see `stricter` and `withdraw`.
  let held: { answer: Written; extra: Record<string, unknown> } | undefined;
  let written = false;
  // With `savesPoints`: every journey handed in so far, by id. A later call adds to it and never drops one; a saved "fail" is not replaced by anything else.
  const saved = new Map<string, Written["journeys"][number]>();
  /** Takes this call's journeys into `saved` and answers with all of them. `kept`: ids whose saved "fail" stands. `early`: ids not begun, which a partial save does not take. */
  const save = (journeys: Written["journeys"], partial: boolean): { all: Written["journeys"]; kept: string[]; early: string[] } => {
    const kept: string[] = [];
    const early: string[] = [];
    for (const j of journeys) {
      if (partial && !journeyWrites.has(j.id)) early.push(j.id);
      else if (saved.get(j.id)?.result === "fail" && j.result !== "fail") kept.push(j.id);
      else saved.set(j.id, j);
    }
    return { all: [...saved.values()].map((j) => ({ ...j })), kept, early };
  };
  /** The browser's reload count at the journey's last change: a fact read on a later page is one that shows what stayed. */
  const changedAt = (id: string): number | undefined => wroteAt.get(id) ?? actedAt.get(id);
  /** Change, reload, read, undo: the read stands for the change. A read older than the last writing act but one does not. */
  const afterChange = (id: string, fact: string): boolean => {
    const { acts, loose } = writingOf(id);
    // The page must also have been read for this point after a load that followed its last write: else a lost undo, or a lost second change, is nobody's to see.
    return !loose && acts > 0 && trace.readSince(id, (wroteAt.get(id) ?? Number.POSITIVE_INFINITY) + 1) && trace.sawFactAfterChange(id, fact, Math.max(1, acts - 1));
  };
  /** A checked answer with the server's own facts about it, as the browser has them now. */
  const compose = (journeys: Written["journeys"], extra: Record<string, unknown>, waiting: ReturnType<RefusalLog["waiting"]> | undefined): Written => {
    const answer = { journeys };
    // A look that was cut off or had words hidden, and a text that cannot be seen, are no proof of a fault: such a point goes to a person, marked as one the tester saw fail
    // so it is never asked into a pass. Nor does a point pass while a text waited for or read in it is still kept from the eye: another line must not stand in for it.
    for (const j of answer.journeys) {
      // The page hung for this point as often as is tried, or the browser was gone: the point was not checked, so it neither passes nor plainly fails.
      if (notCheckable.has(j.id) && !cleanFails.has(j.id) && j.result !== "blocked") {
        if (j.result === "fail") j.seen_fail_unsure = "page_too_large";
        j.result = "blocked";
      }
      // After a page that hung, a pass rests on a line read on the page that took over, not on one from before.
      const hungAt = hangMark.get(j.id);
      if (j.result === "pass" && hungAt !== undefined && !j.steps.some((s) => trace.sawFactFrom(j.id, s.dom_fact, hungAt))) j.result = "blocked";
      if (j.result === "pass" && (unseen.get(j.id)?.size ?? 0) > 0) {
        j.result = "blocked";
        j.unseen_text = true;
      }
      if (j.result === "blocked" && unseenBlocked.has(j.id) && j.seen_fail_unsure === undefined) j.unseen_text = true;
      const why = unsureFail.get(j.id);
      if (j.result !== "fail" || why === undefined) continue;
      j.result = "blocked";
      j.seen_fail_unsure = why;
    }
    // The error count is the server's own, journey by journey: what the model sent is replaced.
    for (const j of answer.journeys) j.console_errors = Math.min(trace.errorsOf(j.id), MAX_CONSOLE_ERRORS);
    // Bug 175: for every journey that was begun, how many writes the browser saw while it was checked. Left out when no browser ever started (nothing was observed).
    // One the answer does not name is listed when something was written under it: leaving a point out of the answer must not take its write off the record.
    const inAnswer = new Set(answer.journeys.map((j) => j.id));
    const named = [...journeyWrites.keys()].filter((id) => (inAnswer.has(id) ? !unknownJourneys.has(id) : journeyWrites.get(id)! > 0));
    const writes = driver === undefined || named.length === 0 ? undefined : { writes_seen: Object.fromEntries(named.map((id) => [id, journeyWrites.get(id)!])) };
    // Bug 177: the reloads the driver performed, for every journey this answer names that was begun (0 when none). Left out when no browser ever started, like the writes. A journey never begun has no entry.
    const reloaded = answer.journeys.map((j) => j.id).filter((id) => journeyReloads.has(id));
    const reloads = driver === undefined || reloaded.length === 0 ? undefined : { reloads_seen: Object.fromEntries(reloaded.map((id) => [id, journeyReloads.get(id)!])) };
    // Set after what the model sent, so neither key can be its own.
    const record = opts.refusals === undefined || waiting === undefined ? undefined : { schema: ANSWER_SCHEMA, refusals: opts.refusals.report(waiting) };
    // A journey that wrote is measured from its last write. One that did not (what the browser keeps sends nothing) is measured from its last action, so there the page is read
    // after the reload before anything else is clicked.
    // `acted`: the journeys where the tester clicked, typed, chose or pressed. A point that only opened and read saved nothing by the tester's own hand.
    const faults = acts === undefined ? [] : answer.journeys.flatMap((j) => (trace.faultsOf(j.id).length === 0 ? [] : [[j.id, trace.faultsOf(j.id)] as const]));
    const seenActs = acts === undefined ? undefined : { ...acts.report(new Map(answer.journeys.map((j) => [j.id, j.steps.map((s) => trace.factReads(j.id, s.dom_fact, actMarks.get(j.id)))]))), ...(faults.length === 0 ? {} : { console_kinds: Object.fromEntries(faults) }) };
    const after = opts.savesPoints !== true ? undefined : { acted: answer.journeys.filter((j) => actedAt.has(j.id)).map((j) => j.id), seen_after_reload:answer.journeys.filter((j) => changedAt(j.id) !== undefined && j.steps.some((s) => trace.sawFactSince(j.id, s.dom_fact, changedAt(j.id)! + 1) || afterChange(j.id, s.dom_fact))).map((j) => j.id),
      // A journey that changed nothing has no last change to be measured from: there, a quoted fact read since its own last reload. Never counted for a change.
      seen_on_reload: answer.journeys.filter((j) => changedAt(j.id) === undefined && lastReloadAt.has(j.id) && j.steps.some((s) => trace.sawFactSince(j.id, s.dom_fact, lastReloadAt.get(j.id)!))).map((j) => j.id) };
    const firsts = opts.savesPoints !== true ? [] : answer.journeys.flatMap((j) => { const line = trace.firstErrorOf(j.id); return line === undefined ? [] : [[j.id, line] as const]; });
    return { ...answer, ...extra, ...writes, ...reloads, ...after, ...(firsts.length === 0 ? {} : { console_first: Object.fromEntries(firsts) }), ...seenActs, ...record, ...(opts.refusals === undefined ? {} : { tool_calls: spent.slice(), ...(covered.length === 0 ? {} : { covered: covered.slice() }) }) };
  };
  /** Where points are saved one by one, every file but the final answer says `partial`: the cloud never counts such a file as a finished check. */
  const writeAnswer = async (answer: Written, final = false): Promise<void> => {
    const json = JSON.stringify(opts.savesPoints === true && !final ? { ...answer, partial: true } : answer);
    const file = path.join(opts.jobDir, "answer.json");
    const text = scrub(opts.answerFilter?.(json) ?? json);
    if (!written) await fs.writeFile(file, text, { flag: "wx", mode: 0o600 });
    else {
      // Whatever an earlier failed write left goes first: the new file must be ours, never one found there.
      await fs.rm(`${file}.next`, { force: true });
      await fs.writeFile(`${file}.next`, text, { flag: "wx", mode: 0o600 });
      await fs.rename(`${file}.next`, file);
    }
    written = true;
  };
  let stopped = false;
  let finish!: () => void;
  const done = new Promise<void>((resolve) => (finish = resolve));

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    clearTimeout(stopWatch);
    await driver?.close().catch(() => undefined);
    finish();
  };
  // The whole job is bounded even when the model's CLI goes quiet: the browser is closed (its process group with it) when the time is up.
  const stopWatch = setTimeout(() => void stop(), MAX_JOB_MS);
  stopWatch.unref();

  /** The browser, started on the first call that needs it. */
  const browser = async (): Promise<PageDriver> => {
    if (stopped) throw new ToolError("job_stopped");
    if (base === undefined) throw new ToolError("bad_base_url");
    if (driver !== undefined) return driver;
    const executablePath = opts.executablePath ?? findChromium(opts.hostEnv);
    if (executablePath === undefined) throw new ToolError("no_browser");
    const started = await open({ base, executablePath, jobDir: opts.jobDir, storageStatePath: opts.storageStatePath, hostEnv: opts.hostEnv, ignoreHttpsErrors: opts.ignoreHttpsErrors, ...(opts.bypassSecret !== undefined && bypassAllowedFor(base, opts.cloudOrigin) ? { bypassSecret: opts.bypassSecret } : {}), ...(opts.log === undefined ? {} : { log: opts.log }), onConsole: (t, x, r) => trace.console(t, cleanPageText(x, 300), r), ...(opts.refusals === undefined ? {} : { onFault: (kind: string) => trace.fault(kind) }), ...(opts.refusals === undefined ? {} : { refusals: opts.refusals }) });
    // The job may have been stopped while the browser was starting: nothing launched after a stop is kept.
    if (stopped) {
      await started.close().catch(() => undefined);
      throw new ToolError("job_stopped");
    }
    driver = started;
    return started;
  };

  /** Called before a tool that acts on the page. */
  const acted = (d: PageDriver): void => {
    if (currentJourney === undefined) return;
    actedAt.set(currentJourney, d.reloads());
    const mark = trace.mark(currentJourney);
    actMarks.set(currentJourney, { first: actMarks.get(currentJourney)?.first ?? mark, last: mark, reloads: d.reloads() });
  };

  // How many of a journey's clicks, keys, typings and choices wrote. A write outside one (a page that writes as it loads, or a late one) is nobody's; after the first writing
  // act it may be a late part of the change or the undo, so it is `loose`, and then only a read after the last write counts.
  const writing = new Map<string, { acts: number; loose: boolean }>();
  let span = { acting: false, from: 0 };
  const writingOf = (id: string): { acts: number; loose: boolean } => {
    const kept = writing.get(id) ?? { acts: 0, loose: false };
    if (id !== currentJourney || (driver?.writes() ?? 0) <= span.from) return kept;
    return span.acting ? { acts: kept.acts + 1, loose: kept.loose } : { acts: kept.acts, loose: kept.loose || kept.acts > 0 };
  };
  /** Called before an act, a load or a change of journey: what was written since the last such call is charged to it. */
  const newSpan = (acting: boolean): void => {
    if (currentJourney !== undefined) writing.set(currentJourney, writingOf(currentJourney));
    span = { acting, from: driver?.writes() ?? 0 };
  };
  /** Said when an act of this point has written and the page has not been loaded since. */
  const reloadOwed = (): string =>
    opts.savesPoints === true && driver !== undefined && currentJourney !== undefined && writingOf(currentJourney).acts > 0 && driver.reloadsSinceWrite() === 0
      ? "\nnote: this point has saved something since the page was last loaded; it needs one more reload, and a read of the page after it, before it counts."
      : "";

  // The browser's load count when something was last typed, chosen or keyed: until the next load the screen may hold what the tester put there, so a read then is no proof of what was saved.
  let typedAt: number | undefined;
  /** Records page content the model was shown, with how many reloads came before it and, on a page loaded after the latest write, how many writing acts it can show. */
  const observe = (text: string, whole = false): void => {
    if (typedAt !== undefined && typedAt === driver?.reloads()) trace.observe(text, 0, 0, whole);
    else trace.observe(text, driver?.reloads() ?? 0, currentJourney !== undefined && (driver?.reloadsSinceWrite() ?? 0) > 0 ? writingOf(currentJourney).acts : 0, whole);
  };

  /** Text the model is shown: cleaned, cut and fenced. Not logged for grounding: use `fromPage` for what the page itself held. */
  const shown = (status: string, raw: string, max = MAX_RESULT_CHARS): Reply => ok(fenced(status, cleanPageText(raw, max)));
  /** Page content the model is shown: as `shown`, and logged in the current journey's record. */
  const fromPage = (status: string, raw: string, max = MAX_RESULT_CHARS): Reply => {
    const text = cleanPageText(raw, max);
    observe(text);
    return ok(fenced(status, text));
  };

  /** Where the page is, as a path (an address would be stripped as a link). */
  const where = (d: PageDriver): string => {
    try {
      const u = new URL(d.url());
      return u.protocol === "about:" ? "about:blank" : `${u.pathname}${u.search}`;
    } catch {
      // fx-swallow-ok: an address that does not parse is shown as unknown
      return "unknown";
    }
  };

  // How many refused loads the model has been told about. One refused between two calls (a page's timer) belongs to neither, so the next `open` names it.
  let refusalsTold = 0;
  /** After an action: the page must still be on the base origin. If it is not, it is parked on about:blank and the journey is over. */
  const afterAction = async (d: PageDriver, blockedBefore: number): Promise<Reply | undefined> => {
    if (base === undefined) return undefined;
    const refusals = d.blocked().navigations;
    if (!isAllowedUrl(d.url(), base) || refusals > blockedBefore) refusalsTold = refusals;
    if (!isAllowedUrl(d.url(), base)) {
      try {
        await d.go("about:blank");
      } catch {
        // fx-swallow-ok: parking is best effort (a failed load can be mid-navigation); the journey is over either way
      }
      return fail("left_origin");
    }
    return refusals > blockedBefore ? fail("left_origin") : undefined;
  };

  const run = async (name: string, a: Record<string, unknown>): Promise<Reply> => {
    if (name === "submit_answer") {
      if (accepted) return fail("already_submitted");
      const verdict = groundAnswer(a.envelope, trace);
      if (!verdict.ok) return fail("answer_rejected", verdict.reason.endsWith("dom_fact_not_seen") ? `${verdict.reason}: that dom_fact is not text from a snapshot of this journey. Copy the whole line the page shows, exactly (no quotes around it, no description) and submit again.` : verdict.reason.endsWith("bad_value") ? `${verdict.reason}: keep each did and dom_fact under 300 characters, result one of the allowed words, and submit again.` : verdict.reason);
      const stranger = opts.journeyIds === undefined ? -1 : (JSON.parse(verdict.json) as Written).journeys.findIndex((j) => !opts.journeyIds!.has(j.id));
      if (stranger >= 0) return fail("answer_rejected", `journey ${stranger}: unknown_journey. This check has only these ids: ${[...opts.journeyIds!].join(", ")}. Use them and submit again.`);
      // The signed-in account is recorded here, by the server, from the app's own identity route through the saved session. The model cannot set it (a `signed_in_as` of its own was
      // refused above); when the lookup gives nothing the field is left out, and the cloud then fails the row closed.
      await quietWait();
      settleWrites(true);
      // Noted here: the identity call below takes a while, and a read the page starts during it is not one with no answer.
      const waiting = opts.refusals?.waiting();
      const login = driver === undefined ? undefined : await driver.identity().catch(() => undefined);
      // D#749 VERIFY-SIGNIN-EXPIRY: a browser that was started and got no account from the app's identity route holds a sign-in the app no longer knows. The server says so with one fixed word, so the
      // cloud waits for a new sign-in instead of calling it the wrong account. With no browser started there was no sign-in to read, and the server says that instead (`browser_not_started`), so the cloud
      // does not call it the wrong account either.
      const extra = login !== undefined ? { signed_in_as: login } : driver !== undefined ? { signed_in_as_unavailable: SIGNED_IN_AS_UNAVAILABLE } : { browser_not_started: true };
      const given = (JSON.parse(verdict.json) as Written).journeys;
      // Judged when a fail is reported; another word leaves a saved fail as it was judged. Proof a person can see keeps a fail a fail: the server's own count of console
      // errors, or the line the tester quotes as `visible_fault`, which it must have been shown.
      const partial = a.more === true;
      for (const j of given) {
        const fault = j.visible_fault;
        delete j.visible_fault;
        const hidden = (unseen.get(j.id)?.size ?? 0) > 0;
        if (j.result === "blocked" && hidden) unseenBlocked.add(j.id);
        else unseenBlocked.delete(j.id);
        if (j.result !== "fail") continue;
        const proof = trace.errorsOf(j.id) > 0 || (typeof fault === "string" && trace.sawFact(j.id, fault));
        // A point whose page stopped answering stays unsure: a later whole look at a new page says nothing of what hung.
        const why = proof ? undefined : hidden ? "text_unseen" : (poorLook.get(j.id) ?? (hangs.has(j.id) ? "page_too_large" : undefined));
        if (why === undefined) {
          unsureFail.delete(j.id);
          // A point that could not be checked never gains a clean fail from what was seen before or around the loss; one saved before it stands.
          if (opts.savesPoints === true && !notCheckable.has(j.id) && !(partial && !journeyWrites.has(j.id))) cleanFails.add(j.id);
        } else if (!cleanFails.has(j.id)) unsureFail.set(j.id, why);
      }
      const { all: journeys, kept, early } = opts.savesPoints === true ? save(given, partial) : { all: given, kept: [], early: [] };
      const notes = `${kept.length === 0 ? "" : `; saved as fail before and still fail: ${kept.join(", ")}`}${early.length === 0 ? "" : `; not saved, call begin_journey first: ${early.join(", ")}`}`;
      let answer = compose(journeys, extra, waiting);
      if (opts.needsReload !== undefined) {
        const lines = missingEvidence(journeys, {
          needsReload: opts.needsReload,
          writes: (id) => journeyWrites.get(id) ?? 0,
          reloads: (id) => journeyReloads.get(id) ?? 0,
          readAfterReload: (id, fact) => trace.sawFactSince(id, fact, lastReloadAt.get(id) ?? Number.POSITIVE_INFINITY) || (opts.savesPoints === true && afterChange(id, fact)),
          ...(opts.savesPoints === true ? { readAfterAction: (id: string, fact: string) => changedAt(id) !== undefined && trace.sawFactSince(id, fact, changedAt(id)! + 1), acted: (id: string) => actedAt.has(id) } : {}),
        });
        // A hand-back is a call of the job's budget; with none left the answer stands as it is.
        // A journey still lacking evidence gains none by being submitted again.
        if (held !== undefined) answer = stricter(held.answer, answer, lackingIds(lines));
        if (!partial && lines.length > 0 && handBacks < MAX_HAND_BACKS && trace.takeCall()) {
          handBacks += 1;
          held = { answer, extra };
          await writeAnswer(answer);
          const lacking = lackingIds(lines);
          return fail("answer_handed_back", handBackText(lines, journeys.filter((j) => j.kept === "nothing" && lacking.has(j.id)).map((j) => j.id)));
        }
      }
      if (partial) {
        // Held like a handed-back answer, so what happens later in the run can still count against it.
        held = { answer, extra };
        await writeAnswer(answer);
        return ok(`saved ${journeys.length} journeys, not final${notes}`);
      }
      await writeAnswer(answer, true);
      accepted = true;
      return ok(`answer accepted${notes}`);
    }
    if (name === "begin_journey") {
      if (!JOURNEY_ID.test(a.id as string)) return fail("bad_arguments");
      if (opts.journeyIds !== undefined && !opts.journeyIds.has(a.id as string)) return fail("unknown_journey", `This check has only these ids: ${[...opts.journeyIds].join(", ")}. Use one of them.`);
      await quietWait();
      settleWrites(true);
      newSpan(false);
      trace.begin(a.id as string);
      currentJourney = a.id as string;
      opts.refusals?.journey(currentJourney);
      acts?.journey(currentJourney);
      if (!journeyWrites.has(currentJourney)) journeyWrites.set(currentJourney, 0);
      if (!journeyReloads.has(currentJourney)) journeyReloads.set(currentJourney, 0);
      if (browserDown) notCheckable.add(currentJourney);
      return ok("journey started");
    }
    if (name === "console") {
      const here = trace.consoleHere();
      return shown(`console_errors: ${here.errors}\nrefused_requests_not_counted: ${here.refused}`, here.lines.join("\n"));
    }
    if (!trace.started()) return fail("no_journey", "call begin_journey with the journey id first");
    if (!trace.takeCall()) return fail("call_budget_used", "submit_answer now");
    // No more is tried for a point whose page has hung as often as allowed: each try costs minutes.
    if (currentJourney !== undefined && (hangs.get(currentJourney) ?? 0) >= MAX_HANGS_PER_POINT) return fail("page_stuck", "the page stopped answering twice for this point: report it blocked and go on with the next one");
    const d = await browser();
    const blockedBefore = d.blocked().navigations;
    const large = d.tooLarge?.() ?? 0;
    const hidden = d.textHidden?.() ?? 0;
    const stuckBefore = d.stuck();
    const noteTooLarge = (): void => {
      if ((d.tooLarge?.() ?? 0) > large && currentJourney !== undefined) {
        poorLook.set(currentJourney, "page_too_large");
        seenWhole.delete(currentJourney);
      }
      const more = d.stuck() - stuckBefore;
      if (more > 0 && currentJourney !== undefined) {
        const count = (hangs.get(currentJourney) ?? 0) + more;
        hangs.set(currentJourney, count);
        hangMark.set(currentJourney, trace.mark(currentJourney));
        if (count >= MAX_HANGS_PER_POINT) notCheckable.add(currentJourney);
      }
    };
    if (ACTIONS.has(name as string) && currentJourney !== undefined) seenWhole.delete(currentJourney);
    const unseenBefore = d.unseen?.() ?? 0;
    const noteUnseen = (): boolean => {
      if ((d.unseen?.() ?? 0) <= unseenBefore || currentJourney === undefined) return false;
      const set = unseen.get(currentJourney) ?? new Set<string>();
      unseen.set(currentJourney, set.add(name === "wait_text" ? `text:${String(a.text)}` : `ref:${String(a.ref)}`));
      return true;
    };
    const str = (k: string): string => a[k] as string;
    let reply: Reply;
    const marked = currentJourney;
    const markBefore = marked === undefined ? undefined : actMarks.get(marked);
    if (ACTIONS.has(name as string)) opts.refusals?.acted();
    try {
      switch (name) {
        case "open": {
          const target = base === undefined ? undefined : resolveOpenPath(str("path"), base);
          if (target === undefined) return fail("bad_path");
          newSpan(false);
          await acts?.before(d, currentJourney, { t: "open" });
          await d.go(target);
          reply = shown(blockedBefore > refusalsTold ? "opened (before this, the page tried to load an address outside the app and was refused)" : "opened", where(d));
          refusalsTold = blockedBefore;
          break;
        }
        case "snapshot": {
          const find = a.find === undefined ? undefined : str("find").trim();
          if (find !== undefined && find.length < FIND_MIN) return fail("bad_arguments", `find takes at least ${FIND_MIN} characters`);
          const page = await d.scan(find);
          const found = page.found ?? 0;
          // Words searched for in a place too long to search are held like a waited-for text that could not be checked, until a wait sees them.
          const unsearched = find !== undefined && found === 0 && (d.tooLarge?.() ?? 0) > large;
          if (unsearched && currentJourney !== undefined) unseen.set(currentJourney, (unseen.get(currentJourney) ?? new Set<string>()).add(`text:${find}`));
          const part = find === undefined ? "" : found === 0 ? (unsearched ? "\nfound: a place with your text could not be searched, so this is no sign that the text is absent. The point goes to a person unless wait_text with the same text finds it; report it blocked, not failed, if you cannot read it another way" : "\nfound: no place shows that text now; take a snapshot without find") : found === 1 ? "\nfound: 1 place with your text; only it and what is around it are listed" : `\nfound: ${found}${found >= FIND_COUNTED ? " or more" : ""} places with your text, so check which one you mean${found > FIND_PLACES ? `; the first ${FIND_PLACES} are listed` : ""}; only they and what is around them are listed`;
          const snap = snapshotBody(page.elements, page.text, page.omitted);
          const whole = snap.whole && find === undefined && page.unshown !== true && (d.tooLarge?.() ?? 0) === large && (d.textHidden?.() ?? 0) === hidden;
          for (const piece of snap.observed) observe(piece, whole);
          const left = snap.omitted === 0 ? "" : `\n${snap.omitted} more elements are not listed. Opening, closing or filtering something, or clicking further down, brings others in.`;
          const unshown = page.unshown === true ? "\nThe page has text, but none of it is shown right now (it may still be appearing). Wait, then take a new snapshot." : "";
          reply = ok(fenced(`blocked_requests: ${d.blocked().requests}${part}${left}${unshown}`, snap.text));
          // A look at a part of the page is no whole look.
          if (find === undefined && currentJourney !== undefined && (d.tooLarge?.() ?? 0) === large && !snap.text.includes("[redacted]")) {
            poorLook.delete(currentJourney);
            seenWhole.add(currentJourney);
          }
          break;
        }
        case "click": {
          acted(d);
          newSpan(true);
          await acts?.before(d, currentJourney, { t: a.button === "right" ? "right" : a.count === 2 ? "double" : "click" }, str("ref"));
          const after = await d.click(str("ref"), a.count === 2 ? 2 : 1, a.button === "right" ? "right" : undefined);
          reply = shown(a.button !== "right" ? "clicked" : after?.menu === false ? "right-clicked, but no menu appeared" : "right-clicked", where(d));
          break;
        }
        case "download_check": {
          newSpan(false);
          await acts?.before(d, currentJourney, { t: "download" }, str("ref"));
          const proof = await d.downloadCheck(str("ref"));
          // The values are what the app's headers said, cleaned to a short alphabet in download.ts; they are the only text of this tool the answer may quote.
          observe(proofValues(proof));
          reply = ok(fenced("download_checked", proofLine(proof)));
          break;
        }
        case "type":
          acted(d);
          newSpan(true);
          await acts?.before(d, currentJourney, { t: "type" });
          typedAt = d.reloads();
          await d.fill(str("ref"), str("text"));
          reply = ok("typed");
          break;
        case "select":
          acted(d);
          newSpan(true);
          await acts?.before(d, currentJourney, { t: "select" });
          typedAt = d.reloads();
          await d.choose(str("ref"), str("option"));
          reply = ok("selected");
          break;
        case "press":
          acted(d);
          newSpan(true);
          await acts?.before(d, currentJourney, { t: "key", key: actKey(str("key")) });
          typedAt = d.reloads();
          await d.press(str("key"));
          reply = ok("pressed");
          break;
        case "reload":
          newSpan(false);
          await acts?.before(d, currentJourney, { t: "reload" });
          await d.reload();
          reply = shown("reloaded", where(d));
          break;
        case "wait_text": {
          const found = await d.waitText(str("text"), (a.seconds === undefined ? 5 : (a.seconds as number)) * 1000);
          if (found === false && currentJourney !== undefined && (d.unseen?.() ?? 0) > unseenBefore && covered.length < MAX_COVERED) covered.push([currentJourney, spent.length, str("text")]);
          // A text that could not be checked is held like an unseen one.
          const unchecked = found === false && (d.tooLarge?.() ?? 0) > large;
          if (unchecked && currentJourney !== undefined) unseen.set(currentJourney, (unseen.get(currentJourney) ?? new Set<string>()).add(`text:${str("text")}`));
          // Only a later wait that sees the same text ends the hold, and the text is no longer named. A snapshot's words never do: they can be a list's options or a field's value.
          if (found !== false && currentJourney !== undefined) {
            unseen.get(currentJourney)?.delete(`text:${str("text")}`);
            for (let i = covered.length - 1; i >= 0; i -= 1) if (covered[i]![0] === currentJourney && covered[i]![2] === str("text")) covered.splice(i, 1);
          }
          reply = typeof found === "string" ? fromPage("text_visible", found, 300) : ok(found ? "text_visible" : unchecked ? "text_not_checked: the page was too large to check; report the point blocked, not failed. A pass goes to a person unless a later wait_text for the same text finds it." : noteUnseen() ? 'text_unseen: the text is on the page but cannot be seen, most often because another window or a dialog covers it: bring it to the front and look again. If you can also SEE a fault (an error, a wrong value), add "visible_fault": "<the line that shows it>" to this journey when you answer; without it a person judges this point. A pass also goes to a person while this text stays unseen: uncover it and use wait_text with the same text again. Only that clears it; a snapshot does not.' : "text_not_visible");
          break;
        }
        default: {
          // read_number
          const text = cleanPageText(await d.textOf(str("ref")), 300);
          const numbers = numbersIn(text);
          const partly = (d.textHidden?.() ?? 0) > hidden;
          // Where a snapshot has just shown the whole page, the tester has the words; else what is missing may only be hidden.
          if (partly && currentJourney !== undefined && !seenWhole.has(currentJourney) && !poorLook.has(currentJourney)) poorLook.set(currentJourney, "text_hidden");
          reply = fromPage(`numbers: ${JSON.stringify(numbers)}${partly ? " (part of this text is hidden from you: if what you look for is missing, report the point blocked, not failed)" : ""}`, text);
        }
      }
      if (ACTIONS.has(name as string)) await acts?.after();
    } catch (error) {
      // An act that failed is not the point's last act: what was read before it keeps its place in the record.
      if (ACTIONS.has(name as string) && marked !== undefined) {
        if (markBefore === undefined) actMarks.delete(marked);
        else actMarks.set(marked, markBefore);
      }
      if (ACTIONS.has(name as string)) await acts?.after(true);
      noteTooLarge();
      noteUnseen();
      settleWrites();
      lastActionAt = Date.now();
      // A refused navigation aborts the load, which the browser reports as a failure: it is the origin pin that answers, not the failure.
      const left = await afterAction(d, blockedBefore);
      if (left !== undefined) return left;
      throw error;
    }
    noteTooLarge();
    settleWrites();
    if (["click", "type", "select", "press", "snapshot"].includes(name as string)) reply = { ...reply, text: reply.text + reloadOwed() };
    lastActionAt = Date.now();
    return (await afterAction(d, blockedBefore)) ?? reply;
  };

  const callRaw = async (name: unknown, args: unknown): Promise<Reply> => {
    if (stopped) return fail("job_stopped");
    const table = toolTable(opts.savesPoints === true);
    const def = typeof name === "string" && Object.hasOwn(table, name) ? table[name] : undefined;
    if (def === undefined || typeof name !== "string") return fail("unknown_tool");
    const checked = checkArgs(def, args);
    if (checked === undefined) return fail("bad_arguments");
    if (trace.expired(now())) return fail("job_time_used");
    try {
      return await run(name, checked);
    } catch (error) {
      // fx-swallow-ok: a failed action is answered with a closed error code; the browser's message can carry page text and is not forwarded
      const code = error instanceof ToolError && TOOL_CODES.has(error.code) ? error.code : "action_failed";
      if (code === "browser_down") {
        browserDown = true;
        if (currentJourney !== undefined) notCheckable.add(currentJourney);
      }
      // D#749: when the browser cannot start, no journey can be checked; the answer still has to go in through submit_answer, or the run ends with no answer at all.
      return fail(code, code === "browser_down" ? "the browser is gone: answer every point not yet checked as blocked with submit_answer now" : BROWSER_DOWN_CODES.has(code) ? "the browser cannot start: answer every journey blocked with submit_answer now" : code === "stale_ref" ? "take a new snapshot and use a ref from it" : code === "page_stuck" ? "the page stopped answering, so it was closed and an empty one opened: open the address again. A fault you report on this point goes to a person, and after a second time the point is to be reported blocked." : "");
    }
  };

  /**
   * After a call, a held answer takes in what now counts against it: more writes, fewer reloads, more refusals and errors. A later submit that was refused withdraws the passes it
   * no longer claimed, so an answer the tester has since gone back on is not what stands. Nothing here can make it easier to accept.
   */
  const tightenHeld = async (name: unknown, args: unknown, handedBack: boolean): Promise<string[]> => {
    if (held === undefined || accepted || handedBack) return [];
    let takenBack: string[] = [];
    if (name === "submit_answer") {
      const passed = held.answer.journeys.filter((j) => j.result === "pass").map((j) => j.id);
      held.answer = withdraw(held.answer, notPassed(args));
      takenBack = held.answer.journeys.filter((j) => j.result !== "pass" && passed.includes(j.id)).map((j) => j.id);
      // A pass taken back stays taken back when a later call composes the saved journeys again.
      for (const j of held.answer.journeys) if (saved.has(j.id)) saved.set(j.id, j);
    } else {
      settleWrites();
      held.answer = stricter(held.answer, compose(held.answer.journeys, held.extra, opts.refusals?.waiting()));
    }
    // An answer that could not be brought up to date is not left standing.
    await writeAnswer(held.answer).catch(async () => {
      written = false;
      await fs.rm(path.join(opts.jobDir, "answer.json"), { force: true }).catch(() => undefined);
    });
    return takenBack;
  };

  /** Every reply goes through here last: the exact bypass secret, should a page echo the header it was sent, is replaced by a fixed placeholder. */
  // What the check spent its calls and time on, kept where refusals are: the tool, when it began, how long it took and how long its answer was. Nothing it said or was told.
  const born = now();
  const spent: [tool: string, atMs: number, ms: number, chars: number][] = [];
  // A waited-for text that was on the page and could not be seen: the point, the call's place in `spent`, and the tester's own search words (bounded as a tool's text is; masked with the rest of the answer, so not cut here). Never the page's.
  const covered: [journey: string, call: number, sought: string][] = [];
  const call = async (name: unknown, args: unknown): Promise<Reply> => {
    const from = now();
    const before = handBacks;
    const reply = await callRaw(name, args);
    const takenBack = await tightenHeld(name, args, handBacks !== before);
    // The tester is told, or it would go on saving new points only and never learn that earlier passes no longer count.
    const note = takenBack.length === 0 ? "" : `\nNo longer counted as passed, because this submit_answer did not say so or could not be read: ${takenBack.join(", ")}. Send each of them again.`;
    const text = scrub(reply.text + note);
    const tool = typeof name === "string" && Object.hasOwn(toolTable(opts.savesPoints === true), name) ? name : "unknown";
    if (opts.refusals !== undefined && spent.length < MAX_SPENT) spent.push([tool, from - born, now() - from, text.length]);
    return { ...reply, text };
  };

  const send = (message: unknown): void => void opts.output.write(`${JSON.stringify(message)}\n`);
  const handle = async (line: string): Promise<void> => {
    let msg: { id?: unknown; method?: unknown; params?: Record<string, unknown> };
    try {
      msg = JSON.parse(line) as typeof msg;
    } catch {
      // fx-swallow-ok: a line that is not JSON gets the protocol's parse error
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      return;
    }
    if (msg === null || typeof msg !== "object" || msg.id === undefined) return;
    const id = msg.id;
    const params = msg.params ?? {};
    switch (msg.method) {
      case "initialize":
        return send({ jsonrpc: "2.0", id, result: { protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fxverify", version: "1" } } });
      case "tools/list":
        return send({ jsonrpc: "2.0", id, result: { tools: toolList(opts.savesPoints === true) } });
      case "tools/call": {
        const reply = await call(params.name, params.arguments);
        return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: reply.text }], isError: reply.error } });
      }
      case "ping":
        return send({ jsonrpc: "2.0", id, result: {} });
      default:
        return send({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } });
    }
  };

  // One line at a time, in order: a call finishes before the next starts.
  let buffer = "";
  let queue: Promise<void> = Promise.resolve();
  opts.input.setEncoding("utf8");
  opts.input.on("data", (chunk: string) => {
    if (stopped) return;
    buffer += chunk;
    if (buffer.length > 2_000_000) {
      // A line this long is not the protocol: stop the job, drop what was read and stop reading.
      buffer = "";
      opts.input.destroy();
      return void stop();
    }
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) if (line.trim() !== "") queue = queue.then(() => handle(line));
  });
  opts.input.on("end", () => void queue.then(stop));
  opts.input.on("close", () => void queue.then(stop));
  return { done, stop };
}
