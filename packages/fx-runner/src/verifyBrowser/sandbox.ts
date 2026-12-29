import { stripControlTokens } from "../assistant/fence.js";
import { launchDriver, REF, type DriverConfig, type PageDriver } from "./driver.js";
import { firewallCaSpki, SANDBOX_FIREWALL_CA_FILE } from "./firewallCa.js";
import { setPlaywrightLoader, type PlaywrightLoader } from "./loadPlaywright.js";
import { readSight } from "./acts.js";
import { RefusalLog } from "./refusals.js";
import { startVerifyBrowserServer, type ServerOptions } from "./server.js";
import { cleanPageText, MAX_ELEMENTS, type RawElement, maskSplit, maskSqueezed, PASSED_OVER_ON_A_PAGE } from "./snapshot.js";

/**
 * The verify browser server as a cloud sandbox runs it: the same server, tools, origin pin and answer check as on a runner, with one addition. Everything the page
 * gave is cleared of credential-shaped values and email addresses before the server sees it, so none reaches the model, the grounding log or the answer file.
 * `bin/verify-sandbox.mjs` is the entry; scripts/build-sandbox-verify.mjs bundles it into the one script the sandbox port writes.
 */
export type Redact = (text: string) => string;

const REDACTED = "[redacted]";
/** Bounded repetitions throughout, so a long run of letters cannot make the match slow. */
const EMAIL = /[\p{L}\p{N}._%+'-]{1,64}@(?:[\p{L}\p{N}-]{1,63}\.){1,8}\p{L}[\p{L}\p{N}-]{1,62}/gu;
/** An npm access token: the runner protocol has no shape for it. */
const NPM_TOKEN = /npm_[A-Za-z0-9]{36,}/g;
/** The token lists of the runner protocol, handed in by the caller like its redaction: the prefixes, and the shapes known by their own form. */
export interface SplitShapes {
  tokenSources: readonly string[];
  shapes: ReadonlyArray<{ source: string; flags: string }>;
}
/** What is looked for across parts of the page: addresses and tokens known by their own form, never the "name: value" guesses. A list that is missing or empty, or a shape without the `g` flag (matching every place needs it), stops the server. */
function compileSplit(lists: SplitShapes): readonly RegExp[] {
  if (!lists?.tokenSources?.length || !lists.shapes?.length || !lists.shapes.every((shape) => shape.flags.includes("g"))) {
    throw new Error("verify-sandbox needs the token shapes it looks for across parts of the page, each with the g flag");
  }
  return [EMAIL, NPM_TOKEN, ...lists.tokenSources.map((source) => new RegExp(source, "g")), ...lists.shapes.map((shape) => new RegExp(shape.source, shape.flags))];
}
/** The lengths SNAPSHOT_SCRIPT cuts at inside the page (snapshot.ts); a test holds them together. */
export const PAGE_CUT_NAME = 200;
export const PAGE_CUT_TEXT = 4000;
/** A whole snapshot's page text: the shown, the covered and the unchecked, up to `PAGE_CUT_TEXT` each, with their marks. */
const PAGE_CUT_SNAPSHOT = PAGE_CUT_TEXT * 3 + 200;

/**
 * `shapes` is the runner protocol's credential redaction. The text is first brought to the form the model would be shown (cleaned, links removed, to a fixed point),
 * so a value split by invisible characters or written in look-alike forms cannot reassemble after it was checked.
 */
export function pageRedactor(shapes: Redact): Redact {
  return (raw) => {
    const kept = asShown(raw).replace(FORM_MESSAGE, `$1${HELD_COLON}`);
    return shapes(kept).replace(NPM_TOKEN, REDACTED).replace(EMAIL, REDACTED).replaceAll(HELD_COLON, ":");
  };
}

/** The text in the form the model would be shown. */
function asShown(raw: string): string {
  let text = raw.replaceAll(HELD_COLON, " ");
  for (let pass = 0; pass < 4; pass += 1) {
    const next = cleanPageText(stripControlTokens(text), Number.MAX_SAFE_INTEGER);
    if (next === text) break;
    text = next;
  }
  return text;
}

/**
 * A form's own message about a field, "Password: must be at least 8 characters", which the "name: value" rule would take for a value. Kept only when the whole rest of
 * the line is ordinary words of up to 15 letters and numbers of up to 3 figures after one of these openings, so nothing that could be a key fits.
 */
const FORM_MESSAGE = /((?:password|passcode|passphrase|token|secret|key)s?[ \t]*):(?=[ \t]*(?:must|should|cannot|can not|may not|needs?|has to|is required|is too|is not|required)(?:[ \t]+(?:[A-Za-z'’]{1,15}|[0-9]{1,3})[,;]?)*[.!]?[ \t]*(?:$|\n))/gi;
const HELD_COLON = "\uE002";

/**
 * A string from the page, held to the length the page script cuts at (the page can get round the script's own cut, so the length is not trusted). A cut string may end
 * in half a value that no pattern would recognise, so its last unbroken run is dropped. One pass: a pattern over the page's own length could take quadratic time.
 */
function cut(value: unknown, limit: number): string {
  if (typeof value !== "string") return "";
  if (value.length < limit) return value;
  let end = limit;
  while (end > 0 && !" \t\n\r".includes(value[end - 1]!)) end -= 1;
  return value.slice(0, end);
}

/** Percent escapes read as far as they can be: a stray `%` or a broken run elsewhere must not leave an escaped `@` unread. */
const decodeEscapes = (text: string): string =>
  text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      // fx-swallow-ok: a run that is not UTF-8 still has its ASCII escapes read
      return run.replace(/%([0-7][0-9a-f])/gi, (_escape, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    }
  });

/** A refused request's path as the record keeps it: unchanged unless it holds something to remove. */
export const cleanRefusedPath = (redact: Redact) => (path: string): string => {
  const plain = decodeEscapes(path);
  return redact(plain) === plain ? path : "/redacted-address";
};

/** An address the page is on, unchanged unless its path or query holds something to remove (or is too long to check); the origin is kept so the pin still judges it. */
function cleanAddress(address: string, redact: Redact): string {
  try {
    const u = new URL(address);
    if (u.protocol === "about:") return address;
    const rest = `${u.pathname}${u.search}${u.hash}`;
    const plain = rest.length > PAGE_CUT_TEXT ? "" : decodeEscapes(rest);
    return plain !== "" && redact(plain) === plain ? address : `${u.origin}/redacted-address`;
  } catch {
    // fx-swallow-ok: an address that does not parse is passed on; the origin check refuses it
    return address;
  }
}

/*
 * Two ways a value may come apart, and they are told apart on purpose. DO NOT make them one.
 * - One string from the page (a name, a value, an element's text, a row, a console line, a file name, the answer): ALL white space is read past, line breaks too.
 * - The text of a whole page: spaces are read past, line breaks are not. Its lines are boxes on a screen (`Owner`, `@jane`, `Repo`, `site.dev` in four cells are not
 *   an address), so what belongs together across lines is what the layout says belongs together (`maskSplit`, from the page script).
 * Masking too much of one element's text is accepted; it is never a fault of the app (`textHidden`, see the server).
 */
/**
 * The one way a single string from the page leaves: first the token shapes over the text with its white space taken out, BEFORE any pattern has replaced a part of
 * it (a token broken over a line would keep its head or its tail readable), then `redact` over the text as it reads, then all shapes, addresses too, with white
 * space taken out. A token known by its own opening is also tried inside a word, so a label run together with it does not hide it.
 * Every string the sandbox's browser hands on goes through what this returns, so a new way out has to call it (`exits.test.ts` holds the driver to that).
 */
export function pageGate(redact: Redact, lists: SplitShapes): Redact {
  const shapes = compileSplit(lists);
  const tokens = tokensFirst(shapes);
  return (text) => maskSqueezed(redact(tokens(text)), shapes);
}

/**
 * The token shapes over the text as the model would read it, with `passedOver` read past: the first thing done to a string or a page's text, before any pattern has
 * replaced a part of it.
 */
function tokensFirst(shapes: readonly RegExp[], passedOver?: RegExp): (text: string) => string {
  // Addresses are left to the last look: read past spaces from the start of a word, one would take the words before it along.
  const tokens = shapes.filter((shape) => shape !== EMAIL);
  // Not the ones that have to look behind them: inside a word they match ordinary words ("risk-free..." reads as a key). A JWT's opening is its own.
  const inWords = tokens.filter((shape) => !shape.source.startsWith("(?<") || shape.source.includes("eyJ"));
  return (text) => maskSqueezed(asShown(text), tokens, passedOver, inWords);
}

/**
 * The driver with everything that carries page content filtered. Each method is named, so a new one fails the type check until it is judged here. Console
 * messages arrive through the config, so they are filtered where the driver is opened.
 */
export function redactingDriver(driver: PageDriver, redact: Redact, lists: SplitShapes): PageDriver {
  const split = compileSplit(lists);
  const gate = pageGate(redact, lists);
  const field = (value: unknown, limit = PAGE_CUT_NAME): string => gate(cut(value, limit));
  let textHidden = 0;
  const pageTokens = tokensFirst(split, PASSED_OVER_ON_A_PAGE);
  // Cut at the marks before anything is masked: a match reaching over one would take it out, and covered words would count as shown. The last look is over the whole.
  const pageText = (text: string, glued: unknown): string =>
    maskSqueezed(maskSplit(cut(text, PAGE_CUT_SNAPSHOT), glued, split).split(/([\uE000\uE001])/).map((part, i) => (i % 2 === 1 ? part : redact(pageTokens(cut(part, PAGE_CUT_TEXT))))).join(""), split, PASSED_OVER_ON_A_PAGE);
  // Every field is the page's to set, `ref` included, so each is rebuilt: an element whose ref is not the driver's own shape is dropped.
  const element = (e: RawElement): RawElement[] =>
    typeof e?.ref === "string" && REF.test(e.ref)
      ? [{ ref: e.ref, tag: field(e.tag), role: field(e.role), type: field(e.type), name: field(e.name), value: field(e.value), ...(typeof e.said === "string" ? { said: field(e.said) } : {}), disabled: e.disabled === true, download: e.download === true, ...(e.covered === true ? { covered: true } : {}), ...(e.unchecked === true ? { unchecked: true } : {}) }]
      : [];
  return {
    url: () => cleanAddress(driver.url(), gate),
    scan: async (find) => {
      let page = await driver.scan(find);
      // A place counts only if it still holds the text once masked: otherwise the count would answer what a masked value contains.
      if (find !== undefined && page.matched !== undefined) {
        const flat = (words: string): string => words.toLowerCase().replace(/\s+/g, " ").trim();
        const holds = (m: unknown): boolean => Array.isArray(m) && m.some((words) => flat(gate(String(words))).includes(flat(find)));
        const keep = page.matched.flatMap((m, i) => (holds(m) ? [i] : []));
        if (keep.length !== page.matched.length) {
          page = await driver.scan(find, keep);
          // The page may have changed in between: then nothing of it is listed.
          if (!keep.every((i) => holds(page.matched?.[i]))) return { elements: [], text: "", found: 0 };
        }
      }
      return { elements: page.elements.slice(0, MAX_ELEMENTS).flatMap(element), text: pageText(page.text, page.glued), ...(page.omitted === undefined ? {} : { omitted: page.omitted }), ...(page.unshown === true ? { unshown: true } : {}), ...(Number.isSafeInteger(page.found) ? { found: page.found } : {}) };
    },
    tooLarge: () => driver.tooLarge?.() ?? 0,
    stuck: () => driver.stuck(),
    waitText: async (text, ms) => {
      const found = await driver.waitText(text, ms);
      return typeof found === "string" ? field(found, PAGE_CUT_TEXT) : found === true;
    },
    textOf: async (ref) => {
      const text = field(await driver.textOf(ref), PAGE_CUT_TEXT);
      if (text.includes(REDACTED)) textHidden += 1;
      return text;
    },
    textHidden: () => textHidden,
    unseen: () => driver.unseen?.() ?? 0,
    downloadCheck: async (ref) => {
      const proof = await driver.downloadCheck(ref);
      return { ...proof, contentType: gate(proof.contentType), filename: gate(proof.filename) };
    },
    go: (url) => driver.go(url),
    click: (ref, count, button) => driver.click(ref, count, button),
    fill: (ref, text) => driver.fill(ref, text),
    choose: (ref, option) => driver.choose(ref, option),
    press: (key) => driver.press(key),
    reload: () => driver.reload(),
    blocked: () => driver.blocked(),
    writes: () => driver.writes(),
    quietWrites: () => driver.quietWrites?.() ?? 0,
    // Route words of ours and ids by their shape (acts.ts `acceptedWrite`).
    accepted: () => driver.accepted?.() ?? [],
    lostWrites: () => driver.lostWrites?.(),
    // Only our own words and counts pass (acts.ts `readSight`), so there is nothing of the page's to mask.
    look: async (ref) => readSight(await driver.look?.(ref)),
    reloads: () => driver.reloads(),
    reloadsSinceWrite: () => driver.reloadsSinceWrite(),
    activity: () => driver.activity(),
    identity: () => driver.identity(),
    close: () => driver.close(),
  };
}

/**
 * What makes a verify browser server mask what the page gave, in a sandbox and on a person's own runner alike: the driver it opens (with the console and file names
 * that reach it past the driver) and the answer file. `trustedCaSpki`-like settings stay with `open`.
 */
export function maskedServer(redactShapes: Redact, lists: SplitShapes, open: (cfg: DriverConfig) => Promise<PageDriver> = launchDriver): Required<Pick<ServerOptions, "openDriver" | "answerFilter">> & { gate: Redact } {
  const redact = pageRedactor(redactShapes);
  const gate = pageGate(redact, lists); // a list that is wrong is refused here, at start
  return {
    gate,
    openDriver: async (cfg) =>
      redactingDriver(
        await open({
          ...cfg,
          onConsole: (type, text, refusedLoad) => cfg.onConsole(type, gate(cut(text, PAGE_CUT_TEXT)), refusedLoad),
          // Before the name is cut to its safe letters: that drops the `@` an email address is known by.
          cleanFilename: (name) => gate(cut(name, PAGE_CUT_NAME)),
        }),
        redact,
        lists,
      ),
    answerFilter: (json) => redactAnswer(json, gate),
  };
}

/** The answer file's text with every string value filtered; the shape and the numbers are untouched. */
export function redactAnswer(json: string, redact: Redact): string {
  return JSON.stringify(JSON.parse(json, (_key, value: unknown) => (typeof value === "string" ? redact(value) : value)));
}

export interface SandboxServerHost {
  argv: readonly string[];
  input: ServerOptions["input"];
  output: ServerOptions["output"];
  redactShapes: Redact;
  splitShapes: SplitShapes;
  playwright: PlaywrightLoader;
  /** Writes one line to the script's stderr (bin/verify-sandbox.mjs). */
  log?: ServerOptions["log"];
  /** Replaced in tests; the default starts Chromium. */
  openDriver?: (cfg: DriverConfig) => Promise<PageDriver>;
  /** Tests only: where to look for a browser. */
  executablePath?: string;
  /** Tests only: a sandbox always reads `SANDBOX_FIREWALL_CA_FILE`. */
  firewallCaFile?: string;
}

/** Fixed, not read from the process: the browser is the image's, and nothing else of the sandbox's environment is handed to it. */
export const SANDBOX_BROWSER_ENV = Object.freeze({ PATH: "/usr/local/bin:/usr/bin:/bin", PLAYWRIGHT_BROWSERS_PATH: "/opt/ms-playwright" });

/** The cloud's comma-separated ids of the journeys that need a reload. Anything else gives none: no answer is handed back then, and the cloud judges as ever. */
function readNeedsReload(value: string | undefined): ReadonlySet<string> | undefined {
  if (value === undefined) return undefined;
  const ids = value === "" ? [] : value.split(",");
  return ids.every((id) => /^[a-z][a-z0-9_]{0,39}$/.test(id)) ? new Set(ids) : undefined;
}

export function startSandboxVerifyServer(host: SandboxServerHost): { done: Promise<void>; stop: () => Promise<void> } {
  const flag = (name: string): string => {
    const value = host.argv[host.argv.indexOf(`--${name}`) + 1];
    if (!host.argv.includes(`--${name}`) || value === undefined) throw new Error(`verify-sandbox needs --${name}`);
    return value;
  };
  setPlaywrightLoader(host.playwright);
  const open = host.openDriver ?? launchDriver;
  // The lists are checked first. `trustedCaSpki` is read just below, before any browser is opened.
  const { gate, openDriver, answerFilter } = maskedServer(host.redactShapes, host.splitShapes, (cfg) => open({ ...cfg, trustedCaSpki, ownApp: true }));
  // Read once, at start: a file that is missing, or is not one authority's certificate, stops the server. Without that authority the browser
  // could reach nothing.
  const trustedCaSpki = firewallCaSpki(host.firewallCaFile ?? SANDBOX_FIREWALL_CA_FILE);
  const needsReload = readNeedsReload(host.argv.includes("--reload") ? host.argv[host.argv.indexOf("--reload") + 1] : undefined);
  const journeyIds = readNeedsReload(host.argv.includes("--journeys") ? host.argv[host.argv.indexOf("--journeys") + 1] : undefined);
  return startVerifyBrowserServer({
    ...(needsReload === undefined ? {} : { needsReload }),
    ...(journeyIds === undefined || journeyIds.size === 0 ? {} : { journeyIds }),
    baseUrl: flag("base-url"),
    jobDir: flag("job-dir"),
    storageStatePath: flag("storage-state"),
    input: host.input,
    output: host.output,
    hostEnv: SANDBOX_BROWSER_ENV,
    ...(host.log === undefined ? {} : { log: host.log }),
    ...(host.executablePath === undefined ? {} : { executablePath: host.executablePath }),
    openDriver,
    answerFilter,
    refusals: new RefusalLog(cleanRefusedPath(gate)),
    savesPoints: true,
  });
}
