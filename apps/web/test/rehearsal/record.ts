/**
 * Record mode: where a rehearsal would script an agent, the local runner's own sandbox and engine start the installed `claude`, and what it did is saved step by step.
 * Only `FX_REHEARSAL_RECORD=1` reaches this. `FX_REHEARSAL_STANDIN=1` puts a small program in claude's place (a dry run: everything but the model).
 */
import { execFileSync, spawn, type SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promptHash, saveRecording, stepSum, type Recording, type Step, type StepRunner } from "./recording";

const MINUTE = 60_000;
const STAND_IN_NOTE = "made by the dry-run stand-in, not by a model";
/**
 * A step's limits are the cloud's: the turns the product's own command line allows the role (`--max-turns`, from run_limits), and the model calls it
 * wrote for the run. A step that reaches its turn limit ends there and is saved as `limit`, not as an answer.
 */
export function cloudLimits(argv: readonly string[], maxModelCalls: number | undefined, hook: string | undefined): { turnLimit: number; warning?: { at: number; script: string; limits(turn: number): string } } {
  const at = argv.indexOf("--max-turns");
  const turnLimit = at < 0 ? 100 : Number(argv[at + 1]);
  if (hook === undefined) return { turnLimit };
  // The warning is the product's own: its hook script, told from 80% of the smaller limit on how many are left, as they are after each turn.
  const ceiling = Math.min(maxModelCalls ?? 300, turnLimit);
  const limits = (turn: number): string => JSON.stringify({ model_calls_remaining: Math.max(ceiling - turn, 0) });
  return { turnLimit, warning: { at: Math.ceil(0.8 * ceiling), script: hook, limits } };
}
/** Saved with a recording and printed at every replay of it. */
export const recordNotes = (standIn: boolean): string[] => [
  ...(standIn ? [STAND_IN_NOTE] : []),
  "CI not really run: the pretend GitHub answers green",
  "differs from the cloud sandbox: the turn limit is the cloud's, and the warning that few are left comes from the cloud's own hook script; no budget flag",
  "differs from the cloud sandbox: no warning about time or context, and no own-check hook at stop",
  "differs from the cloud sandbox: packages are there only for the roles the local runner installs for (the build and the reviews; the cloud installs for every role), from one read-only install of the base commit (offline), so a dependency an earlier step added is missing and pnpm commands that need it fail",
  "differs from the cloud sandbox: pnpm's own check before a run is switched off in the copy's workspace file, which the step sees as an edit of it (the line is left out of what is recorded)",
  "differs from the cloud sandbox: the network is the model host only, the claude version is this computer's, and origin is a throwaway copy",
];

/** The runner's side (packages/fx-runner/test/support/claudeStep.ts), loaded by path: its sources are checked by that package's own compiler settings. */
interface Outcome {
  exit: Step["exit"];
  result: Record<string, unknown> | undefined;
  results?: Record<string, unknown>[];
  usage: Record<string, number>;
  turns: number;
  cli: string;
  problem?: string;
}
type Steps = (step: { name: string; role: string; prompt: string; model: string; copy: string; reads: string[]; context?: string; turnLimit: number; warning?: { at: number; script: string; limits(turn: number): string }; timeoutMs: number; tries?: string[][]; alive?: () => void }) => Promise<Outcome>;
const TRIED_TEST = "packages/fx-runner/test/cleanEnv.test.ts";
const TOOL_RUNS = [
  ["pnpm", "--filter", "web", "exec", "vitest", "--version"],
  ["pnpm", "exec", "vitest", "run", TRIED_TEST],
  ["pnpm", "--filter", "web", "run", "typecheck"],
  ["pnpm", "exec", "eslint", TRIED_TEST],
];
interface Runner {
  claudeSteps(setup: { root: string; standInSource?: string; reads: readonly string[]; say(line: string): void }): Promise<Steps>;
  /** Starts a process in a group that a stop signal, and the watch, end with everything it started. */
  spawnTracked: typeof spawn;
}

/**
 * Runs a program and answers with what it printed, without holding up this process: the other steps' limits and version checks, their output and a stop signal all
 * wait on it. Everything of record mode that can take more than a moment runs this way.
 */
