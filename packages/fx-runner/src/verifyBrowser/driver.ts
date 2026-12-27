import { accessSync, constants as fsConstants, existsSync, promises as fs, readdirSync, statSync } from "node:fs";
import path from "node:path";
import type { CDPSession, Browser, BrowserContext, Locator, Page } from "playwright-core";
import type { LoginSession } from "../commands/verifyLogin.js";
import { identityGetter, signedInAs } from "./identity.js";
import { loadPlaywright } from "./loadPlaywright.js";
import { clickBareRegion, KEY_NAMES, keyProblem, watchForMenu } from "./gestures.js";
import { isDownloadResponse, proofFromHeaders, type DownloadProof } from "./download.js";
import { readScopedState } from "./stateScope.js";
import { headersWithBypass } from "./bypass.js";
import type { RefusalLog, SeenRequest } from "./refusals.js";
import { hostRulesArg, isAllowedUrl, type BasePin } from "./pin.js";
import { startOriginProxy, type OriginProxy } from "./proxy.js";
import { SNAPSHOT_SCRIPT, type RawElement } from "./snapshot.js";
import { SEEN_TEXT, SHOWN_ROW, UNCHECKED_MARK } from "./veil.js";
import { acceptedWrite, AcceptedWrites, failedLoadKind, pageErrorKind, SIGHT_SCRIPT, type SentWrite } from "./acts.js";
// The record names this job's TMPDIR so a re-claim can remove the folder of a server killed before its own `close` (settingsFile.ts `clearVerifyLeftovers`).
import { BROWSER_TMP_PREFIX, BROWSER_TMP_RECORD } from "./tmpRecord.js";

/**
 * D#749 V2c-2a: the one place a browser is started. Chromium comes from the runner's settings (the browsers directory first, then the system's Chrome or
 * Chromium), never from a running Chrome of the person's. Every job gets a fresh browser and a context built from the storage-state file it is given: `readScopedState` (stateScope.ts)
 * reads it once, refuses it when it holds another origin, and hands the checked object to the context; it is never logged and nothing is written back to it. The browser's environment is a short allowlist plus a throwaway HOME
 * inside the job directory and a throwaway TMPDIR in a short private directory (`browserTmpParent`), so no token of the runner's reaches it. Playwright puts the browser's profile in a fresh
 * temp directory of its own and removes it when the browser closes; the job's HOME and TMPDIR are removed by `close` below.
 */
export const ACTION_MS = 10_000;

/** The longest path a Unix socket can be bound at on Linux (`sun_path` is 108 bytes with its terminating zero). */
export const UNIX_SOCKET_PATH_MAX = 107;
/** What Chromium adds under its TMPDIR for its singleton socket: `/org.chromium.Chromium.XXXXXX/SingletonSocket`. */
const CHROMIUM_SOCKET_NAME_ROOM_TEXT = "/org.chromium.Chromium.XXXXXX/SingletonSocket";
export const CHROMIUM_SOCKET_NAME_ROOM = Buffer.byteLength(CHROMIUM_SOCKET_NAME_ROOM_TEXT, "utf8");


/**
 * D#749: where the browser's TMPDIR is made. Chromium binds its singleton socket under TMPDIR; a TMPDIR inside the job directory (`~/.fx-runner/jobs/<uuid>/tmp`) is longer than a socket
 * path may be, and Chromium then stops at start ("Socket path too long"). So the TMPDIR is a fresh private directory (`mkdtemp`, mode 0700) under the first candidate that is a writable
 * directory short enough for that socket: the TMPDIR the runner handed in (`hostEnv`), then `/tmp`. None: undefined, and the launch refuses with `browser_tmp_unavailable`.
 */
export function browserTmpParent(candidates: ReadonlyArray<string | undefined> = ["/tmp"]): string | undefined {
  for (const dir of candidates) {
    // Bytes, not UTF-16 units: the socket limit is on the encoded path.
    if (dir === undefined || !path.isAbsolute(dir) || Buffer.byteLength(path.join(dir, `${BROWSER_TMP_PREFIX}XXXXXX`), "utf8") + Buffer.byteLength(CHROMIUM_SOCKET_NAME_ROOM_TEXT, "utf8") > UNIX_SOCKET_PATH_MAX) continue;
    try {
      if (!statSync(dir).isDirectory()) continue;
      accessSync(dir, fsConstants.W_OK | fsConstants.X_OK);
      return dir;
    } catch {
      // fx-swallow-ok: a candidate that is missing or not writable is skipped; no candidate is the closed code at the launch
      continue;
    }
  }
  return undefined;
}
export const NAVIGATION_MS = 30_000;
/** How long one action or read of the page may take in all, past every time limit of its own. */
export const PAGE_MS = 45_000;
/** How long a page has to answer a trivial question before it counts as stuck. A busy page that answers within this is slow, not stuck: replacing it would lose what it was doing. */
export const PROBE_MS = 15_000;
/** How long closing a stuck page is waited for. */
const OPEN_MS = 30_000;
const CLOSE_MS = 3_000;
const ENV_ALLOWLIST = ["PATH", "LANG", "LC_ALL", "TZ", "FONTCONFIG_FILE", "FONTCONFIG_PATH"];
const KEYS: ReadonlySet<string> = new Set(KEY_NAMES);
/** The shape of an element ref, as SNAPSHOT_SCRIPT numbers them. */
export const REF = /^e[1-9]\d{0,5}$/;
/** Bug 177: whether opening `target` lands on the address the page already shows (same URL, fragment aside). An address that does not parse is not the same. */
export function sameAddress(target: string, current: string): boolean {
  try {
    const a = new URL(target);
    const b = new URL(current);
    a.hash = "";
    b.hash = "";
    return a.href === b.href;
  } catch {
    // fx-swallow-ok: an address that does not parse is simply not the same address
    return false;
  }
}

/** The methods that change state on the server. A POST that only reads (a search or GraphQL call) counts too: it errs on the side of asking for a reload. */
const WRITE_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);
/**
 * Requests our own app's shell sends on its own that keep nothing a person could look for: timing beacons, policy reports, a session refresh, and a preference call with
 * no store behind it. Not counted as writes when our own app is checked (`DriverConfig.ownApp`). In any other app these paths may well save.
 */
