/**
 * The runner's own concurrency settings and its claiming pause (D#6 C43-4), both small files in the state directory. They are read again before
 * every claim, so a change applies from the next claim and a running job is never touched. Files are written 0600 through a temporary file and a
 * rename; a file that is not a plain file, or is damaged, counts as absent.
 */
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { MAX_HEAVY_CAPACITY, MAX_LIGHT_CAPACITY, MODEL_ID_PATTERN, type JobClass } from "@fulcrumaxe/runner-protocol";
import { CliError } from "./cliError.js";
import { writePrivateFile } from "./config.js";
import { parseBase } from "./verifyBrowser/pin.js";
import { MICROVM_KEYS, SANDBOX_ENGINES, SANDBOX_ENGINE_KEY, capFieldOf, capRangeOf, isPlainAbsolutePath, parseCap, type MicrovmKey, type PartialMicrovmCaps, type SandboxEngine } from "./vm/limits.js";

/** Jobs held at once, light and heavy together, never exceed the light maximum (8). */
const MAX_TOTAL_CAPACITY = MAX_LIGHT_CAPACITY;

export const SETTINGS_FILE = "runner-settings.json";
export const PAUSE_FILE = "claiming.paused";
/** The drain marker (`fx-runner drain`): the daemon claims nothing while it exists, and exits 0 once the jobs in hand have ended. */
export const DRAIN_FILE = "claiming.drain";
const MAX_SETTINGS_BYTES = 64 * 1024;

export interface RunnerSettings {
  /** Safety ceiling on jobs held at once (1..8). Never a target. */
  ceilingTotal: number;
  /** Safety ceiling on heavy jobs held at once (1..4). */
  ceilingHeavy: number;
  /** Memory kept free for the person's own work, in GB; absent: 25% of RAM, at least 2 GB. */
  reserveGb?: number;
  /** CPU cores kept free for the person's own work (whole cores, 0 allowed); absent: 20% of the cores (the 0.8 load-per-core threshold). Set by `cpu-reserve`. */
  cpuReserve?: number;
  /** FU-318: days a finished run's workspace is kept before the runner prunes it (1..365); absent: 7. Under 10% free disk the runner uses 1 day whatever this says. */
  workspaceRetentionDays?: number;
  /** True only when the person set `budget.heavy.memory`; otherwise the heavy memory budget is derived from the measured footprints (jobLimits.budgetsOf) and `budget.heavy.memoryGb` is not used. */
  heavyMemorySet?: true;
  /** The hard limits one job of each class runs under (D#6 C43-5): memory in whole GB and the most processes and threads it may hold. */
  budget: Record<JobClass, JobBudget>;
  /** D#749 V2b: the post-merge verify stage's local half. Present only when one of its two values is set. */
  verify?: VerifySettings;
  /** EB-12c: the hosted Team Lead's schedule. Present only when one of its two values is set. */
  engineHost?: EngineHostSettings;
  /** D#587 B-6a: the sandbox engine. Absent is `os_sandbox`; `invalid` is a stored value that is neither, which claims nothing and which doctor fails. */
  sandboxEngine?: SandboxEngine | "invalid";
  /** D#587 B-6a: the microvm limits. Only the ones that are set and in range are here; `os_sandbox` ignores them. */
  microvm?: PartialMicrovmCaps;
  /** Bug 135 part 2: the owner turned the researcher's web access on (`researcher.web on`). Absent is OFF: no `researcher_web_v1` in the hello, and a researcher job that arrives anyway is refused. */
  researcherWeb?: true;
  /** D#587 B-5b-3a: the file exists but could not be read as settings (unparseable, not an object, oversized, not a regular file, unreadable). Never written back; claiming stops with `engine_setting_invalid`. A missing file is not this. */
  unreadable?: true;
}