function output(command: string, args: readonly string[], options: SpawnOptions, start: typeof spawn = spawn): Promise<string> {
  return new Promise((done, failed) => {
    const child = start(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let errors = "";
    child.stdout!.on("data", (data: Buffer) => out.push(data));
    child.stderr!.on("data", (data: Buffer) => (errors = (errors + String(data)).slice(-2000)));
    child.on("error", failed);
    child.on("close", (code, signal) => {
      const text = Buffer.concat(out).toString("utf8");
      if (code === 0) done(text);
      else failed(new Error(`${command} ${args.join(" ")} ended with ${signal ?? code}: ${`${text.slice(-2000)}\n${errors}`.trim()}`));
    });
  });
}

/**
 * pnpm checks before every run that the packages fit, and installs if not. Inside the sandbox the home folder is another one, so pnpm looks for its store
 * elsewhere, finds a difference and tries to reach the network. The environment a step gets cannot carry the setting, so the copy's own workspace file does:
 * `on` before the step, and off again before the step's change is read. The step sees the line as an edit of the file and may commit it with its own; the
 * recorder takes it out of what was pushed. The line carries a mark, so nothing else is ever taken out.
 */
const WORKSPACE = "pnpm-workspace.yaml";
const PNPM_UNCHECKED = "verifyDepsBeforeRun: false # fx-rehearsal";
const withoutSwitch = (text: string): string => text.split("\n").filter((line) => line !== PNPM_UNCHECKED).join("\n");
export function pnpmCheck(copy: string, off: boolean): void {
  const file = path.join(copy, WORKSPACE);
  // The file itself only: a link the step made is not followed.
  if (!existsSync(file) || !lstatSync(file).isFile() || lstatSync(file).nlink > 1) return;
  const text = readFileSync(file, "utf8");
  if (!off) {
    const kept = withoutSwitch(text);
    if (kept !== text) writeFileSync(file, kept);
    // A repository that sets this itself keeps its own setting: the key twice would not parse.
  } else if (!/^verifyDepsBeforeRun:/m.test(text)) writeFileSync(file, `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${PNPM_UNCHECKED}\n`);
}

/** The files that decide what is installed or run. */
const DECIDES_INSTALL = /(?:^|\/)(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|\.pnpmfile\.cjs)$/;

/** Takes the write permission from everything under `dir`, or gives the owner's back. Links are left as they are: what they point at is not theirs to change. */
export function protect(dir: string, writable = false): void {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink()) return;
  // A folder is opened before its entries and closed after them.
  if (writable) chmodSync(dir, stat.mode | 0o200);
  if (stat.isDirectory()) for (const entry of readdirSync(dir)) protect(path.join(dir, entry), writable);
  if (!writable) chmodSync(dir, stat.mode & ~0o222);
}

/** One install of the base commit per content of the files that decide it, under `shared`, kept for later steps and runs. */
const installs = new Map<string, Promise<string>>();
async function sharedInstall(source: string, base: string, shared: string, start: typeof spawn): Promise<string> {
  const listed = (await output("git", ["-C", source, "ls-tree", "-r", "--full-tree", base], {}, start)).split("\n").filter((line) => DECIDES_INSTALL.test(line));
  const dir = path.join(shared, createHash("sha256").update([process.version, ...listed].join("\n")).digest("hex").slice(0, 24));
  const done = `${dir}.done`;
  let installing = installs.get(dir);
  if (!installing) {
    installing = (async () => {
      if (existsSync(done)) return dir;
      // What an earlier, stopped install left, and installs for other contents, go.
      for (const old of existsSync(shared) ? readdirSync(shared) : []) {
        protect(path.join(shared, old), true);
        await rm(path.join(shared, old), { recursive: true, force: true });
      }
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const archive = `${dir}.tar`;
      await output("git", ["-C", source, "archive", "-o", archive, base], { detached: true }, start);
      await output("tar", ["-x", "-C", dir, "-f", archive], { detached: true }, start);
      await rm(archive, { force: true });
      // Every package is copied, so no step can reach this computer's store through it.
      await output("pnpm", ["install", "--offline", "--frozen-lockfile", "--package-import-method=copy"], { cwd: dir, detached: true, env: { PATH: process.env.PATH, HOME: os.homedir(), CI: "true" } as unknown as NodeJS.ProcessEnv }, start);
      protect(path.join(dir, "node_modules", ".pnpm"));
      writeFileSync(done, "");
      return dir;
    })();
    installs.set(dir, installing);
    installing.catch(() => installs.delete(dir));
  }
  return installing;
}

/**
 * Gives the copy its own `node_modules` folders without copying the packages: the links and small files pnpm lays out are made in the copy, so that the
 * repository's own packages resolve to the copy's tree, and the one big folder, `node_modules/.pnpm`, is a link to the shared install. Nothing can be written
 * there: it lies outside what the sandbox lets a command write, and has no write permission for the tools that run outside it.
 */
