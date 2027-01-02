/**
 * A recording of what a model answered in a rehearsal, one step per agent run, and its replay. A step is named by its role and round (the n-th run of that role).
 * A replay gives back recorded steps only: a step the product asks for and the file does not hold stops the run. Nothing is made up.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";

export interface Step {
  role: string;
  round: number;
  /** `promptHash` of the prompt file the product wrote; the prompt itself is not kept. Empty in a hand-written step. */
  promptHash: string;
  /** `answer`: the agent finished and `answer` is what the product read. `limit` and `error` are not answers, and a replay never plays them. */
  exit: "answer" | "limit" | "error";
  answer: string;
  /**
   * The run's earlier results, oldest first, when it had more than one: a background command that ends after the answer wakes the agent, which says one more
   * thing. `answer` is the last. A replay prints them all, and the product's own reader chooses, as it does in the cloud.
   */
  before?: string[];
  /** What the agent changed in its working copy, as a git patch. Empty when it changed nothing. */
  patch: string;
  /**
   * The messages of the commits the step pushed, oldest first: the product reads a builder's reasons from them. Empty: it pushed nothing, whatever it changed.
   * Absent in a hand-written step, which gets one commit of the rehearsal's own.
   */
  commits?: string[];
  model: string;
  cli: string;
  ms: number;
  turns: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** `stepSum` of the step as recorded. Absent in a hand-written step and in a recording made before it. */
  sum?: string;
}

/** A checksum of everything a step holds, so that a saved step changed by hand is noticed. It is no signature: whoever edits the file can also remove it. */
export function stepSum(step: Step): string {
  const ordered = (value: unknown): unknown =>
    Array.isArray(value) ? value.map(ordered) : value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== "sum").sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, v]) => [key, ordered(v)])) : value;
  return createHash("sha256").update(JSON.stringify(ordered(step))).digest("hex");
}

/** How a run of one item ended: merged, or stopped where it says, and every run's status and verdict, by role, oldest first. */
export interface Ending {
  merged: boolean;
  /** One line per item: its stage and what the product itself recorded as the reason. */
  items: string[];
  runs: Record<string, string[]>;
}

export function endingOf(out: { done: boolean; lines: readonly string[]; state: { items: ReadonlyArray<{ runs: readonly string[] }> } }): Ending {
  const runs: Record<string, string[]> = {};
  for (const run of out.state.items.flatMap((item) => item.runs)) {
    const [role, ...rest] = run.split(":");
    (runs[role!] ??= []).push(rest.join(":"));
  }
  return { merged: out.done, items: out.lines.map(steady), runs: Object.fromEntries(Object.entries(runs).sort(([a], [b]) => (a < b ? -1 : 1))) };
}

const told = (e: Ending): string =>
  [e.merged ? "merged" : "stopped without merging", ...e.items, ...Object.entries(e.runs).map(([role, all]) => `${role}: ${all.join(", ")}`)].map((line) => `  ${line}`).join("\n");

/** Nothing when a replay ended as the recording did; otherwise both endings, to read side by side. A recording that does not say how it ended is expected to merge. */
export function endingDiffers(recorded: Ending | undefined, now: Ending): string | undefined {
  if (recorded === undefined) return now.merged ? undefined : `the recording does not say how it ended, so the replay should merge; it ended:\n${told(now)}`;
  const same = JSON.stringify([recorded.merged, recorded.items, Object.entries(recorded.runs).sort()]) === JSON.stringify([now.merged, now.items, Object.entries(now.runs).sort()]);
  return same ? undefined : `the replay ended differently.\nrecorded:\n${told(recorded)}\nreplayed:\n${told(now)}`;
}

export interface Recording {
  /** Absent in a hand-written recording, one made before this was saved, and one that stopped before the product came to rest. */
  ended?: Ending;
  item: { title: string; body: string };
  /** The commit of the tree the agents worked on, when it was a real one. */
  base?: string;
  /** What this recording does not show, and how its runs differ from a real one; a replay prints them. */
  notes?: string[];
  /** Set at saving when the scan hit something, as "<kind> in <place>": such a recording is for this computer only, never for a repository. */
  notForPublishing?: string[];
  steps: Step[];
}