export const OWN_APP_NOT_A_SAVE = /^\/api\/(?:rum|csp-report|preferences|shell\/session)\/?$/;
/** Of those, the ones that could keep something after all: counted apart for the record of acts, which decides nothing. */
const QUIET_SAVE = /^\/api\/(?:preferences|shell\/session)\/?$/;
/** No window.open, target=_blank link or form target opens a page: a second page would have no redirect check of its own. */
export const NO_POPUPS_FLAG = "--block-new-web-contents";
/** Loopback goes through the proxy too (the browser would otherwise bypass it for 127.0.0.1, localhost and ::1). */
export const PROXY_BYPASS_FLAG = "--proxy-bypass-list=<-loopback>";
export const WEBRTC_FLAG = "--force-webrtc-ip-handling-policy=disable_non_proxied_udp";
/** Runs in every frame before the page's own script: WebRTC cannot be constructed. */
const NO_WEBRTC_SCRIPT = "for (const n of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel']) Object.defineProperty(window, n, { value: undefined, configurable: false, writable: false });";

/**
 * Runs one of our own page scripts against a found element. An element handle does not call a script given as text, so the element is put where the script picks
 * it up, and the text goes over the browser's control channel, which the page's content policy does not apply to.
 */
let handed = 0;
async function onElement(page: Page, found: Locator, script: string): Promise<unknown> {
  // A name of its own for each call: a look given up on may still run later, and must not take what the next one left.
  const key = `fxLooked${(handed += 1)}`;
  await found.evaluate((el, name) => void ((el as unknown as { ownerDocument: { defaultView: Record<string, unknown> } }).ownerDocument.defaultView[name] = el), key);
  return page.evaluate(`(() => { const el = window.${key}; delete window.${key}; return (${script})(el); })()`);
}

/** A refusal with a closed code. The message is the code: nothing a page said is ever in it. */
export class ToolError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "ToolError";
  }
}

const REFUSED_LOAD = /^Failed to load resource: (?:the server responded with a status of 40[13] |net::ERR_BLOCKED_BY_CLIENT)/;

export interface PageDriver {
  go(url: string): Promise<void>;
  url(): string;
  /** With `find`, only the places that hold that text are listed, and `found` says how many there are. `matched` is what each matched by, unmasked and for the redacting driver only, and `keep` names the places to list. */
  scan(find?: string, keep?: readonly number[]): Promise<{ elements: RawElement[]; text: string; omitted?: number; glued?: number[][][]; unshown?: boolean; found?: number; matched?: string[][] }>;
  /** A right-click also says whether a menu appeared. */
  click(ref: string, count?: 1 | 2, button?: "right"): Promise<{ menu: boolean } | void>;
  fill(ref: string, text: string): Promise<void>;
  choose(ref: string, option: string): Promise<void>;
  press(key: string): Promise<void>;
  reload(): Promise<void>;
  /**
   * Bug 175: clicks a download control and reports what the HEADERS of the file response said (status, media type, file name, length). Same-origin responses only; the response is aborted once its
   * headers are in, so no body is read and no file is saved. Throws `no_download_seen` when no download response comes.
   */
  downloadCheck(ref: string): Promise<DownloadProof>;
  waitText(text: string, ms: number): Promise<boolean | string>;
  textOf(ref: string): Promise<string>;
  /** How often a look so far met a page too large to check all of. */
  tooLarge?(): number;
  /** How often so far a page stopped answering and was replaced. Required, so that no wrapper can leave it out unnoticed. */
  stuck(): number;
  /** How many times text read from one element had words hidden from the tester (the redacting driver's own count). */
  textHidden?(): number;
  /** How often a waited-for or read text so far was on the page and kept from the eye. */
  unseen?(): number;
  /** Requests the route refused: all of them, and the ones that were page navigations. */
  blocked(): { requests: number; navigations: number };
  /**
   * Bug 175: how many state-changing requests (POST, PUT, PATCH, DELETE) the page has sent to the app since the browser started, counted by the driver's own request route, never from page or model
   * text. Page loads, script and style fetches and every other GET or HEAD are not writes. A request to another origin is refused and counted as blocked, not here.
   */
  writes(): number;
  /** How many writes of our own app to the two paths above were left out of `writes`. */
  quietWrites?(): number;
  /** How many times the browser reported a change to the page's local or session storage. Counted from the browser's own events; no key or value is read. */
  stored?(): number;
  /** The writes our own app answered with success, oldest first (acts.ts `acceptedWrite`). */
  accepted?(): readonly SentWrite[];
  /** The senders of accepted writes not kept (acts.ts `AcceptedWrites.lost`). */
  lostWrites?(): ReadonlySet<string> | undefined;
  /** What is on screen now and, with a ref, the element it names (else the focused one): acts.ts `SIGHT_SCRIPT`. */
  look?(ref?: string): Promise<unknown>;
  /**
   * Bug 177: how many times the driver itself reloaded the page or opened the address the page was already on (a same-URL navigation), since the browser started. Counted by the driver when the load
   * finished, never from page or model text; a reload that failed is not counted. It is what the server writes as `reloads_seen`.
   */
  reloads(): number;
  /**
   * Bug 177: of those, how many came after the last state-changing request the driver counted (a write resets it to 0). The server uses it to say what a reload could have shown: only a reload that followed
   * the journey's last write shows whether that write was kept.
   */
  reloadsSinceWrite(): number;
  /**
   * What the write count cannot see, for the server to mark a journey's count unknown (bug 175): `socketEvents` rises when a worker starts or a frame is sent through a same-origin WebSocket (opening one is not an event: bug 180) (a socket
   * can save without any request the route counts), `socketsOpen` is how many such channels are open now (same-origin sockets, and every dedicated or service worker that is alive, since a worker can open channels the driver does not see), `inFlight` is the app requests started and not yet finished, and `lastWriteAgoMs` is the time
   * since the last counted write (null if none).
   */
  activity(): { socketEvents: number; socketsOpen: number; inFlight: number; lastWriteAgoMs: number | null; lastStartAgoMs: number | null; workersOpen: number };
  /** The GitHub login the saved session is signed in as, from the app's own identity route (identity.ts), or undefined when the lookup gives nothing usable. Never throws. */
  identity(): Promise<string | undefined>;
  close(): Promise<void>;
}