/**
 * D#749 V2b. Both values are the machine owner's own, set here and nowhere else: no cloud message carries either.
 *  - `deployArgv`: the command that deploys a commit, as an argument vector (never a shell string): the program, then its arguments. A relative script among them is
 *    looked up inside the repository's checkout and checked by `deployOrder.ts`.
 *  - `deployDir`: the repository checkout on this machine the command runs in, an absolute path. The command's script is looked up below it and nowhere else.
 *  - `testAccount`: the label of the account the machine's Chrome must be signed in as for the browser job.
 */
export interface VerifySettings {
  deployArgv?: readonly string[];
  deployDir?: string;
  testAccount?: string;
  /** D#749 V2c-2b: the runner-owned Playwright browser. All three are the machine owner's; none of them lives in a repository. */
  browser?: BrowserSettings;
}

/**
 * D#749 V2c-2b. `executable`: the Chromium (or Chrome) the verify browser runs, an absolute path, never the person's running Chrome. `storageState`: the Playwright storage-state file `fx-runner verify-login`
 * wrote (default `~/.config/fx-runner/verify/storage-state.json`, mode 0600, inside the credential floor). `baseUrl`: the app under test, https (or loopback http).
 */
export interface BrowserSettings {
  executable?: string;
  storageState?: string;
  baseUrl?: string;
}

export const VERIFY_BROWSER_EXECUTABLE_KEY = "verify.browser.executable";
export const VERIFY_BROWSER_STORAGE_STATE_KEY = "verify.browser.storage_state";
export const VERIFY_BROWSER_BASE_URL_KEY = "verify.browser.base_url";
const BROWSER_KEYS = [VERIFY_BROWSER_EXECUTABLE_KEY, VERIFY_BROWSER_STORAGE_STATE_KEY, VERIFY_BROWSER_BASE_URL_KEY] as const;
/** The storage-state file of a runner that was not told another: under the credential floor's `.config/fx-runner`. */
export const DEFAULT_STORAGE_STATE = [".config", "fx-runner", "verify", "storage-state.json"] as const;
export const storageStateFor = (home: string, settings: BrowserSettings | undefined): string => settings?.storageState ?? path.join(home, ...DEFAULT_STORAGE_STATE);
/** A base URL as stored: https, or http on a loopback host (the same rule as the browser's origin pin), with no credentials, no query and no fragment, at most 200 characters. */
export function parseBaseUrlSetting(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 200) return undefined;
  const pin = parseBase(value);
  const u = pin === undefined ? undefined : new URL(pin.href);
  return pin === undefined || u === undefined || u.search !== "" || u.hash !== "" ? undefined : pin.href;
}

export const VERIFY_DEPLOY_ARGV_KEY = "verify.deploy_argv";
export const VERIFY_DEPLOY_DIR_KEY = "verify.deploy_dir";
export const VERIFY_TEST_ACCOUNT_KEY = "verify.test_account";
const VERIFY_KEYS = [VERIFY_DEPLOY_ARGV_KEY, VERIFY_DEPLOY_DIR_KEY, VERIFY_TEST_ACCOUNT_KEY, ...BROWSER_KEYS] as const;
/** Bounds on a deploy command: at most 32 words, each 1 to 500 characters with no control character (so no newline and no NUL). */
export const MAX_DEPLOY_ARGV_WORDS = 32;
const DEPLOY_WORD = /^[^\p{Cc}\p{Cf}\u2028\u2029]{1,500}$/u;
const TEST_ACCOUNT = /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,99}$/;
/** A checkout path: absolute, already normalized (no `.`, `..`, doubled or trailing slash), plain printable characters, at most 1024. */
const isCheckoutPath = (value: unknown): value is string => typeof value === "string" && value.length <= 1024 && path.isAbsolute(value) && path.resolve(value) === value && /^[^\p{Cc}\p{Cf}\u2028\u2029]+$/u.test(value);

/** The words of a deploy command, or undefined when the value is not an array of 1 to 32 plain strings. */
export function parseDeployArgv(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_DEPLOY_ARGV_WORDS) return undefined;
  return value.every((word) => typeof word === "string" && DEPLOY_WORD.test(word) && word.trim() !== "") ? (value as string[]).slice() : undefined;
}

export interface JobBudget {
  memoryGb: number;
  tasks: number;
}