/** What a step's runner is asked. */
export interface StepRequest {
  role: string;
  round: number;
  prompt: string;
  /** The agent command line the product built for this run (its `--model` is the product's own choice). */
  argv: readonly string[];
  /** The model calls the product allows this run, as it wrote them into the run's sandbox. */
  maxModelCalls?: number;
  /** The product's limit hook, as it wrote it into the run's sandbox. */
  limitHook?: string;
  /** The files holding text the product cut out of the prompt, by the path it wrote each to in the run's sandbox (`/fx/context/<code>.md`). */
  context?: ReadonlyMap<string, string>;
  /** The commit the run's working copy is on. */
  checkout: string;
  /** The git directory that commit is in. */
  repo: string;
  /** Called while the step's agent is at work, so that the app which asked does not take the step for lost. */
  alive?: () => void;
}

export type StepResult = Pick<Step, "exit" | "answer" | "patch"> & Partial<Step>;
export type StepRunner = (request: StepRequest) => Promise<StepResult>;

/** What differs between two runs of the same code on the same task: ids, commits, times, and the rehearsal's own owner name, which counts the cases. */
const RUN_VALUES: ReadonlyArray<[RegExp, string]> = [
  [/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>"],
  // Commit ids, whole or cut, and the nonce in the fences around untrusted text.
  [/\b[0-9a-f]{12,64}\b/g, "<hex>"],
  [/\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?/g, "<time>"],
  // A day on its own, so that a recording does not turn red the next morning.
  [/\b20\d\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])\b/g, "<date>"],
  [/\bacme\d+\b/g, "acme"],
];

const steady = (text: string): string => RUN_VALUES.reduce((out, [pattern, word]) => out.replace(pattern, word), text);
export const promptHash = (prompt: string): string => createHash("sha256").update(steady(prompt)).digest("hex");

const name = (step: { role: string; round: number }): string => `${step.role}, round ${step.round}`;

export function replay(recording: Recording, say: (line: string) => void = (line) => void process.stdout.write(`${line}\n`)): StepRunner {
  let told = false;
  return async ({ role, round, prompt }) => {
    const clis = [...new Set(recording.steps.map((s) => s.cli))].filter((c) => c !== "none");
    const marks = (recording.notForPublishing ?? []).map((hit) => `not for publishing: ${hit}`);
    if (!told) for (const note of [...marks, ...(recording.notes ?? []), ...clis.map((c) => `claude ${c}`)]) say(`replay: this recording: ${note}`);
    told = true;
    const step = recording.steps.find((s) => s.role === role && s.round === round);
    if (!step) throw new Error(`no recorded step for ${name({ role, round })}: the recording holds ${recording.steps.map(name).join("; ") || "nothing"}`);
    if (step.exit !== "answer") throw new Error(`the recorded step for ${name(step)} ended as "${step.exit}", not as an answer`);
    // An answer to another prompt proves nothing about this one.
    if (step.promptHash && step.promptHash !== promptHash(prompt)) throw new Error(`the prompt for ${name(step)} differs from the recorded one; record it again`);
    return step;
  };
}