export interface DriverConfig {
  /** The page's size; the browser's own default when absent. */
  viewport?: { width: number; height: number };
  base: BasePin;
  executablePath: string;
  jobDir: string;
  /** Path of a Playwright storage-state file; read once and checked by stateScope.ts before anything starts. */
  storageStatePath?: string | undefined;
  hostEnv: Readonly<Record<string, string | undefined>>;
  /** Tests only: the time one action or read may take in all (`PAGE_MS`). */
  pageMs?: number;
  /** Tests only: the time a page has to answer before it counts as stuck (`PROBE_MS`). */
  probeMs?: number;
  /** Tests only: run once a new page has been created, before its hooks are set, so a failure there can be provoked. */
  onNewPage?: (nth: number, page: Page) => void | Promise<void>;
  /** For tests only: how long a page that takes over may take to be made. */
  openMs?: number;
  /** Tests only: accept the self-signed certificate of a local https server. Nothing in production sets it. */
  ignoreHttpsErrors?: boolean | undefined;
  /**
   * D#6 P2: the public key hash (SPKI, SHA-256, base64) of the one certificate authority whose chains are accepted: a cloud sandbox's
   * firewall, which opens the connection to add headers. Every other certificate is checked as usual.
   */
  trustedCaSpki?: string | undefined;
  /** The Vercel protection bypass secret, only when the server found the base origin to be the registered cloud origin. Sent to the base origin alone (bypass.ts); never logged or reported. */
  bypassSecret?: string | undefined;
  /** Set only by the cloud sandbox's entry, whose one target is our own app under a session the cloud signed for it. Never read from a page, a path or a job. */
  ownApp?: boolean | undefined;
  /** `refusedLoad`: the browser's own message for a request answered 401 or 403, or stopped by our rules. */
  onConsole(type: string, text: string, refusedLoad?: boolean): void;
  /** A load that failed (other than a 401 or 403) or a page error, as a kind of acts.ts: only our own words, though the page chooses which. */
  onFault?: ((kind: string) => void) | undefined;
  /** When set, told of every request the browser sends and how it ended (refusals.ts). The sandbox server sets it; a runner does not. */
  refusals?: RefusalLog | undefined;
  /** Run on a download's file name before it is reduced to the safe alphabet. The sandbox server removes values with it; a runner sets nothing. */
  cleanFilename?: ((name: string) => string) | undefined;
  /** One line for whoever runs the server (its stderr), never the page's console, which the model reads. */
  log?: ((line: string) => void) | undefined;
}

/** The Chromium to run: the browsers directory named by PLAYWRIGHT_BROWSERS_PATH first (headless shell, then full Chromium), then Chrome or Chromium on PATH. */
export function findChromium(env: Readonly<Record<string, string | undefined>>, opts: { headed?: boolean } = {}): string | undefined {
  const dirs = (root: string, prefix: string): string[] => {
    try {
      return readdirSync(root).filter((n) => n.startsWith(prefix)).sort().reverse().map((n) => path.join(root, n));
    } catch {
      // fx-swallow-ok: an unreadable browsers directory means there is no browser there
      return [];
    }
  };
  const browsers = env.PLAYWRIGHT_BROWSERS_PATH;
  if (browsers !== undefined && path.isAbsolute(browsers)) {
    // The headless shell has no window, so the sign-in step (`verify-login`) skips it.
    for (const [prefix, sub, bin] of [["chromium_headless_shell-", "chrome-headless-shell", "chrome-headless-shell"], ["chromium-", "chrome-linux", "chrome"]] as const) {
      if (opts.headed === true && prefix.includes("headless")) continue;
      for (const dir of dirs(browsers, prefix)) {
        for (const inner of dirs(dir, sub)) if (existsSync(path.join(inner, bin))) return path.join(inner, bin);
      }
    }
  }
  for (const dir of (env.PATH ?? "").split(":").filter((d) => path.isAbsolute(d))) {
    for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) if (existsSync(path.join(dir, name))) return path.join(dir, name);
  }
  return undefined;
}

/** A navigation that failed with a network error (not an abort): Chromium then commits its own error page. Anchored at the start, since the rest of the message holds the address. */
const NET_LOAD_FAILED = /^(?:page\.goto: )?net::ERR_(?!ABORTED\b)[A-Z0-9_]+/;

/** What Playwright says when the page, the context or the browser is gone or has crashed. */
/**
 * What an action's error says happened. Only its first line is read, and only as a whole: the lines below are the call log, which quotes elements of the page, so nothing written
 * there may name a class. A page can also throw its own words into the first line, so whether the browser is gone is never read from text at all: it is asked of the browser
 * (see `gone`). The two classes left change only the wording of an ordinary failure.
 */
function classify(error: unknown): ToolError {
  if (error instanceof ToolError) return error;
  const first = (error instanceof Error ? error.message : "").split("\n", 1)[0]!;
  if (/^page\.goto: Download is starting$/.test(first)) return new ToolError("download_refused");
  if (/^\w+\.\w+: Timeout \d+ms exceeded\.?$/.test(first)) return new ToolError("timeout");
  return new ToolError("action_failed");
}

/** Removes the job's browser HOME, its TMPDIR and the record that names it; the record last, so a crash in between still leaves it to name the folder. */
async function removeBrowserFolders(home: string, tmp: string | undefined, record: string): Promise<void> {
  await fs.rm(home, { recursive: true, force: true });
  if (tmp !== undefined) await fs.rm(tmp, { recursive: true, force: true });
  await fs.rm(record, { force: true });
}