/** Light gets 2 GB and 512 tasks, heavy 6 GB and 4096. The heavy memory figure is only what a runner shows when its person never set one: unless `heavyMemorySet`, the budget is derived from measured footprints (floor `HEAVY_AUTO_FLOOR_GB`). */
export const DEFAULT_BUDGET: Readonly<Record<JobClass, JobBudget>> = { light: { memoryGb: 2, tasks: 512 }, heavy: { memoryGb: 6, tasks: 4096 } };
export const BUDGET_MEMORY_GB: Readonly<Record<JobClass, readonly [number, number]>> = { light: [1, 8], heavy: [2, 32] };
/** The smallest heavy memory budget that is derived (not set): 1.5 times the learned heavy footprint, rounded up, never below this. */
export const HEAVY_AUTO_FLOOR_GB = 4;
export const BUDGET_TASKS: readonly [number, number] = [64, 65_536];

export const DEFAULT_SETTINGS: RunnerSettings = { ceilingTotal: MAX_TOTAL_CAPACITY, ceilingHeavy: MAX_HEAVY_CAPACITY, budget: DEFAULT_BUDGET };
const BUDGET_KEYS = ["budget.light.memory", "budget.light.tasks", "budget.heavy.memory", "budget.heavy.tasks"] as const;
/**
 * EB-12c: the hosted Team Lead's schedule, the person's own: minutes between loop ticks (5 to 60, default 15 when unset) and an optional local `HH:MM` for the daily
 * start-of-day tick. `engine-host start` reads them again at every poll.
 */
export interface EngineHostSettings {
  loopMin?: number;
  startDayAt?: string;
  /** The model the engine host runs on (`--model`); the default model applies when unset. */
  model?: string;
}
export const ENGINE_LOOP_MINUTES_KEY = "engine-host.loop-minutes";
export const ENGINE_START_DAY_KEY = "engine-host.start-day-at";
export const ENGINE_MODEL_KEY = "engine-host.model";
/** The model the host runs on when the person has not chosen one. */
export const DEFAULT_HOST_MODEL = "claude-opus-5-5";
const ENGINE_HOST_KEYS = [ENGINE_LOOP_MINUTES_KEY, ENGINE_START_DAY_KEY, ENGINE_MODEL_KEY] as const;
export const ENGINE_LOOP_MINUTES_RANGE: readonly [number, number] = [5, 60];
const START_DAY_AT = /^([01]\d|2[0-3]):[0-5]\d$/;
export const RESEARCHER_WEB_KEY = "researcher.web";
export const SETTING_KEYS: readonly string[] = [RESEARCHER_WEB_KEY, "concurrency.total", "concurrency.heavy", "reserve-gb", "cpu-reserve", "workspace-retention-days", ...BUDGET_KEYS, ...VERIFY_KEYS, ...ENGINE_HOST_KEYS, SANDBOX_ENGINE_KEY, ...MICROVM_KEYS];
const isVmKey = (key: string): boolean => key === SANDBOX_ENGINE_KEY || (MICROVM_KEYS as readonly string[]).includes(key);

const RANGES: Readonly<Record<string, readonly [number, number]>> = {
  "concurrency.total": [1, MAX_TOTAL_CAPACITY],
  "concurrency.heavy": [1, MAX_HEAVY_CAPACITY],
  "reserve-gb": [1, 256],
  "cpu-reserve": [0, 256],
  "workspace-retention-days": [1, 365],
  "budget.light.memory": BUDGET_MEMORY_GB.light,
  "budget.light.tasks": BUDGET_TASKS,
  "budget.heavy.memory": BUDGET_MEMORY_GB.heavy,
  "budget.heavy.tasks": BUDGET_TASKS,
};

const budgetKey = (key: string): { cls: JobClass; field: "memoryGb" | "tasks" } | undefined => {
  const match = key.match(/^budget\.(light|heavy)\.(memory|tasks)$/);
  return match === null ? undefined : { cls: match[1] as JobClass, field: match[2] === "memory" ? "memoryGb" : "tasks" };
};