/** What must never be published with a recording. Each is a kind and a pattern; a hit is reported by kind and place, never by value. */
const FORBIDDEN: ReadonlyArray<[string, RegExp]> = [
  ["a home directory path", /(?:\/home|\/Users)\/[A-Za-z0-9._-]+/],
  ["an access token", /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{24,}|xox[abp]-[A-Za-z0-9-]{10,})/],
  ["a bearer header", /\bBearer [A-Za-z0-9._~+/-]{24,}/],
  ["a private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["a payment key", /\b(?:(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}|whsec_[A-Za-z0-9]{8,})/],
  ["a cloud access key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|aws_secret_access_key\s*[=:]\s*\S{20,}/i],
  ["a database address with a password", /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^\s:/@'"]+:[^\s/@'"]+@/],
  ["a temporary folder path", /(?<![\w.~-])\/(?:var\/)?tmp\/[A-Za-z0-9._-]+/],
  ["a web token", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/],
  ["an e-mail address", /\b(?!git@)[A-Za-z0-9._%+-]+@(?!(?:[A-Za-z0-9-]+\.)*(?:example|invalid|test|anthropic|users\.noreply\.github)\b)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/],
];

/** The kinds of forbidden content in `recording`, as "<kind> in <place>". `home` is also looked for, wherever it is. */
export function findings(recording: Recording, home: string = os.homedir()): string[] {
  const found: string[] = [];
  const places: Array<[string, string]> = [["the item", `${recording.item.title}\n${recording.item.body}`]];
  places.push(["the notes", (recording.notes ?? []).join("\n")]);
  places.push(["how it ended", recording.ended ? told(recording.ended) : ""]);
  for (const step of recording.steps) places.push([`the commit messages of ${name(step)}`, (step.commits ?? []).join("\n")], [`the answer of ${name(step)}`, [...(step.before ?? []), step.answer].join("\n")],[`the change of ${name(step)}`, step.patch], [`the model of ${name(step)}`, step.model], [`the version of ${name(step)}`, step.cli]);
  for (const [place, text] of places) {
    // A change may quote an example already in the tree: only the lines it adds are its own.
    const own = text.startsWith("diff --git ") ? text.split("\n").filter((line) => line.startsWith("+")).join("\n") : text;
    for (const [kind, pattern] of FORBIDDEN) if (pattern.test(own)) found.push(`${kind} in ${place}`);
    if (home.length > 1 && text.includes(home)) found.push(`this machine's home directory in ${place}`);
  }
  return found;
}

export function loadRecording(file: string): Recording {
  if (!existsSync(file)) throw new Error(`there is no recording at ${path.basename(file)}; record one first`);
  const recording = JSON.parse(readFileSync(file, "utf8")) as Recording;
  // The base goes to git: a full commit id and nothing else.
  if (recording.base !== undefined && !/^[0-9a-f]{40}$/.test(String(recording.base))) throw new Error(`the recording's base is not a full 40-digit commit id`);
  // An edited file: commit messages go to git and to the scan as text.
  for (const step of Array.isArray(recording.steps) ? recording.steps : []) {
    if (step.commits !== undefined && !(Array.isArray(step.commits) && step.commits.every((message) => typeof message === "string"))) throw new Error(`the recording's commit messages are not a list of texts`);
    if (step.sum !== undefined && step.sum !== stepSum(step)) throw new Error(`the saved step ${name(step)} was changed after it was recorded (its checksum no longer fits)`);
  }
  return recording;
}

/** The hits that look like a real secret, for which a person should look at the file. */
export const secretHits = (hits: readonly string[]): string[] => hits.filter((hit) => /^(?:a web token|an access token|a bearer header|a private key|a payment key|a cloud access key|a database address)/.test(hit));

/** What makes a file a recording, whatever its name: the field, also inside a string. */
const MARK = /\\?"promptHash\\?"\s*:/;

/**
 * The recordings lying under `dir` (a repository) that must not be there, as "<file>: <why>": one marked at saving, or one the scan hits now. Every file is read,
 * and one that holds the field is a recording, under any ending and also wrapped in something else.
 */
export function recordingsToRefuse(dir: string, root: string = dir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return /^(?:node_modules|\.git|\.next|\.claude)$/.test(entry.name) ? [] : recordingsToRefuse(file, root);
    if (!entry.isFile()) return [];
    const text = readFileSync(file, "utf8");
    if (!MARK.test(text)) return [];
    let hits: string[];
    try {
      const recording = JSON.parse(text) as Recording;
      hits = [...new Set([...(recording.notForPublishing ?? []), ...findings(recording, "")])];
    } catch {
      // Not a recording as saved (lines, a wrapper, cut short): the whole text is scanned.
      hits = [...(/notForPublishing/.test(text) ? ["marked not for publishing"] : []), ...FORBIDDEN.filter(([, pattern]) => pattern.test(text)).map(([kind]) => `${kind} in the file`)];
    }
    return hits.length > 0 ? [`${path.relative(root, file)}: ${hits.join("; ")}`] : [];
  });
}

/**
 * Saves, readable by its owner alone, and answers with what the scan hit. A hit does not lose the step: the file is marked "not for publishing" instead, and
 * the ordinary tests refuse a marked recording inside the repository.
 */
export function saveRecording(file: string, recording: Recording, home?: string): string[] {
  const found = findings(recording, home);
  if (found.length > 0) recording.notForPublishing = found;
  else delete recording.notForPublishing;
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // On the disk before it takes the name, and the name on the disk too: a power cut leaves the old file or the new one, never part of one.
  const sync = (target: string, flags: string, text?: string): void => {
    const handle = openSync(target, flags, 0o600);
    try {
      if (text !== undefined) writeFileSync(handle, text);
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
  };
  sync(`${file}.tmp`, "w", `${JSON.stringify(recording, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
  sync(path.dirname(file), "r");
  return found;
}