function linkPackages(master: string, copy: string): void {
  const walk = (dir: string): void => {
    for (const entry of readdirSync(path.join(master, dir), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const name = path.join(dir, entry.name);
      if (entry.name !== "node_modules") {
        walk(name);
        continue;
      }
      // Only into a folder of the tree itself: a link the step made must not lead the packages somewhere else.
      const parent = path.join(copy, dir);
      const target = path.join(copy, name);
      if (!existsSync(parent) || realpathSync(parent) !== path.join(realpathSync(copy), dir) || lstatSync(target, { throwIfNoEntry: false })) continue;
      mkdirSync(target);
      for (const child of readdirSync(path.join(master, name))) {
        const from = path.join(master, name, child);
        if (dir === "" && child === ".pnpm") symlinkSync(from, path.join(target, child));
        else cpSync(from, path.join(target, child), { recursive: true, verbatimSymlinks: true });
      }
    }
  };
  walk("");
}

/**
 * The copy's packages, there before the agent starts. Only the base commit's own files are in the folder while the install runs outside the sandbox: nothing a
 * step changed can name a package, a setting or a script there. The scripts of the base commit's packages run, as in any install here.
 * Answers with the files of the step's tree that decide what is installed or run and differ from the base commit's: what they ask for is not installed.
 */
export async function installPackages(source: string, base: string, copy: string, files: readonly string[] = [], start: typeof spawn = spawn, shared = `${copy}.packages`): Promise<string[]> {
  const master = await sharedInstall(source, base, shared, start);
  linkPackages(master, copy);
  const text = (dir: string, file: string): string | undefined => {
    const full = path.join(dir, file);
    return existsSync(full) && realpathSync(full) === path.join(realpathSync(dir), file) ? readFileSync(full, "utf8") : undefined;
  };
  return files.filter((file) => DECIDES_INSTALL.test(file) && text(copy, file) !== text(master, file));
}

/** The name of a folder's lock: one per folder, whatever path leads to it. It is a Linux abstract socket, which has no file. */
export const folderLockName = (root: string): string => `\0fx-rehearsal-${createHash("sha256").update(realpathSync(root)).digest("hex").slice(0, 32)}`;

/**
 * One recording at a time on a folder: a second run would wipe the first one's object store and half-made install. The kernel frees the name when the process ends
 * however it ends, so a crashed run leaves nothing behind that blocks the next one. Answers with the release.
 */
export async function lockFolder(root: string): Promise<() => void> {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const server = createServer();
  await new Promise<void>((done, failed) => {
    server.once("error", (error: NodeJS.ErrnoException) => failed(error.code === "EADDRINUSE" ? new Error(`record mode refuses: another recording is running on ${root}; wait for it to end, or set FX_REHEARSAL_DIR to another folder`) : error));
    server.listen(folderLockName(root), done);
  });
  server.unref();
  return () => void server.close();
}

/** The bytes this process and everything it started and waited for have written to a disk (a memory filesystem does not count). */
export const writtenBytes = (): number => Number(/^write_bytes: (\d+)$/m.exec(readFileSync("/proc/self/io", "utf8"))?.[1] ?? 0);

export interface StepChange {
  /** What reaches the repository: what was pushed, and with nothing pushed what the copy holds. */
  patch: string;
  commits: string[];
  /** Folders of the copy that are repositories of their own: work inside them is not in `patch`. */
  nested: string[];
  /** The copy holds changes that were not pushed, which the cloud would not see. */
  unpushed: boolean;
}

/**
 * The copy's git folder must hold nothing but its own folders and files: a link in it (to another repository's objects or packs, a list of stores, a settings
 * file), or a file that has a second name somewhere else, would let the recorder read what is not the step's.
 */
function refuseLinks(at: string): void {
  const stat = lstatSync(at, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isDirectory()) for (const entry of readdirSync(at)) refuseLinks(path.join(at, entry));
  else if (!stat.isFile() || stat.nlink > 1) throw new Error(`the step left a link in the copy's git folder (${path.basename(at)}); nothing is taken from it`);
}

/** The commit the run pushed to `branch`, read as plain files: no git runs in what the agent could write, and a link out of the copy is not followed. */
function pushedTip(copy: string, origin: string, branch: string, alternates: string): string | undefined {
  refuseLinks(path.join(copy, ".git"));
  const inside = (file: string): boolean => existsSync(file) && realpathSync(file) === path.join(realpathSync(copy), path.relative(copy, file));
  if (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.includes("..") || !inside(path.join(origin, "objects"))) return undefined;
  // A list of other object stores would let the recorder read commits from anywhere on this computer.
  // The one it was made with names the recorder's own store; anything else there is the step's doing.
  const listed = path.join(origin, "objects", "info", "alternates");
  if (existsSync(path.join(origin, "objects", "info", "http-alternates")) || !inside(listed) || readFileSync(listed, "utf8") !== alternates) throw new Error("the step gave the throwaway origin a list of other object stores; nothing is taken from it");
  const loose = path.join(origin, "refs", "heads", branch);
  const packed = path.join(origin, "packed-refs");
  const sha = inside(loose) ? readFileSync(loose, "utf8").trim() : inside(packed) ? readFileSync(packed, "utf8").split("\n").find((line) => line.endsWith(` refs/heads/${branch}`))?.split(" ")[0] : undefined;
  return sha !== undefined && /^[0-9a-f]{40}$/.test(sha) ? sha : undefined;
}

function nestedRepositories(copy: string, dir = ""): string[] {
  return readdirSync(path.join(copy, dir), { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === ".git") return dir === "" ? [] : [dir];
    return entry.isDirectory() && entry.name !== "node_modules" ? nestedRepositories(copy, path.join(dir, entry.name)) : [];
  });
}