const whole = (value: unknown, min: number, max: number): number | undefined => (typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : undefined);

/**
 * D#587 B-6-VMTOKEN: whether host-side children must be built without the dev token variable. True in `microvm` mode and, failing closed, when the settings
 * cannot be read (the runner then claims nothing and the engine is unknown). The one rule `run`, `doctor` and the entry point all use.
 */
export function omitsDevToken(stateDir: string): boolean {
  const settings = loadSettings(stateDir);
  return settings.unreadable === true || settings.sandboxEngine === "microvm";
}

export function loadSettings(stateDir: string): RunnerSettings {
  const settings: RunnerSettings = { ...DEFAULT_SETTINGS, budget: { light: { ...DEFAULT_BUDGET.light }, heavy: { ...DEFAULT_BUDGET.heavy } } };
  try {
    const file = path.join(stateDir, SETTINGS_FILE);
    // Opened without following a link and without blocking (a FIFO swapped in cannot hang the read), then judged by the open descriptor, so the file checked is the file read.
    const fd = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    let text: string;
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > MAX_SETTINGS_BYTES) return { ...settings, unreadable: true };
      text = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { ...settings, unreadable: true };
    settings.ceilingTotal = whole(parsed["ceilingTotal"], 1, MAX_TOTAL_CAPACITY) ?? settings.ceilingTotal;
    settings.ceilingHeavy = whole(parsed["ceilingHeavy"], 1, MAX_HEAVY_CAPACITY) ?? settings.ceilingHeavy;
    const reserve = whole(parsed["reserveGb"], 1, 256);
    if (reserve !== undefined) settings.reserveGb = reserve;
    const cores = whole(parsed["cpuReserve"], 0, 256);
    if (cores !== undefined) settings.cpuReserve = cores;
    const retention = whole(parsed["workspaceRetentionDays"], 1, 365);
    if (retention !== undefined) settings.workspaceRetentionDays = retention;
    const budget = parsed["budget"] as Record<string, Record<string, unknown> | undefined> | null | undefined;
    for (const cls of ["light", "heavy"] as const) {
      const saved = budget?.[cls];
      const memory = whole(saved?.["memoryGb"], ...BUDGET_MEMORY_GB[cls]);
      if (memory !== undefined) {
        settings.budget[cls].memoryGb = memory;
        if (cls === "heavy") settings.heavyMemorySet = true;
      }
      settings.budget[cls].tasks = whole(saved?.["tasks"], ...BUDGET_TASKS) ?? settings.budget[cls].tasks;
    }
    // A value that does not parse is absent, like every other field here: a damaged deploy command means no deploy, never a guessed one.
    const verify = parsed["verify"] as Record<string, unknown> | null | undefined;
    const argv = parseDeployArgv(verify?.["deployArgv"]);
    const account = typeof verify?.["testAccount"] === "string" && TEST_ACCOUNT.test(verify["testAccount"]) ? verify["testAccount"] : undefined;
    const dir = isCheckoutPath(verify?.["deployDir"]) ? verify["deployDir"] : undefined;
    const saved = verify?.["browser"] as Record<string, unknown> | null | undefined;
    const executable = isCheckoutPath(saved?.["executable"]) ? saved["executable"] : undefined;
    const storageState = isCheckoutPath(saved?.["storageState"]) ? saved["storageState"] : undefined;
    const baseUrl = parseBaseUrlSetting(saved?.["baseUrl"]);
    const browser: BrowserSettings = { ...(executable === undefined ? {} : { executable }), ...(storageState === undefined ? {} : { storageState }), ...(baseUrl === undefined ? {} : { baseUrl }) };
    const host = parsed["engineHost"] as Record<string, unknown> | null | undefined;
    const loopMin = whole(host?.["loopMin"], ...ENGINE_LOOP_MINUTES_RANGE);
    const startDayAt = typeof host?.["startDayAt"] === "string" && START_DAY_AT.test(host["startDayAt"]) ? host["startDayAt"] : undefined;
    const model = typeof host?.["model"] === "string" && MODEL_ID_PATTERN.test(host["model"]) ? host["model"] : undefined;
    if (loopMin !== undefined || startDayAt !== undefined || model !== undefined) settings.engineHost = { ...(loopMin === undefined ? {} : { loopMin }), ...(startDayAt === undefined ? {} : { startDayAt }), ...(model === undefined ? {} : { model }) };
    if (parsed["researcherWeb"] === true) settings.researcherWeb = true;
    if ("sandboxEngine" in parsed) settings.sandboxEngine = (SANDBOX_ENGINES as readonly unknown[]).includes(parsed["sandboxEngine"]) ? (parsed["sandboxEngine"] as SandboxEngine) : "invalid";
    const savedVm = parsed["microvm"] as Record<string, unknown> | null | undefined;
    const caps: Record<string, number | string> = {};
    for (const key of MICROVM_KEYS) {
      const field = capFieldOf(key);
      const value = parseCap(field, savedVm?.[field]);
      if (value !== undefined) caps[field] = value;
    }
    if (Object.keys(caps).length > 0) settings.microvm = caps as PartialMicrovmCaps;
    if (argv !== undefined || dir !== undefined || account !== undefined || Object.keys(browser).length > 0) settings.verify = { ...(argv === undefined ? {} : { deployArgv: argv }), ...(dir === undefined ? {} : { deployDir: dir }), ...(account === undefined ? {} : { testAccount: account }), ...(Object.keys(browser).length > 0 ? { browser } : {}) };
  } catch (error) {
    // fx-swallow-ok: a missing settings file is the defaults; one that is there and cannot be read is flagged, so a runner set to `microvm` never reads it as `os_sandbox`
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { ...settings, unreadable: true };
  }
  return settings;
}