export async function launchDriver(cfg: DriverConfig): Promise<PageDriver> {
  // One hash and nothing else: the flag takes a comma-separated list.
  if (cfg.trustedCaSpki !== undefined && !/^[A-Za-z0-9+/]{43}=$/.test(cfg.trustedCaSpki)) throw new ToolError("action_failed");
  const info = await fs.lstat(cfg.jobDir);
  if (!path.isAbsolute(cfg.jobDir) || !info.isDirectory() || info.isSymbolicLink()) throw new ToolError("bad_job_dir");
  // The saved sign-in is read once, here, and refused when it holds anything of another origin (an older or hand-written file could carry a GitHub session); the browser is given
  // the checked object, never the path again. Nothing is started before this passes.
  let scoped: Exclude<NonNullable<NonNullable<Parameters<Browser["newContext"]>[0]>["storageState"]>, string> | undefined;
  if (cfg.storageStatePath !== undefined) {
    const read = readScopedState(cfg.storageStatePath, cfg.base);
    if (!read.ok) throw new ToolError(read.code);
    scoped = read.state as typeof scoped;
  }
  const home = path.join(cfg.jobDir, "home");
  const record = path.join(cfg.jobDir, BROWSER_TMP_RECORD);
  const tmpParent = browserTmpParent([cfg.hostEnv["TMPDIR"], "/tmp"]);
  if (tmpParent === undefined) throw new ToolError("browser_tmp_unavailable");
  // Every check that can refuse comes before any folder is made (D#749, CWE-459): the server tries the launch again on each tool call, so a refusal must leave nothing behind.
  let pw: typeof import("playwright-core");
  try {
    pw = (await loadPlaywright()) as typeof import("playwright-core");
  } catch {
    // fx-swallow-ok: reported as a closed code; the loader's message names paths
    throw new ToolError("playwright_missing");
  }
  // A plain mkdir (not recursive): a path that already exists, a planted link included, is refused rather than reused or removed.
  await fs.mkdir(home, { mode: 0o700 });
  let tmp: string;
  try {
    // A fresh name of our own, mode 0700 (mkdtemp): short enough for Chromium's socket, and no other user can enter it. Its path is recorded in the job directory first thing.
    tmp = await fs.mkdtemp(path.join(tmpParent, BROWSER_TMP_PREFIX));
    await fs.writeFile(record, tmp, { mode: 0o600 });
  } catch {
    // fx-swallow-ok: reported as a closed code; the error names paths
    await removeBrowserFolders(home, undefined, record);
    throw new ToolError("browser_tmp_unavailable");
  }
  const env: Record<string, string> = { HOME: home, TMPDIR: tmp };
  for (const name of ENV_ALLOWLIST) {
    const value = cfg.hostEnv[name];
    if (value !== undefined) env[name] = value;
  }
  let browser: Browser | undefined;
  let proxy: OriginProxy | undefined;
  try {
    // The network layer comes first: the browser's only way out is a local proxy that passes the exact base origin and nothing else, loopback included (the bypass list
    // is overridden, or the browser would reach loopback addresses directly). It holds even for what the page-level hooks below never see, such as the browser's own
    // prefetch and prerender.
    proxy = await startOriginProxy(cfg.base);
    // The Chromium sandbox stays on (never --no-sandbox). SharedWorker requests bypass the route, so they are off. Every host but the base host fails to resolve.
    // WebRTC would let page script send UDP to any host (a TURN or STUN server, the local network, a metadata address) past every layer below, so it gets no
    // non-proxied UDP and the constructors are removed from each page.
    browser = await pw.chromium.launch({ executablePath: cfg.executablePath, headless: true, chromiumSandbox: true, env, args: ["--disable-shared-workers", NO_POPUPS_FLAG, `--proxy-server=http://127.0.0.1:${proxy.port}`, PROXY_BYPASS_FLAG, hostRulesArg(cfg.base), WEBRTC_FLAG, ...(cfg.trustedCaSpki === undefined ? [] : [`--ignore-certificate-errors-spki-list=${cfg.trustedCaSpki}`])], timeout: NAVIGATION_MS });
    const context: BrowserContext = await browser.newContext({
      ...(cfg.viewport === undefined ? {} : { viewport: cfg.viewport }),
      serviceWorkers: "block",
      acceptDownloads: false,
      permissions: [],
      ...(cfg.ignoreHttpsErrors === true ? { ignoreHTTPSErrors: true } : {}),
      ...(scoped === undefined ? {} : { storageState: scoped }),
    });
    context.setDefaultTimeout(ACTION_MS);
    context.setDefaultNavigationTimeout(NAVIGATION_MS);
    let blockedRequests = 0;
    let writesSeen = 0;
    let quietWrites = 0;
    let storageChanges = 0;
    const accepted = new AcceptedWrites();
    let reloadsSeen = 0;
    let tooLarge = 0;
    let unseen = 0;
    let reloadsSinceWrite = 0;
    let lastWriteAt: number | undefined;
    // Bug 178: when each same-origin request still being counted started (an EventSource stream aside), so the server can wait for a quiet moment before it decides which journey a late request belongs to.
    // Bug 179: a fetch that turns out to read a `text/event-stream` response is a stream too: it leaves this map and `inFlight` the moment its headers arrive. Entries older than STARTS_KEEP_MS are dropped (only the last
    // QUIET_MS of them can matter).
    const starts = new Map<unknown, number>();
    const STARTS_KEEP_MS = 5000;
    // The age of the newest counted start, or null when none is kept. A plain loop: spreading every kept start into Math.max could throw on a very large number of requests.
    const newestStartAgo = (): number | null => {
      let newest: number | undefined;
      for (const at of starts.values()) if (newest === undefined || at > newest) newest = at;
      return newest === undefined ? null : Date.now() - newest;
    };
    let socketEvents = 0;
    let socketsOpen = 0;
    // A same-origin socket whose upgrade the host has answered (101), by the browser's own request id; dropped when it closes or its document goes. The page's socket is routed (routeWebSocket), so it stays CONNECTING, and cannot send a
    // frame, until the host answers: a shell that retries a socket on a host that hangs the upgrade (the handshake never completes) must not leave every journey unknown for as long as it hangs. The upgrade GET is outside the write definition.
    const handshaken = new Set<string>();
    // Bug 180: of `socketsOpen`, the workers that are alive (a worker can open channels the driver does not see, so it counts for as long as it lives; a socket counts only if it sends or is open at a journey boundary).
    let workersOpen = 0;
    const inFlight = new Set<unknown>();
    let blockedNavigations = 0;
    const recordBlocked = (pageLoad: boolean): void => {
      blockedRequests += 1;
      if (pageLoad) blockedNavigations += 1;
    };
    const countsAsWrite = (method: string, url: string): boolean => WRITE_METHODS.has(method) && !(cfg.ownApp === true && OWN_APP_NOT_A_SAVE.test(new URL(url).pathname));
    // The page's newest document load, and whether it was refused and its error page is still to come. That page would cancel a load started before it lands, so `go` waits for it first.
    let mainLoad: SeenRequest | undefined;
    let errorPageDue = false;
    await context.addInitScript(NO_WEBRTC_SCRIPT);
    await context.route("**/*", async (route) => {
      const request = route.request();
      if (isAllowedUrl(request.url(), cfg.base)) {
        if (cfg.ownApp === true && WRITE_METHODS.has(request.method()) && QUIET_SAVE.test(new URL(request.url()).pathname)) quietWrites += 1;
        if (countsAsWrite(request.method(), request.url())) {
          writesSeen += 1;
          reloadsSinceWrite = 0;
          lastWriteAt = Date.now();
        }
        return cfg.bypassSecret === undefined ? route.continue() : route.continue({ headers: headersWithBypass(request.headers(), request.url(), cfg.base, cfg.bypassSecret) });
      }
      recordBlocked(request.isNavigationRequest());
      cfg.refusals?.refused(request, "rule", false);
      if (request === mainLoad) errorPageDue = true;
      return route.abort("blockedbyclient");
    });
    context.on("response", (res) => {
      const request = res.request();
      const url = request.url();
      // The sender is the journey the request was made in, however late the answer.
      if (res.status() >= 200 && res.status() < 300 && isAllowedUrl(url, cfg.base) && countsAsWrite(request.method(), url)) accepted.add(acceptedWrite(request.method(), url), cfg.refusals?.senderOf(request));
    });
    // A WebSocket is not a request the route sees. Its address is judged here as the http(s) origin it would be, and nothing else is connected.
    const refusals = cfg.refusals;
    if (refusals !== undefined) {
      // The browser's own account of each request: page script cannot change it, and with a route set there is no HTTP cache to answer from.
      const own = (r: SeenRequest): boolean => isAllowedUrl(r.url(), cfg.base);
      context.on("request", (r) => refusals.sent(r, own(r)));
      context.on("response", (res) => {
        const request = res.request();
        refusals.answered(request, res.status(), own(request));
        if (own(request) && res.status() >= 200 && res.status() < 300 && countsAsWrite(request.method(), request.url())) refusals.wrote(request);
      });
      context.on("requestfailed", (r) => refusals.failed(r));
    }
    // Bug 178: an EventSource stream is held open for good by design and says nothing about a save on its way, so it is not tracked. Every other same-origin request is: a GET can be the first step of a save
    // (fetch a token, then POST), so one still open as a journey ends may be about to write. A long poll made with fetch therefore still makes the journey unknown, which fails closed.
    context.on("request", (r) => {
      if (r.resourceType() !== "eventsource" && isAllowedUrl(r.url(), cfg.base)) {
        inFlight.add(r);
        const now = Date.now();
        starts.set(r, now);
        for (const [req, at] of starts) if (now - at > STARTS_KEEP_MS) starts.delete(req);
      }
    });
    // Bug 179: the app may read its live stream with fetch() and a body reader (to send Last-Event-ID and see heartbeats), which Playwright types as `fetch`, not `eventsource`. Once the response HEADERS of a same-origin
    // GET have arrived and say `text/event-stream`, it is a stream: held open by design, it can no more hide a write than an EventSource can, so it stops counting. Until the headers arrive it counts like any request, and
    // any other long-held response (a JSON long poll) keeps counting for as long as it is open, which fails closed.
    context.on("response", (res) => {
      const req = res.request();
      if (req.method() !== "GET" || !isAllowedUrl(req.url(), cfg.base)) return;
      if (!/^text\/event-stream\s*(;|$)/i.test(res.headers()["content-type"] ?? "")) return;
      inFlight.delete(req);
      starts.delete(req);
    });
    context.on("requestfinished", (r) => void inFlight.delete(r));
    context.on("requestfailed", (r) => void inFlight.delete(r));
    await context.routeWebSocket(/.*/, (socket) => {
      if (isAllowedUrl(socket.url().replace(/^ws/, "http"), cfg.base)) {
        // Frames are forwarded by hand so each one the page sends is seen: a frame may be a save, and the count of writes cannot tell.
        // Bug 180: opening a socket is not an event by itself. A socket that was refused, or that opened, said nothing and closed, cannot have carried a save; only a frame the page sends can (counted below),
        // and one still open is counted in `socketsOpen`, but only once its handshake has been answered (see `handshaken`): until then the page's socket is still CONNECTING and cannot send.
        const server = socket.connectToServer();
        socket.onMessage((m) => {
          socketEvents += 1;
          server.send(m);
        });
        server.onMessage((m) => socket.send(m));
        socket.onClose((code, reason) => {
          void server.close({ code, reason }).catch(() => undefined);
        });
        server.onClose((code, reason) => {
          void socket.close({ code, reason }).catch(() => undefined);
        });
        return;
      }
      recordBlocked(false);
      cfg.refusals?.refused({ method: () => "GET", url: () => socket.url(), isNavigationRequest: () => false }, "rule", false);
      return void socket.close();
    });
    // A worker can open sockets and make requests the driver cannot fully see (a socket opened inside a dedicated worker does not pass routeWebSocket), so while any worker is alive the
    // channels are not fully seen: it counts as an open channel until it closes, and its start is an event. A service worker (blocked, so defensive) is counted the same way.
    const watchWorker = (worker: { on(event: "close", cb: () => void): unknown }): void => {
      socketEvents += 1;
      socketsOpen += 1;
      workersOpen += 1;
      worker.on("close", () => {
        socketsOpen -= 1;
        workersOpen -= 1;
      });
    };
    context.on("serviceworker", watchWorker);
    // One page is driven. It is a `let` because a page that stops answering is closed and a new one takes its place (`replaceIfStuck`).
    let page!: Page;
    let opening = false;
    const crashed = new WeakSet<Page>();
    // Once the browser was said to be gone it stays so: a page that turns up late is not taken back into use.
    let lost = false;
    // Every piece of work belongs to the page it started on. A page closed on purpose, to be replaced, is in `dropped`: what fails on it afterwards says nothing about the
    // browser, and work of an old page writes no shared state.
    const dropped = new WeakSet<Page>();
    const live = (own: Page): boolean => own === page && !dropped.has(own);
    const owned = (own: Page): void => {
      if (!live(own)) throw new ToolError(lost ? "browser_down" : "page_stuck");
    };
    // The browser, context or page is gone: from their own state and events, which a page cannot write. Closing a context closes its pages.
    const gone = (own: Page): boolean => (lost ||= !browser!.isConnected() || (live(own) && (own.isClosed() || crashed.has(own))));
    /** Each page's own DevTools session. */
    const sessions = new WeakMap<Page, CDPSession>();
    // Second layer behind the flag: any other page is closed at once, and every tool acts on this first page only.
    context.on("page", (other) => {
      if (!opening && other !== page) void other.close().catch(() => undefined);
    });
    // Bug 175: while `download_check` waits, the first same-origin file response (an attachment) is recorded from its headers and then failed at once: its body is never asked for.
    // An error status on a same-origin request of the same kinds is remembered too, as the answer when no file comes.
    interface Capture {
      file?: DownloadProof;
      failure?: DownloadProof;
      settle(): void;
    }
    let capture: Capture | undefined;
    const wsUrls = new Map<string, string>();
    let opened = 0;
    // The page takes over only once every hook is on it: a half-made page would run with no redirect check and no console or fault hooks.
    const openPage = async (): Promise<void> => {
      opening = true;
      let made: Page | undefined;
      try {
        made = await context.newPage();
        const next = made;
        next.on("crash", () => void crashed.add(next));
        await cfg.onNewPage?.((opened += 1), next);
        next.on("worker", watchWorker);
        // Bug 180: a request still pending when the page navigates away (a POST followed at once by a reload) is dropped with its document and fires neither `requestfinished` nor `requestfailed`, so it would stay in
        // `inFlight` for good and leave every later journey unknown. Its script is gone with the document, so it can no longer start a save: when a main-frame navigation commits, the requests of the old document
        // are dropped (the navigation's own request is kept). A same-document jump (a fragment) sends no navigation request, so it clears nothing, and a navigation that fails leaves everything as it was.
        let navPending = false;
        const isMainNavigation = (r: { isNavigationRequest(): boolean; frame(): unknown }): boolean => r.isNavigationRequest() && r.frame() === next.mainFrame();
        next.on("request", (r) => {
          if (!isMainNavigation(r)) return;
          navPending = true;
          mainLoad = r;
          errorPageDue = false;
        });
        next.on("requestfailed", (r) => {
          if (isMainNavigation(r)) navPending = false;
        });
        next.on("framenavigated", (frame) => {
          if (frame === next.mainFrame() && next.url().startsWith("chrome-error:")) errorPageDue = false;
          if (frame !== next.mainFrame() || !navPending) return;
          navPending = false;
          cfg.refusals?.newDocument(mainLoad);
          for (const r of [...inFlight] as Array<{ isNavigationRequest(): boolean }>) if (!r.isNavigationRequest()) inFlight.delete(r);
          // The old document's sockets are gone with it, whether or not the browser reports each close.
          handshaken.clear();
          wsUrls.clear();
        });
        // The browser follows a redirect without asking the route again, and the host rules cannot tell two ports of one host apart. So every response is paused at the
        // response stage, before any body is read, and a redirect is judged from its status and Location header alone: one to another origin fails the request, and the
        // browser never makes it. No body passes through this process.
        const cdp = await context.newCDPSession(next);
        sessions.set(next, cdp);
        cdp.on("Inspector.targetCrashed", () => void crashed.add(next));
        await cdp.send("Inspector.enable");
        // Item 427: that storage changed, from the browser itself, which a page cannot forge away. The events carry keys and values: neither is looked at.
        const storageChanged = (): void => void (storageChanges += 1);
        cdp.on("DOMStorage.domStorageItemAdded", storageChanged);
        cdp.on("DOMStorage.domStorageItemUpdated", storageChanged);
        cdp.on("DOMStorage.domStorageItemRemoved", storageChanged);
        cdp.on("DOMStorage.domStorageItemsCleared", storageChanged);
        await cdp.send("DOMStorage.enable");
        cdp.on("Network.webSocketCreated", (e) => void wsUrls.set(e.requestId, e.url));
        cdp.on("Network.webSocketHandshakeResponseReceived", (e) => {
          const url = wsUrls.get(e.requestId);
          if (e.response.status === 101 && url !== undefined && isAllowedUrl(url.replace(/^ws/, "http"), cfg.base)) handshaken.add(e.requestId);
        });
        cdp.on("Network.webSocketClosed", (e) => {
          wsUrls.delete(e.requestId);
          handshaken.delete(e.requestId);
        });
        await cdp.send("Network.enable");
        const pausedRequest = (e: { resourceType: string; request: { url: string; method: string } }): SeenRequest => ({ method: () => e.request.method, url: () => e.request.url, isNavigationRequest: () => e.resourceType === "Document" });
        cdp.on("Fetch.requestPaused", (e) => {
          const status = e.responseStatusCode ?? 0;
          if (capture !== undefined && ["Document", "XHR", "Fetch", "Other"].includes(e.resourceType) && isAllowedUrl(e.request.url, cfg.base) && status >= 200 && !(status >= 300 && status < 400)) {
            const headers = e.responseHeaders ?? [];
            if (capture.file === undefined && isDownloadResponse(headers)) {
              capture.file = proofFromHeaders(status, headers, cfg.cleanFilename);
              capture.settle();
              cfg.refusals?.dropping(e.request.url);
              cdp.send("Fetch.failRequest", { requestId: e.requestId, errorReason: "Aborted" }).catch(() => undefined);
              // This response is dropped here, so the browser's events never show its status.
              if (status === 401 || status === 403) cfg.refusals?.refused(pausedRequest(e), status === 401 ? "401" : "403", true);
              return;
            }
            if (status >= 400 && capture.failure === undefined) {
              capture.failure = proofFromHeaders(status, headers, cfg.cleanFilename);
              setTimeout(capture.settle, 1500).unref();
            }
          }
          const location = e.responseHeaders?.find((h) => h.name.toLowerCase() === "location")?.value;
          const redirect = (e.responseStatusCode ?? 0) >= 300 && (e.responseStatusCode ?? 0) < 400 && location !== undefined;
          let allowed = true;
          if (redirect) {
            try {
              allowed = isAllowedUrl(new URL(location, e.request.url).href, cfg.base);
            } catch {
              // fx-swallow-ok: a Location that does not parse leads nowhere allowed
              allowed = false;
            }
          }
          if (!allowed) {
            recordBlocked(e.resourceType === "Document");
            cfg.refusals?.refused(pausedRequest(e), "rule", false);
          }
          if (!allowed && e.resourceType === "Document" && e.request.url === mainLoad?.url()) errorPageDue = true;
          const answer = allowed ? cdp.send("Fetch.continueResponse", { requestId: e.requestId }) : cdp.send("Fetch.failRequest", { requestId: e.requestId, errorReason: "BlockedByClient" });
          answer.catch(() => undefined);
        });
        await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Response" }] });
        // The browser's own message about a load has no arguments; whatever a page logs itself has some, so a page's own error is never taken for a refusal.
        next.on("console", (m) => cfg.onConsole(m.type(), m.text(), m.args().length === 0 && REFUSED_LOAD.test(m.text())));
        next.on("pageerror", (e) => {
          cfg.onConsole("error", e.message);
          cfg.onFault?.(pageErrorKind(e.name));
        });
        page = next;
        made = undefined;
      } finally {
        opening = false;
        if (made !== undefined && made !== page) await made.close().catch(() => undefined);
      }
    };
    await openPage();
    context.on("response", (res) => {
      const request = res.request();
      const status = res.status();
      if (status >= 400 && status !== 401 && status !== 403 && isAllowedUrl(request.url(), cfg.base)) cfg.onFault?.(failedLoadKind(request.method(), request.url(), status));
    });
    // A load given up by the page itself (a reload, a closed view) is no failure.
    context.on("requestfailed", (r) => {
      if (isAllowedUrl(r.url(), cfg.base) && !/ERR_(?:ABORTED|BLOCKED_BY_CLIENT)/.test(r.failure()?.errorText ?? "")) cfg.onFault?.(failedLoadKind(r.method(), r.url(), 0));
    });
    // Refs are numbered across snapshots, so one from an older snapshot never names another element.
    let refs = 0;
    // The ref comes from the model, so it is checked against a fixed shape before it is used; it is never a selector of the model's making.
    const target = async (own: Page, ref: string) => {
      if (!REF.test(ref)) throw new ToolError("stale_ref");
      const loc = own.locator(`[data-fx-ref="${ref}"]`);
      if ((await loc.count()) !== 1) throw new ToolError("stale_ref");
      return loc;
    };
    const pageMs = cfg.pageMs ?? PAGE_MS;
    const probeMs = cfg.probeMs ?? PROBE_MS;
    const LATE = Symbol("late");
    const within = async <T>(run: Promise<T>, ms: number): Promise<T | typeof LATE> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([run, new Promise<typeof LATE>((resolve) => (timer = setTimeout(resolve, ms, LATE)))]);
      } finally {
        clearTimeout(timer);
      }
    };
    // A page whose script never gives the thread back answers nothing, not even a reload. It is closed and a new one opened.
    let stuck = 0;
    let replacing: Promise<boolean> | undefined;
    const replaceIfStuck = (): Promise<boolean> => (replacing ??= replace().finally(() => (replacing = undefined)));
    const replace = async (): Promise<boolean> => {
      // A page that fails the question at once (mid-navigation) is not stuck; only one that does not answer in time is.
      // Asked over the DevTools session and not in the page's world, so nothing the page does shapes the answer; an error is not read, only whether an answer came.
      const asked = sessions.get(page)!.send("Runtime.evaluate", { expression: "1", returnByValue: true }).then(() => undefined, () => undefined);
      if ((await within(asked, probeMs)) !== LATE) return false;
      const old = page;
      dropped.add(old);
      await within(old.close().catch(() => undefined), CLOSE_MS);
      // Cleared after the close, so nothing the old page still reported stays.
      inFlight.clear();
      handshaken.clear();
      wsUrls.clear();
      capture = undefined;
      errorPageDue = false;
      cfg.refusals?.opening(false);
      // fx-swallow-ok: the old page is closed and no new one could be made in time: the browser is of no more use, which is what is said
      if ((await within(openPage().then(() => true, () => false), cfg.openMs ?? OPEN_MS)) !== true) {
        lost = true;
        throw new ToolError("browser_down");
      }
      stuck += 1;
      return true;
    };
    // After an action that failed: a browser that is gone, or a page that had to be replaced, is what is said, whatever the error was. Asked again after the probe, whose
    // round trip brings in any close or crash not yet told.
    const goneOrStuck = async (own: Page): Promise<void> => {
      if (gone(own)) throw new ToolError("browser_down");
      owned(own);
      const replaced = await replaceIfStuck();
      if (replaced) throw new ToolError("page_stuck");
      if (gone(own)) throw new ToolError("browser_down");
      owned(own);
    };
    const guard = async <T>(run: (own: Page) => Promise<T>): Promise<T> => {
      const own = page;
      try {
        const done = await within(run(own), pageMs);
        if (done !== LATE) return done;
      } catch (error) {
        // A refusal of our own came from a page that answered: nothing to ask it.
        if (error instanceof ToolError) throw error;
        await goneOrStuck(own);
        throw classify(error);
      }
      await goneOrStuck(own);
      throw new ToolError("action_failed");
    };
    return {
      go: (url) =>
        guard(async (own) => {
          // A load the page itself started (a click, a key, a timer) was refused a moment ago: let its error page land first. Not `waitForURL`: that gives
          // up when the refused load reports its failure, which comes before the page. Once per refusal, so an error page that never lands costs a single wait.
          for (const end = Date.now() + ACTION_MS; errorPageDue && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 10));
          if (live(own)) errorPageDue = false;
          try {
            // Bug 177: opening the address the page is already on is a reload as far as "did it persist" goes.
            const sameUrl = sameAddress(url, own.url());
            cfg.refusals?.opening(true);
            const response = await own.goto(url, { waitUntil: "domcontentloaded" }).finally(() => {
              if (live(own)) cfg.refusals?.opening(false);
            });
            owned(own);
            // A fragment jump on the page already open is a same-document navigation: no request, no new document, and goto answers null. Only a real document load of the same address is a reload.
            if (sameUrl && response !== null) {
              reloadsSeen += 1;
              reloadsSinceWrite += 1;
            }
          } catch (error) {
            // Parking on about:blank after a refused navigation: Chromium commits its error page for the refused load first, which interrupts this load and makes goto throw, but the load
            // is still queued and lands afterwards, where it would cancel whatever page the next call opens. Wait for it to land, so no navigation of ours is pending when the call ends.
            if (url !== "about:blank") {
              // A load that failed in the network layer (the pin refuses with ERR_BLOCKED_BY_CLIENT) fails before Chromium has committed its error page. If the call returned now, the page could still read as the old address (about:blank, allowed),
              // and the error page would land during the caller's next navigation and cancel it. Wait for the error page to commit, so the page is never left mid-navigation.
              if (NET_LOAD_FAILED.test(error instanceof Error ? error.message : "") && !own.url().startsWith("chrome-error:")) {
                await own.waitForURL(/^chrome-error:/, { timeout: ACTION_MS }).catch(() => undefined);
                if (live(own)) errorPageDue = false;
              }
              throw error;
            }
            await own.waitForURL("about:blank", { timeout: ACTION_MS });
          }
        }),
      url: () => page.url(),
      quietWrites: () => quietWrites,
      stored: () => storageChanges,
      accepted: () => accepted.all(),
      lostWrites: () => accepted.lost(),
      look: async (ref) => {
        const own = page;
        try {
          return ref === undefined ? await own.evaluate(`${SIGHT_SCRIPT}()`) : await onElement(own, await target(own, ref), SIGHT_SCRIPT);
        } catch (error) {
          // A look still waiting when its page was replaced fails here: it says nothing about the browser.
          if (gone(own)) throw new ToolError("browser_down");
          throw classify(error);
        }
      },
      scan: (find, keep) =>
        guard(async (own) => {
          const found = (await own.evaluate(`${SNAPSHOT_SCRIPT}(${refs}, ${JSON.stringify(find)}, ${JSON.stringify(keep)})`)) as { elements: RawElement[]; text: string; omitted: number; glued: number[][][]; unshown: boolean; found?: number; matched?: string[][] };
          owned(own);
          refs += found.elements.length;
          if (found.text.includes(UNCHECKED_MARK) || found.elements.some((e) => e.unchecked === true)) tooLarge += 1;
          return found;
        }),
      click: (ref, count, button) =>
        guard(async (own) => {
          const loc = await target(own, ref);
          const kind = await loc.evaluate((el) => ({ type: el.getAttribute("type") ?? "", download: el.hasAttribute("download"), role: el.getAttribute("role") ?? "" }));
          if (kind.download || kind.type.toLowerCase() === "file") throw new ToolError("refused_element");
          // A desktop-style icon opens on a double-click; a plain click only selects it.
          // A right-click opens the element's own menu, once; it passes the same checks as a left click.
          const how = { button: button ?? "left", clickCount: button === undefined && count === 2 ? 2 : 1 } as const;
          const menu = button === "right" ? await watchForMenu(own) : undefined;
          if (kind.role === "region") {
            const problem = await clickBareRegion(own, loc, how);
            if (problem !== null) throw new ToolError(problem);
          } else await loc.click(how);
          if (menu !== undefined) return { menu: await menu() };
        }),
      fill: (ref, text) =>
        guard(async (own) => {
          const loc = await target(own, ref);
          const kind = await loc.evaluate((el) => ({ tag: el.tagName.toLowerCase(), type: (el.getAttribute("type") ?? "text").toLowerCase() }));
          const ok = kind.tag === "textarea" || (kind.tag === "input" && !["password", "file", "hidden"].includes(kind.type));
          if (!ok) throw new ToolError("refused_element");
          await loc.fill(text);
        }),
      choose: (ref, option) =>
        guard(async (own) => {
          await (await target(own, ref)).selectOption({ label: option });
        }),
      press: (key) =>
        guard(async (own) => {
          if (!KEYS.has(key)) throw new ToolError("refused_key");
          const problem = await keyProblem(own, key);
          if (problem !== null) throw new ToolError(problem);
          owned(own);
          await own.keyboard.press(key);
        }),
      downloadCheck: (ref) =>
        guard(async (own) => {
          const loc = await target(own, ref);
          // The one control kind refused here is a file picker; a `download` link is the point of this tool (it is never saved: see `capture`).
          if (((await loc.getAttribute("type")) ?? "").toLowerCase() === "file") throw new ToolError("refused_element");
          if (capture !== undefined) throw new ToolError("action_failed");
          let settle!: () => void;
          const settled = new Promise<void>((resolve) => (settle = resolve));
          const mine: Capture = { settle };
          owned(own);
          capture = mine;
          try {
            const clicked = loc.click({ noWaitAfter: true }).catch((error: unknown) => {
              // A click that failed after the file response was seen is the abort showing; before it, the click failed.
              if (mine.file === undefined && mine.failure === undefined) throw error;
            });
            await Promise.race([settled, new Promise<void>((resolve) => setTimeout(resolve, ACTION_MS).unref())]);
            await Promise.race([clicked, new Promise<void>((resolve) => setTimeout(resolve, 1000).unref())]);
          } finally {
            if (capture === mine) capture = undefined;
          }
          const proof = mine.file ?? mine.failure;
          if (proof === undefined) throw new ToolError("no_download_seen");
          return proof;
        }),
      reload: () =>
        guard(async (own) => {
          cfg.refusals?.opening(true);
          await own.reload({ waitUntil: "domcontentloaded" }).finally(() => {
            if (live(own)) cfg.refusals?.opening(false);
          });
          owned(own);
          reloadsSeen += 1;
          reloadsSinceWrite += 1;
        }),
      waitText: (text, ms) =>
        guard(async (own) => {
        try {
          const found = own.getByText(text);
          let unlooked = false;
          // A match is on the page and kept from the eye.
          let veiled = false;
          const until = Date.now() + Math.min(ms, ACTION_MS);
          await found.first().waitFor({ state: "visible", timeout: Math.min(ms, ACTION_MS) });
          // Playwright calls a covered match visible. The first of the matches that a person can see counts, and until the time is up one may still come into view.
          for (;;) {
            const count = Math.min(await found.count(), 100);
            for (let i = 0; i < count; i += 1) {
              const hit = found.nth(i);
              if (!(await hit.isVisible())) continue;
              // The text of the row the match sits in, so a fact such as `Runs in Local-only` can be read and quoted.
              const row = (await onElement(own, hit, SHOWN_ROW)) as string | false | null;
              if (row === false) unlooked = true;
              else if (row !== null) return row === "" ? true : row;
              else veiled = true;
              if (Date.now() >= until) break;
            }
            if (Date.now() >= until) {
              owned(own);
              if (unlooked) tooLarge += 1;
              else if (veiled) unseen += 1;
              return false;
            }
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
        } catch {
          // fx-swallow-ok: text that did not appear in time is the answer false, not a failure; a page that no longer answers is not that
          await goneOrStuck(own);
          return false;
        }
        }),
      textOf: (ref) =>
        guard(async (own) => {
          const loc = await target(own, ref);
          const seen = (await onElement(own, loc, SEEN_TEXT)) as { text: string } | false | null;
          owned(own);
          if (seen === false) {
            tooLarge += 1;
            throw new ToolError("page_too_large");
          }
          if (seen === null) {
            unseen += 1;
            throw new ToolError("refused_element");
          }
          return seen.text;
        }),
      tooLarge: () => tooLarge,
      stuck: () => stuck,
      unseen: () => unseen,
      writes: () => writesSeen,
      reloads: () => reloadsSeen,
      reloadsSinceWrite: () => reloadsSinceWrite,
      activity: () => ({ socketEvents, socketsOpen: socketsOpen + handshaken.size, workersOpen, inFlight: inFlight.size, lastWriteAgoMs: lastWriteAt === undefined ? null : Date.now() - lastWriteAt, lastStartAgoMs: newestStartAgo() }),
      blocked: () => ({ requests: blockedRequests + (proxy?.refused() ?? 0), navigations: blockedNavigations }),
      // One GET with no redirect followed and a short time limit; the context's request API carries the saved session's cookies.
      identity: () => signedInAs(identityGetter((url, options) => context.request.get(url, options), cfg.base, cfg.bypassSecret, ACTION_MS), cfg.base),
      close: async () => {
        await browser?.close().catch(() => undefined);
        // The folders are removed either way: the browser is closed and the proxy holds nothing in them.
        // To `log`, not `onConsole`: that is the page's console, which the model reads.
        if (await proxy?.close()) cfg.log?.("fx-runner: the origin proxy cut connections still open at close");
        await removeBrowserFolders(home, tmp, record);
      },
    };
  } catch (error) {
    await browser?.close().catch(() => undefined);
    await proxy?.close();
    await removeBrowserFolders(home, tmp, record);
    // D#749: a browser that never came up is named as such (not the generic `action_failed` of a page action), so the model and the log can tell it apart.
    const closed = classify(error);
    throw closed.code === "action_failed" ? new ToolError("browser_start_failed") : closed;
  }
}

/**
 * The headed browser of `fx-runner verify-login`. A fresh Chromium with a window and no saved state (Playwright keeps its profile in a temporary folder it removes on close), opened on the
 * app's sign-in address only. There is no origin pin here on purpose: the sign-in goes through the identity provider. The caller reads the state out of the context once, saves it at mode 0600
 * and never shows it.
 */
export async function openHeadedBrowser(executable: string, url: string): Promise<LoginSession> {
  let pw: typeof import("playwright-core");
  try {
    pw = (await loadPlaywright()) as typeof import("playwright-core");
  } catch {
    // fx-swallow-ok: reported as a closed code; the loader's message names paths
    throw new ToolError("playwright_missing");
  }
  const browser = await pw.chromium.launch({ executablePath: executable, headless: false, chromiumSandbox: true });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(url);
    return { storageState: () => context.storageState(), currentUrl: () => page.url(), close: () => browser.close() };
  } catch (error) {
    await browser.close().catch(() => undefined);
    throw error;
  }
}