/** No user or system git settings, and nothing a work tree holds can name a program to run. */
const NEUTRAL_ENV = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1" };
const NEUTRAL_ARGS = ["core.attributesFile=/dev/null", "core.hooksPath=/dev/null", "core.fsmonitor=false", "submodule.recurse=false"].flatMap((setting) => ["-c", setting]);

/** One fill at a time of each object store. */
const fills = new Map<string, Promise<unknown>>();

/**
 * A working copy of one run's own, and the recorder's git data for it.
 *
 * The objects of `repo` are kept once, in `objects.git` beside `own`, and the copy, its origin and `own` borrow them instead of holding a copy each. The sandbox
 * lets a step read that store and write nothing in it; it holds what a full clone of `repo` would.
 *
 * The copy is the agent's, `.git` and all: after a step the recorder runs no git there. Its `origin` is a bare copy made for this run, inside that `.git`, so the
 * prompt's own fetch, diff and push work in the sandbox and a push reaches nothing that is kept. The change is taken with the git data at `own`, outside the copy,
 * where no step can write, with the copy as nothing but a work tree.
 */
export async function cloneForStep(repo: string, copy: string, own: string, checkout: string): Promise<{ origin: string; store: string;files: string[]; change: (branch?: string) => Promise<StepChange>; apply: (patch: string) => Promise<void> }> {
  // A run that was stopped leaves any of these behind, and the same step is then made again under the same name.
  for (const left of [copy, `${copy}.tree`, `${copy}.tar`, own]) await rm(left, { recursive: true, force: true });
  const run =(args: readonly string[], objects?: string, index?: string): Promise<string> =>
    output("git", [...NEUTRAL_ARGS, ...args], { cwd: path.dirname(own), env: { PATH: process.env.PATH, GIT_TERMINAL_PROMPT: "0", ...NEUTRAL_ENV, ...(objects && { GIT_ALTERNATE_OBJECT_DIRECTORIES: objects }), ...(index && { GIT_INDEX_FILE: index }) } as unknown as NodeJS.ProcessEnv });
  mkdirSync(path.dirname(own), { recursive: true, mode: 0o700 });
  // One store per repository: a step is let read its own repository's objects and no other's.
  const store = path.join(path.dirname(own), `objects-${createHash("sha256").update(repo).digest("hex").slice(0, 16)}.git`);
  const fill = async (): Promise<void> => {
    if (!existsSync(path.join(store, "HEAD"))) await run(["init", "-q", "--bare", "-b", "main", store]);
    await run(["-c", "gc.auto=0", "-c", "maintenance.auto=false", "--git-dir", store, "fetch", "-q", "--prune", "--upload-pack", "git -c uploadpack.allowAnySHA1InWant=true upload-pack", repo, "+refs/*:refs/*", checkout]);
  };
  const filled = (fills.get(store) ?? Promise.resolve()).catch(() => undefined).then(fill);
  fills.set(store, filled);
  await filled;
  await run(["clone", "-q", "--bare", "--shared", store, own]);
  // Installed packages are never part of a step's change, whatever the tree ignores.
  mkdirSync(path.join(own, "info"), { recursive: true });
  writeFileSync(path.join(own, "info", "exclude"), "node_modules/\n");
  await run(["clone", "-q", "--shared", store, copy]);
  const origin = path.join(copy, ".git", "throwaway-origin.git");
  await run(["clone", "-q", "--bare", "--shared", store, origin]);
  const alternates = readFileSync(path.join(origin, "objects", "info", "alternates"), "utf8");
  // The builder is told to fetch one commit by its id.
  await run(["--git-dir", origin, "config", "uploadpack.allowAnySHA1InWant", "true"]);
  await run(["-C", copy, "remote", "set-url", "origin", origin]);
  await run(["-C", copy, "checkout", "-q", "-B", "work", checkout]);
  const mine = (...args: string[]): Promise<string> => run([`--git-dir=${own}`, `--work-tree=${copy}`, ...args]);
  await mine("read-tree", checkout);
  const files = (await mine("ls-files")).split("\n").filter(Boolean);
  const DIFF = ["--binary", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all"];
  /** What was pushed, without pnpm's switch should the step have committed it: the commit itself, else a tree made from it in the recorder's own git data. */
  const unswitched = async (tip: string, objects: string): Promise<string> => {
    const at = (...args: string[]): Promise<string> => run([`--git-dir=${own}`, ...args], objects, path.join(own, "unswitched.index"));
    const [mode, type, blob] = (await at("ls-tree", tip, "--", WORKSPACE)).split(/\s/);
    if (type !== "blob") return tip;
    const text = await at("cat-file", "blob", blob!);
    if (withoutSwitch(text) === text) return tip;
    const kept = path.join(own, "unswitched.yaml");
    writeFileSync(kept, withoutSwitch(text));
    await at("read-tree", tip);
    await at("update-index", "--cacheinfo", `${mode},${(await at("hash-object", "-w", "--no-filters", kept)).trim()},${WORKSPACE}`);
    return (await at("write-tree")).trim();
  };
  const change = async (branch?: string): Promise<StepChange> => {
    await mine("add", "-A");
    // A repository made inside the copy is not entered: git would otherwise start a second git there, with that repository's settings.
    const left = (await mine("diff", "--cached", ...DIFF, checkout)).trimEnd();
    const nested = nestedRepositories(copy);
    const tip = branch ? pushedTip(copy, origin, branch, alternates) : undefined;
    const read = (...args: string[]): Promise<string> => run([`--git-dir=${own}`, ...args], path.join(origin, "objects"));
    // Only commits on top of the run's own checkout are the step's.
    let ahead = tip !== undefined && tip !== checkout;
    try {
      if (ahead) await read("merge-base", "--is-ancestor", checkout, tip!);
    } catch {
      ahead = false;
    }
    if (!ahead) return { patch: left, commits: [], nested, unpushed: left !== "" };
    const commits = (await read("log", "--reverse", "--topo-order", "-z", "--format=%B", `${checkout}..${tip}`)).split("\0").map((message) => message.trimEnd()).filter(Boolean);
    const pushed = await unswitched(tip!, path.join(origin, "objects"));
    const patch = (await read("diff", ...DIFF, checkout, pushed)).trimEnd();
    return { patch, commits, nested, unpushed: (await run([`--git-dir=${own}`, `--work-tree=${copy}`, "diff", "--cached", ...DIFF, pushed], path.join(origin, "objects"))).trim() !== "" };
  };
  /** Puts a saved change into the copy, before any agent has it. A binary patch needs the blank line that saving cut off. */
  const apply = async (patch: string): Promise<void> => {
    const saved = path.join(own, "carried.patch");
    writeFileSync(saved, `${patch.trimEnd()}\n${patch.includes("GIT binary patch") ? "\n" : ""}`);
    await run(["-C", copy, "apply", "--whitespace=nowarn", saved]);
  };
  return { origin, store, files, change, apply };
}

/** Why recording must not start here, or nothing. `shell` is the environment as the person's shell had it; only the names are looked at. */
export function refuseRecording(shell: Readonly<Record<string, string | undefined>>, root: string): string | undefined {
  if (shell.CI) return "CI is set: recording is something a person starts";
  const key = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"].find((name) => shell[name] !== undefined);
  if (key) return `${key} is set, and the agent's shell could read it: unset it and use the CLI's own sign-in`;
  // A link on the way counts as the folder it leads to.
  const real = (dir: string): string => (existsSync(dir) ? realpathSync(dir) : path.join(real(path.dirname(dir)), path.basename(dir)));
  for (let dir = real(path.resolve(root)); ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, ".git"))) return "FX_REHEARSAL_DIR lies inside a git repository, where a recording could be committed";
    if (dir === path.dirname(dir)) return undefined;
  }
}