/** What a settings write says when the file cannot be read: nothing is written, so a damaged file is never replaced by defaults (a runner set to `microvm` would read them as `os_sandbox`). Fixed text, no path. */
export const SETTINGS_UNREADABLE_MESSAGE = "the settings file cannot be read (damaged, too large or not a regular file); nothing was changed. Fix or remove it, or choose the engine again with: fx-runner config set sandbox_engine os_sandbox|microvm";

/** The settings a write starts from. Refuses while the file is unreadable, except for an explicit engine choice (`allowUnreadable`), which is the way out. */
function loadForWrite(stateDir: string, allowUnreadable = false): RunnerSettings {
  const settings = loadSettings(stateDir);
  if (settings.unreadable === true && !allowUnreadable) throw new CliError(SETTINGS_UNREADABLE_MESSAGE, 1);
  return settings;
}

/** The file's text: the heavy memory figure is written only when the person set it, so a derived budget stays derived. */
function serialize(settings: RunnerSettings): string {
  const { heavyMemorySet, ...rest } = settings;
  delete rest.unreadable;
  const budget = { light: rest.budget.light, heavy: heavyMemorySet === true ? rest.budget.heavy : { tasks: rest.budget.heavy.tasks } };
  return `${JSON.stringify({ ...rest, budget })}\n`;
}

