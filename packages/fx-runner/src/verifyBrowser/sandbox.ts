import { stripControlTokens } from "../assistant/fence.js";
import { launchDriver, REF, type DriverConfig, type PageDriver } from "./driver.js";
import { firewallCaSpki, SANDBOX_FIREWALL_CA_FILE } from "./firewallCa.js";
import { setPlaywrightLoader, type PlaywrightLoader } from "./loadPlaywright.js";
import { RefusalLog } from "./refusals.js";
import { startVerifyBrowserServer, type ServerOptions } from "./server.js";
import { cleanPageText, MAX_ELEMENTS, type RawElement, maskSplit } from "./snapshot.js";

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

/**
 * `shapes` is the runner protocol's credential redaction. The text is first brought to the form the model would be shown (cleaned, links removed, to a fixed point),
 * so a value split by invisible characters or written in look-alike forms cannot reassemble after it was checked.
 */
export function pageRedactor(shapes: Redact): Redact {
  return (raw) => {
    let text = raw;
    for (let pass = 0; pass < 4; pass += 1) {
      const next = cleanPageText(stripControlTokens(text), Number.MAX_SAFE_INTEGER);
      if (next === text) break;
      text = next;
    }
    return shapes(text).replace(NPM_TOKEN, REDACTED).replace(EMAIL, REDACTED);
  };
}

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

/**
 * The driver with everything that carries page content filtered. Each method is named, so a new one fails the type check until it is judged here. Console
 * messages arrive through the config, so they are filtered where the driver is opened.
 */
export function redactingDriver(driver: PageDriver, redact: Redact, lists: SplitShapes): PageDriver {
  const split = compileSplit(lists);
  const field = (value: unknown, limit = PAGE_CUT_NAME): string => redact(cut(value, limit));
  // Every field is the page's to set, `ref` included, so each is rebuilt: an element whose ref is not the driver's own shape is dropped.
  const element = (e: RawElement): RawElement[] =>
    typeof e?.ref === "string" && REF.test(e.ref)
      ? [{ ref: e.ref, tag: field(e.tag), role: field(e.role), type: field(e.type), name: field(e.name), value: field(e.value), disabled: e.disabled === true, download: e.download === true }]
      : [];
  return {
    url: () => cleanAddress(driver.url(), redact),
    scan: async () => {
      const page = await driver.scan();
      return { elements: page.elements.slice(0, MAX_ELEMENTS).flatMap(element), text: redact(maskSplit(cut(page.text, PAGE_CUT_TEXT), page.glued, split)), ...(page.omitted === undefined ? {} : { omitted: page.omitted }), ...(page.unshown === true ? { unshown: true } : {}) };
    },
    waitText: async (text, ms) => {
      const found = await driver.waitText(text, ms);
      return typeof found === "string" ? field(found, PAGE_CUT_TEXT) : found === true;
    },
    textOf: async (ref) => field(await driver.textOf(ref), PAGE_CUT_TEXT),
    downloadCheck: async (ref) => {
      const proof = await driver.downloadCheck(ref);
      return { ...proof, contentType: redact(proof.contentType), filename: redact(proof.filename) };
    },
    go: (url) => driver.go(url),
    click: (ref, count) => driver.click(ref, count),
    fill: (ref, text) => driver.fill(ref, text),
    choose: (ref, option) => driver.choose(ref, option),
    press: (key) => driver.press(key),
    reload: () => driver.reload(),
    blocked: () => driver.blocked(),
    writes: () => driver.writes(),
    reloads: () => driver.reloads(),
    reloadsSinceWrite: () => driver.reloadsSinceWrite(),
    activity: () => driver.activity(),
    identity: () => driver.identity(),
    close: () => driver.close(),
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
  const redact = pageRedactor(host.redactShapes);
  compileSplit(host.splitShapes); // refused at start, not at the first snapshot
  const open = host.openDriver ?? launchDriver;
  // Read once, at start: a file that is missing, or is not one authority's certificate, stops the server. Without that authority the browser
  // could reach nothing.
  const trustedCaSpki = firewallCaSpki(host.firewallCaFile ?? SANDBOX_FIREWALL_CA_FILE);
  const needsReload = readNeedsReload(host.argv.includes("--reload") ? host.argv[host.argv.indexOf("--reload") + 1] : undefined);
  return startVerifyBrowserServer({
    ...(needsReload === undefined ? {} : { needsReload }),
    baseUrl: flag("base-url"),
    jobDir: flag("job-dir"),
    storageStatePath: flag("storage-state"),
    input: host.input,
    output: host.output,
    hostEnv: SANDBOX_BROWSER_ENV,
    ...(host.log === undefined ? {} : { log: host.log }),
    ...(host.executablePath === undefined ? {} : { executablePath: host.executablePath }),
    openDriver: async (cfg) =>
      redactingDriver(
        await open({
          ...cfg,
          trustedCaSpki,
          ownApp: true,
          onConsole: (type, text, refusedLoad) => cfg.onConsole(type, redact(cut(text, PAGE_CUT_TEXT)), refusedLoad),
          // Before the name is cut to its safe letters: that drops the `@` an email address is known by.
          cleanFilename: (name) => redact(cut(name, PAGE_CUT_NAME)),
        }),
        redact,
        host.splitShapes,
      ),
    answerFilter: (json) => redactAnswer(json, redact),
    refusals: new RefusalLog(cleanRefusedPath(redact)),
    savesPoints: true,
  });
}