const PUBLIC_REMOTE = /[/:]fulcrumaxe\/fulcrumaxe-cloud(?:\.git)?\/?$/;

/**
 * The commit to record on: what was asked for, else the tip of the public main as this checkout last fetched it. A commit the public main does not contain is
 * refused, because its text would go to the model and into the recording.
 */
export function publicBase(source: string, wanted?: string): string {
  const out = (...args: string[]): string => execFileSync("git", ["-C", source, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const remote = out("remote").split("\n").filter(Boolean).find((name) => PUBLIC_REMOTE.test(out("remote", "get-url", name)));
  if (!remote) throw new Error("no remote of this checkout is the public repository, so no commit can be shown to be public");
  const main = `refs/remotes/${remote}/main`;
  const base = out("rev-parse", "--verify", "--end-of-options", `${wanted ?? main}^{commit}`);
  try {
    out("merge-base", "--is-ancestor", base, main);
  } catch {
    throw new Error(`the commit ${base} is not contained in the public main; recording starts from public text only`);
  }
  return base;
}

/** `PATH` without its relative entries: one of them would be looked up in whatever folder a program is started in, the agent's copy among them. */
export const absoluteEntries = (value: string | undefined): string => (value ?? "").split(path.delimiter).filter((entry) => path.isAbsolute(entry)).join(path.delimiter);

/** Of a settings file only the fields record mode knows: the rest would otherwise go into the recording's notes, and from there wherever the file goes. */
export function knownSettings(raw: unknown): { roles: Array<Record<string, unknown>>; routing: Array<Record<string, unknown>> } {
  const rows = (value: unknown, fields: readonly string[]): Array<Record<string, unknown>> =>
    (Array.isArray(value) ? value : []).map((row) => Object.fromEntries(fields.flatMap((field) => (typeof (row as Record<string, unknown> | null)?.[field] === "string" ? [[field, (row as Record<string, unknown>)[field]]] : []))));
  const file = (raw ?? {}) as Record<string, unknown>;
  return { roles: rows(file.roles, ["role", "mode", "model"]), routing: rows(file.routing, ["role", "size", "model"]) };
}

export function usageLine(name: string, steps: readonly Step[]): string {
  const sum = (pick: (s: Step) => number): number => steps.reduce((n, s) => n + pick(s), 0);
  return `record: ${name}: turns ${sum((s) => s.turns)}, tokens in ${sum((s) => s.tokens.input)} out ${sum((s) => s.tokens.output)} cache read ${sum((s) => s.tokens.cacheRead)} written ${sum((s) => s.tokens.cacheWrite)}, ${(sum((s) => s.ms) / MINUTE).toFixed(1)} min`;
}

/** An unfinished recording to continue: its item, its commit, and the steps that count (whole ones that ended in an answer). The others are recorded again. */
export function continued(recording: Recording, standIn: boolean): Recording {
  if (!recording.base) throw new Error("the saved file names no commit, so it cannot be continued");
  if ((recording.notes ?? []).includes(STAND_IN_NOTE) !== standIn) throw new Error(standIn ? "the saved file was made by a model; the stand-in does not continue it" : "the saved file was made by the stand-in; a model does not continue it");
  const whole = (s: Step): boolean => s.exit === "answer" && [s.role, s.promptHash, s.answer, s.patch, s.model].every((v) => typeof v === "string") && s.promptHash !== "" && typeof s.ms === "number" && typeof s.tokens === "object";
  return { ...recording, steps: recording.steps.filter(whole) };
}

/**
 * The build steps of a saved file that were cut off after they had changed files: their change is paid for, so the same step is started from it. Only a
 * build's: a reviewer's or tester's leftovers are its own probes, which its next attempt must not find in the tree or be told to commit.
 */
export const unfinished = (recording: Recording): Step[] => recording.steps.filter((s) => s.role === "executor" && s.exit !== "answer" && typeof s.patch === "string" && s.patch !== "");

/** Said before the product's own prompt; the recording's prompt hash stays that of the product's prompt. */
const CARRIED_LINE =
  "An earlier attempt at this step was cut off. Its change is already in this working copy, uncommitted (`git status` lists it). Do not write it again: check it, run its tests, then commit and push as told below.";

export interface RecorderOptions {
  /** Cut-off steps of an earlier recording, whose change the same step starts from. */
  carried?: readonly Step[];
  /** Steps of an earlier, unfinished recording: given back without a model call for as long as the product asks the same. */
  saved?: readonly Step[];
  /** What runs a step; left out, the local runner's sandbox and engine. */
  start?: () => Promise<Steps>;
  /** The local runner's side; left out, loaded from its package. */
  runner?: Runner;
  recording: Recording;
  file: string;
  /** Everything record mode writes is under here. */
  root: string;
  /** The checkout the real tree comes from, when the recording has a base commit. */
  source: string;
  standIn: boolean;
  stepMs?: number;
  itemMs?: number;
  say(line: string): void;
}

export function recorder(options: RecorderOptions): StepRunner {
  const started = Date.now();
  let ready: Promise<Steps> | undefined;
  /** How long-running programs of the recorder's own are started: once the runner's side is loaded, in groups that a stop ends. */
  let start: typeof spawn = spawn;
  /** Why no further step is started, once one could not be recorded. */
  let broken: string | undefined;
  // The object store is this run's own: what an earlier run fetched into it is not handed to this one.
  rmSync(path.join(options.root, "git"), { recursive: true, force: true });
  const setUp = async (): Promise<Steps> => {
    // The cloud's image has a browser, and the prompts of the review and test roles say so: this computer's, read only, where its shell has one.
    const browsers = process.env.PLAYWRIGHT_BROWSERS_PATH;
    const has = browsers !== undefined && existsSync(browsers);
    if (!has) (options.recording.notes ??= []).push("differs from the cloud sandbox: no browser (the prompts say there is one)");
    const runner = options.runner ?? ((await import(/* @vite-ignore */ fileURLToPath(new URL("../../../../packages/fx-runner/test/support/claudeStep.ts", import.meta.url)))) as Runner);
    start = runner.spawnTracked;
    return runner.claudeSteps({
      root: options.root,
      ...(options.standIn ? { standInSource: fileURLToPath(new URL("./standin.mjs", import.meta.url)) } : {}),
      reads: has ? [browsers] : [],
      ...(has ? { browsers } : {}),
      say: options.say,
    });
  };

  const record: StepRunner = async ({ role, round, prompt, argv, maxModelCalls, limitHook, context, checkout, repo, alive }) => {
    const model = argv[argv.indexOf("--model") + 1]!;
    const earlier = options.saved?.find((s) => s.role === role && s.round === round);
    if (earlier) {
      const differs = earlier.promptHash !== promptHash(prompt) ? "prompt" : earlier.model !== model ? "model" : undefined;
      if (differs) throw new Error(`the saved step ${role}, round ${round} no longer counts: its ${differs} differs from the one the product asks for now; nothing more is run`);
      options.recording.steps.push(earlier);
      options.say(`record: ${role}, round ${round} is taken from the saved file, with no model call`);
      saveRecording(options.file, options.recording);
      return earlier;
    }
    // Before anything is started or paid for: a role the product's list does not hold cannot be given its tools.
    if (role.startsWith("unknown")) throw new Error(`the product started a role record mode does not know: ${role}`);
    // The one role with the web: a cloud run reaches it, this sandbox reaches the model's host alone.
    if (role === "researcher") {
      const note = `${role}, round ${round}: started without the web tools, and it sees the whole working copy, so its answer is not what a cloud researcher would give`;
      (options.recording.notes ??= []).push(note);
      options.say(`record: ${note}`);
    }
    const run = await (ready ??= options.start?.() ?? setUp());
    const left = (options.itemMs ?? 180 * MINUTE) - (Date.now() - started);
    if (left <= 0) throw new Error(`the item's time is used up before ${role}, round ${round}`);

    // Text the product cut out of the prompt is in files it writes into the cloud's sandbox before the agent starts. Here they are this step's own, outside
    // the working copy, and the prompt names them where they are: a cloud agent reads the same cut prompt and the same files at `/fx/context/`.
    const named = [...new Set(prompt.match(/\/fx\/context\/[A-Za-z0-9_-]+\.md/g) ?? [])];
    const missing = named.find((file) => context?.get(file) === undefined);
    if (missing !== undefined) throw new Error(`the prompt for ${role}, round ${round} was cut and the product wrote no ${missing}; record mode cannot give it the rest`);
    const rest = path.join(options.root, "context", `${role}-${round}`);
    rmSync(rest, { recursive: true, force: true });
    for (const [file, text] of context ?? []) {
      mkdirSync(rest, { recursive: true });
      writeFileSync(path.join(rest, path.basename(file)), text, { mode: 0o400 });
    }
    const copy = path.join(options.root, "work", `${role}-${round}`);
    const own = path.join(options.root, "git", `${role}-${round}.git`);
    const clone = await cloneForStep(repo, copy, own, checkout);
    const origin = clone.origin;
    const base = options.recording.base;
    // The local runner installs for the roles that run tests; the others only read.
    const { TEST_ROLES } = (await import(/* @vite-ignore */ fileURLToPath(new URL("../../../../packages/fx-runner/src/job/depsRegistry.ts", import.meta.url)))) as { TEST_ROLES: ReadonlySet<string> };
    const packages = path.join(options.root, "packages");
    const installs = base !== undefined && TEST_ROLES.has(role);
    const notInstalled = installs ? await installPackages(options.source, base, copy, clone.files, start, packages) : [];
    // What this step's copy borrows: the sandbox lets it read these and write nothing in them.
    const reads = [clone.store, ...(installs ? [packages] : [])];
    if (notInstalled.length > 0) {
      const note = `${role}, round ${round}: packages come from the base commit; this step's tree changes ${notInstalled.join(", ")}, which was not installed, so pnpm commands in this copy may fail`;
      (options.recording.notes ??= []).push(note);
      options.say(`record: ${note}`);
    }

    const carried = options.carried?.find((s) => s.role === role && s.round === round);
    if (carried) {
      try {
        await clone.apply(carried.patch);
      } catch (error) {
        throw new Error(`the change left by the cut-off step does not apply (${(error as Error).message.split("\n")[0]}); no agent was started`);
      }
      const note = `${role}, round ${round}: started from the change a cut-off attempt left, and told so; a cloud run would have started without it`;
      (options.recording.notes ??= []).push(note);
      options.say(`record: ${note}`);
    }

    if (base) pnpmCheck(copy, true);

    alive?.();
    const at = Date.now();
    // The dry run also does what a builder and a tester do with the repository's own tools, under the agent's rules.
    const tries = options.standIn && base && /^(?:executor|acceptance-tester)$/.test(role) ? TOOL_RUNS : undefined;
    const here = prompt.replaceAll("/fx/context/", `${rest}/`);
    const asked = carried ? `${CARRIED_LINE}\n\n${here}` : here;
    const out = await run({ name: `rh-${role}-${round}`, role, prompt: asked, model, copy, reads, ...(context?.size ? { context: rest } : {}), ...cloudLimits(argv, maxModelCalls, limitHook), timeoutMs: Math.min(options.stepMs ?? 45 * MINUTE, left), ...(tries ? { tries } : {}), ...(alive ? { alive } : {}) });
    if (out.problem) options.say(`record: ${role}, round ${round} did not finish: ${out.problem}`);
    const usage = out.usage;
    const said = (result: Record<string, unknown> | undefined): string =>
      `${String(result?.result ?? "")}\n${result?.structured_output ? `<!-- AGENT_OUTPUT -->\n\`\`\`json\n${JSON.stringify(result.structured_output)}\n\`\`\`\n<!-- /AGENT_OUTPUT -->` : ""}`.trim();
    const branch = /git push origin (\S+)/.exec(prompt)?.[1];
    if (base) pnpmCheck(copy, false);
    const { patch, commits, nested, unpushed } = await clone.change(branch);
    for (const dir of nested) options.say(`record: ${role}, round ${round}: work inside the nested repository ${dir} is not in the recorded change`);
    if (unpushed && branch) options.say(`record: ${role}, round ${round} left changes it did not push; the cloud would not see them either`);
    const plain = (text: string): string => text.replaceAll(origin, "<origin>").replaceAll(`${rest}/`, "/fx/context/").replaceAll(`${copy}/`, "").replaceAll(copy, ".").replaceAll(os.homedir(), "~");
    const step: Step = {
      role,
      round,
      promptHash: promptHash(prompt),
      exit: out.exit,
      answer: plain(said(out.result)),
      ...((out.results?.length ?? 0) > 1 ? { before: out.results!.slice(0, -1).map((result) => plain(said(result))) } : {}),
      patch: patch ? `${plain(patch)}\n` : "",
      commits: commits.map(plain),
      model,
      cli: out.cli,
      ms: Date.now() - at,
      turns: out.turns,
      tokens: { input: usage.input_tokens ?? 0, output: usage.output_tokens ?? 0, cacheRead: usage.cache_read_input_tokens ?? 0, cacheWrite: usage.cache_creation_input_tokens ?? 0 },
    };
    step.sum = stepSum(step);
    options.recording.steps.push(step);
    options.say(usageLine(`${role}, round ${round} (${step.exit}, ${model})`, [step]));
    saveRecording(options.file, options.recording);
    for (const dir of [copy, own]) await rm(dir, { recursive: true, force: true });
    return step;
  };

  // A step that did not end in an answer, or that the recorder itself could not run or read, must not cost the item: what is done is on disk, nothing more is
  // started, and a continued recording runs from that step on.
  const stop = (why: string): void => {
    broken = why;
    saveRecording(options.file, options.recording);
    options.say(`record: ${why}. What is done is saved; continue with FX_REHEARSAL_RESUME=${options.file}`);
  };
  return async (ask) => {
    if (broken) throw new Error(`nothing more is run: ${broken}`);
    const name = `${ask.role}, round ${ask.round}`;
    try {
      const step = await record(ask);
      if (step.exit !== "answer") stop(`${name} ended as "${step.exit}", not in an answer`);
      return step;
    } catch (error) {
      stop(`${name} could not be recorded: ${(error as Error).message.split("\n")[0]}`);
      throw error;
    }
  };
}