/** Saves one of the two verify values. The deploy command is given as a JSON array of strings; anything else is refused and nothing is written. */
function setVerify(stateDir: string, key: (typeof VERIFY_KEYS)[number], text: string): string {
  const settings = loadForWrite(stateDir);
  const verify: VerifySettings = { ...settings.verify };
  if (key === VERIFY_DEPLOY_ARGV_KEY) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // fx-swallow-ok: the refusal below is the report; the text is not repeated
      parsed = undefined;
    }
    const argv = parseDeployArgv(parsed);
    if (argv === undefined) throw new CliError(`${key} takes a JSON array of 1 to ${MAX_DEPLOY_ARGV_WORDS} words, for example '["bash", ".autonomous-team/deploy-staging.sh"]'`, 2);
    verify.deployArgv = argv;
  } else if ((BROWSER_KEYS as readonly string[]).includes(key)) {
    const browser: BrowserSettings = { ...verify.browser };
    if (key === VERIFY_BROWSER_BASE_URL_KEY) {
      const url = parseBaseUrlSetting(text);
      if (url === undefined) throw new CliError(`${key} takes the app's address: https, or http on a loopback host, with no credentials, query or fragment`, 2);
      browser.baseUrl = url;
    } else {
      if (!isCheckoutPath(text)) throw new CliError(`${key} takes an absolute path, written plainly (no . or .. part, no trailing slash)`, 2);
      if (key === VERIFY_BROWSER_EXECUTABLE_KEY) browser.executable = text;
      else browser.storageState = text;
    }
    verify.browser = browser;
  } else if (key === VERIFY_DEPLOY_DIR_KEY) {
    if (!isCheckoutPath(text)) throw new CliError(`${key} takes the absolute path of a repository checkout on this machine, written plainly (no . or .. part, no trailing slash)`, 2);
    verify.deployDir = text;
  } else {
    if (!TEST_ACCOUNT.test(text)) throw new CliError(`${key} takes an account label of 1 to 100 letters, digits and . _ @ + -`, 2);
    verify.testAccount = text;
  }
  settings.verify = verify;
  writePrivateFile(stateDir, SETTINGS_FILE, serialize(settings));
  return `${key} set; it applies from the next claim`;
}

/** D#587 B-6a: saves the engine or one microvm limit. A value out of range is refused and nothing is written. */
function setVm(stateDir: string, key: string, text: string): string {
  const settings = loadForWrite(stateDir, key === SANDBOX_ENGINE_KEY);
  if (key === SANDBOX_ENGINE_KEY) {
    if (!(SANDBOX_ENGINES as readonly string[]).includes(text)) throw new CliError(`${key} takes ${SANDBOX_ENGINES.join(" or ")}`, 2);
    settings.sandboxEngine = text as SandboxEngine;
    writePrivateFile(stateDir, SETTINGS_FILE, serialize(settings));
    return `${key} set to ${text}; it applies from the next claim`;
  }
  const field = capFieldOf(key as MicrovmKey);
  const caps: PartialMicrovmCaps = { ...settings.microvm };
  if (field === "snapshotDir") {
    if (!isPlainAbsolutePath(text)) throw new CliError(`${key} takes an absolute path, written plainly (no . or .. part, no trailing slash)`, 2);
    caps.snapshotDir = text;
  } else {
    const [min, max] = capRangeOf(field);
    const n = /^\d{1,16}$/.test(text) ? Number(text) : undefined;
    if (n === undefined || parseCap(field, n) === undefined) throw new CliError(`${key} takes a whole number from ${min} to ${max}`, 2);
    caps[field] = n;
  }
  settings.microvm = caps;
  writePrivateFile(stateDir, SETTINGS_FILE, serialize(settings));
  return `${key} set; it applies from the next claim`;
}

function unsetVm(stateDir: string, key: string): string {
  const settings = loadForWrite(stateDir);
  if (key === SANDBOX_ENGINE_KEY) delete settings.sandboxEngine;
  else {
    const caps: PartialMicrovmCaps = { ...settings.microvm };
    delete caps[capFieldOf(key as MicrovmKey)];
    if (Object.keys(caps).length === 0) delete settings.microvm;
    else settings.microvm = caps;
  }
  writePrivateFile(stateDir, SETTINGS_FILE, serialize(settings));
  return `${key} is cleared; it applies from the next claim`;
}

/** Validates and saves one setting. A value out of range or not a whole number is refused with a message and nothing is written. */
export function setSetting(stateDir: string, key: string, text: string): string {
  if (key === RESEARCHER_WEB_KEY) {
    if (text !== "on" && text !== "off") throw new CliError(`${key} takes on or off`, 2);
    const settings = loadForWrite(stateDir);
    if (text === "on") settings.researcherWeb = true;
    else delete settings.researcherWeb;
    writePrivateFile(stateDir, SETTINGS_FILE, serialize(settings));
    return `${key} set to ${text}; it applies from the next claim`;
  }
  if (isVmKey(key)) return setVm(stateDir, key, text);
  if ((VERIFY_KEYS as readonly string[]).includes(key)) return setVerify(stateDir, key as (typeof VERIFY_KEYS)[number], text);
  if ((ENGINE_HOST_KEYS as readonly string[]).includes(key)) {
    const settings = loadForWrite(stateDir);
    const host: EngineHostSettings = { ...settings.engineHost };
    if (key === ENGINE_LOOP_MINUTES_KEY) {
      const n = /^\d{1,3}$/.test(text) ? Number(text) : undefined;
      if (n === undefined || n < ENGINE_LOOP_MINUTES_RANGE[0] || n > ENGINE_LOOP_MINUTES_RANGE[1]) throw new CliError(`${key} takes a whole number of minutes from ${ENGINE_LOOP_MINUTES_RANGE[0]} to ${ENGINE_LOOP_MINUTES_RANGE[1]}`, 2);
      host.loopMin = n;
    } else if (key === ENGINE_MODEL_KEY) {
      if (!MODEL_ID_PATTERN.test(text)) throw new CliError(`${key} takes a model id or alias of lowercase letters, digits, dots and dashes (at most 64 characters), for example ${DEFAULT_HOST_MODEL}`, 2);
      host.model = text;
    } else {
      if (!START_DAY_AT.test(text)) throw new CliError(`${key} takes a local time as HH:MM, for example 08:30`, 2);
      host.startDayAt = text;
    }
    settings.engineHost = host;
    writePrivateFile(stateDir, SETTINGS_FILE, serialize(settings));
    return `${key} set; the engine host reads it at its next poll`;
  }
  const range = RANGES[key];
  if (range === undefined) throw new CliError(`unknown setting ${key.slice(0, 40)}`, 2);
  if ((key === "reserve-gb" || key === "cpu-reserve") && text === "auto") return unsetSetting(stateDir, key);
  const target = budgetKey(key);
  // A memory budget may be written with its unit (6, 6G or 6GB); every other value is a plain whole number.
  const value = text.match(target?.field === "memoryGb" ? /^(\d{1,4})(?:GB?)?$/i : /^(\d{1,5})$/)?.[1];
  const number = value === undefined ? undefined : Number(value);
  if (number === undefined || number < range[0] || number > range[1]) throw new CliError(`${key} takes a whole number${target?.field === "memoryGb" ? " of GB" : ""} from ${range[0]} to ${range[1]}`, 2);
  const settings = loadForWrite(stateDir);
  if (target !== undefined) {
    settings.budget[target.cls][target.field] = number;
    if (key === "budget.heavy.memory") settings.heavyMemorySet = true;
  } else if (key === "cpu-reserve") settings.cpuReserve = number;
  else if (key === "workspace-retention-days") settings.workspaceRetentionDays = number;
  else if (key === "concurrency.total") settings.ceilingTotal = number;
  else if (key === "concurrency.heavy") settings.ceilingHeavy = number;
  else settings.reserveGb = number;
  writePrivateFile(stateDir, SETTINGS_FILE, serialize(settings));
  return `${key} set to ${number}; it applies from the next claim`;
}

/** Returns one setting to its automatic default (the ceilings to their maxima, the reserve to 25% of RAM with a 2 GB minimum, the CPU reserve to 20% of the cores, the heavy memory budget to the one derived from measured footprints). */
export function unsetSetting(stateDir: string, key: string): string {
  if (key === RESEARCHER_WEB_KEY) return setSetting(stateDir, key, "off");
  if (isVmKey(key)) return unsetVm(stateDir, key);
  if (RANGES[key] === undefined && !(VERIFY_KEYS as readonly string[]).includes(key) && !(ENGINE_HOST_KEYS as readonly string[]).includes(key)) throw new CliError(`unknown setting ${key.slice(0, 40)}`, 2);
  if ((ENGINE_HOST_KEYS as readonly string[]).includes(key)) {
    const settings = loadForWrite(stateDir);
    const host: EngineHostSettings = { ...settings.engineHost };
    if (key === ENGINE_LOOP_MINUTES_KEY) delete host.loopMin;
    else if (key === ENGINE_MODEL_KEY) delete host.model;
    else delete host.startDayAt;
    if (host.loopMin === undefined && host.startDayAt === undefined && host.model === undefined) delete settings.engineHost;
    else settings.engineHost = host;
    writePrivateFile(stateDir, SETTINGS_FILE, serialize(settings));
    return `${key} is cleared; the engine host reads it at its next poll`;
  }
  const target = budgetKey(key);
  const settings = loadForWrite(stateDir);
  if ((VERIFY_KEYS as readonly string[]).includes(key)) {
    const left: VerifySettings = { ...settings.verify };
    if (key === VERIFY_DEPLOY_ARGV_KEY) delete left.deployArgv;
    else if (key === VERIFY_DEPLOY_DIR_KEY) delete left.deployDir;
    else if (key === VERIFY_TEST_ACCOUNT_KEY) delete left.testAccount;
    else {
      const browser: BrowserSettings = { ...left.browser };
      if (key === VERIFY_BROWSER_EXECUTABLE_KEY) delete browser.executable;
      else if (key === VERIFY_BROWSER_STORAGE_STATE_KEY) delete browser.storageState;
      else delete browser.baseUrl;
      if (Object.keys(browser).length === 0) delete left.browser;
      else left.browser = browser;
    }
    if (left.deployArgv === undefined && left.deployDir === undefined && left.testAccount === undefined && left.browser === undefined) delete settings.verify;
    else settings.verify = left;
    writePrivateFile(stateDir, SETTINGS_FILE, serialize(settings));
    return `${key} is cleared; it applies from the next claim`;
  } else if (key === "concurrency.total") settings.ceilingTotal = DEFAULT_SETTINGS.ceilingTotal;
  else if (key === "concurrency.heavy") settings.ceilingHeavy = DEFAULT_SETTINGS.ceilingHeavy;
  else if (target !== undefined) {
    settings.budget[target.cls][target.field] = DEFAULT_BUDGET[target.cls][target.field];
    if (key === "budget.heavy.memory") delete settings.heavyMemorySet;
  } else if (key === "cpu-reserve") delete settings.cpuReserve;
  else if (key === "workspace-retention-days") delete settings.workspaceRetentionDays;
  else delete settings.reserveGb;
  writePrivateFile(stateDir, SETTINGS_FILE, serialize(settings));
  return `${key} is back to automatic; it applies from the next claim`;
}

/** Whether claiming is paused by the person. Looks only at whether the marker exists (no content is read, no link is followed). */
export function isPaused(stateDir: string): boolean {
  try {
    lstatSync(path.join(stateDir, PAUSE_FILE));
    return true;
  } catch {
    // fx-swallow-ok: no marker file is "not paused"
    return false;
  }
}

export function setPaused(stateDir: string, paused: boolean): void {
  if (paused) writePrivateFile(stateDir, PAUSE_FILE, "paused\n");
  else rmSync(path.join(stateDir, PAUSE_FILE), { force: true });
}

/** The pid in the daemon's ledger lock (`<ledgerFile>.lock`), or undefined when there is no lock or it holds none: no daemon holds this state directory. */
export function daemonPid(stateDir: string, ledgerFile: string): number | undefined {
  try {
    const pid = Number.parseInt(readFileSync(path.join(stateDir, `${ledgerFile}.lock`), "utf8").trim(), 10);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    // fx-swallow-ok: no readable lock means no daemon holds this state directory
    return undefined;
  }
}

/** Whether `fx-runner drain` asked the daemon to finish what it holds and exit. Only whether the marker exists is looked at. */
export function isDraining(stateDir: string): boolean {
  try {
    lstatSync(path.join(stateDir, DRAIN_FILE));
    return true;
  } catch {
    // fx-swallow-ok: no marker file is "not draining"
    return false;
  }
}

export function setDraining(stateDir: string, draining: boolean): void {
  if (draining) writePrivateFile(stateDir, DRAIN_FILE, "drain\n");
  else rmSync(path.join(stateDir, DRAIN_FILE), { force: true });
}
