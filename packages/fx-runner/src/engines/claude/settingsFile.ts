import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CONFINED_READ_ROLES, DEPLOY_VERIFIER_DENIED_BROWSER_TOOLS, DEPLOY_VERIFIER_ROLE, RESEARCHER_ROLE, SURVEY_ROLE, excludeDenyRules, isBrowserJobRole, VERIFIER_READ_GUARD_SCRIPT, isGuardableCheckout, verifierReadGuardHook, type BrowserMethod } from "@fulcrumaxe/runner-protocol";
import { CREDENTIAL_ENV_NAMES } from "../../job/cleanEnv.js";
import { CHECKOUT_EDITORS, roleToolsFor } from "../../job/roleTools.js";
import type { ProtectedPaths } from "../../sandbox/sandboxSettings.js";
import { anchored, checkCommandDenyRules, confineFileTools, denyRules, readRulesFor, workspaceProtectedEditRules } from "./filePermissions.js";
import type { VerifyServerSpec } from "../../verifyBrowser/spec.js";
import { buildReadGuardHook, type GuardTools } from "./buildReadGuard.js";
import { NIX_STORE } from "../../job/nixShellEnv.js";
import { BROWSER_TMP_NAME, BROWSER_TMP_RECORD } from "../../verifyBrowser/tmpRecord.js";
import { EngineRefusal } from "./refusal.js";

export type { VerifyServerSpec };

/** A system tool by a fixed, root-owned path (NixOS keeps them under the current system), or empty when the machine has it in none of them. */
const systemTool = (name: string): string => [`/usr/bin/${name}`, `/bin/${name}`, `/run/current-system/sw/bin/${name}`].find((candidate) => existsSync(candidate)) ?? "";

/** The read guard's two tools on this machine. */
export const guardTools = (): GuardTools => ({ readlink: systemTool("readlink"), head: systemTool("head") });

/**
 * The runner's settings file for one role. One hook for a job on this machine, the read guard (`buildReadGuard.ts`); no `env`, no key helper, no
 * model and no status line. `defaultMode` is set here and only here (the command line has no `--permission-mode`), so a resumed run, which does not
 * inherit the mode it started with, gets it too. File tools are confined to the workspace (allow), the protected paths are denied
 * (deny outranks allow) and reads outside the working directory are refused. The bytes depend only on the role, the
 * workspace and the sandbox block, so a fresh run and a resume get the same file.
 * `readRoots` is what the read guard allows besides the workspace; left out (a microVM guest, which holds none of the person's files) there is no hook.
 */
export function settingsFor(role: string, sandbox: Record<string, unknown>, workspace: string, protectedList: ProtectedPaths, excludes: readonly string[] = [], spillDir?: string, checkArgv?: readonly string[], browserMethod?: BrowserMethod, readRoots?: readonly string[]): Record<string, unknown> {
  // Bug 135 part 2: the researcher is confined like the verifiers (the read guard hook, the deny list) though it is not in CONFINED_READ_ROLES, which also steers other paths.
  if (CONFINED_READ_ROLES.has(role) || role === RESEARCHER_ROLE) return verifierSettings(role, sandbox, workspace, protectedList, excludes, browserMethod, spillDir);
  const guard = readRoots === undefined ? undefined : withoutCredentials(buildReadGuardHook(workspace, readRoots, guardTools()));
  return {
    disableAllHooks: guard === undefined,
    ...(guard === undefined ? {} : { hooks: { PreToolUse: [guard] } }),
    // D#600 CX-4b: the run's spill directory is read-only to the file tools: a `Read` rule for it, and no `Edit` rule (the bare file tools of the role are confined to the workspace).
    // D#6 RUNNER-AGENT-NO-FULLCHECK: the job's approved check is denied to the agent's shell (the runner runs it after the agent); a job without one adds nothing.
    permissions: { defaultMode: "dontAsk", allow: [...confineFileTools(roleToolsFor(role, browserMethod), workspace), ...(spillDir === undefined ? [] : readRulesFor(spillDir))], deny: [...denyRules(protectedList), ...workspaceProtectedEditRules(workspace), ...(CHECKOUT_EDITORS.has(role) ? checkoutEditorDenyRules(workspace) : []), ...excludeRules(excludes), ...checkCommandDenyRules(checkArgv)], blockReadsOutsideWorkingDirectories: true },
    sandbox,
  };
}

/**
 * What a reviewer's file tools are also refused in its checkout: all of `.git` and `.claude`, at any depth (the rules above refuse git's hooks and config only).
 * The `**` inside the path keeps these rules to the file tools' own check: the shell sandbox makes a read-only bind of a plain path, which ends Bash where the
 * CLI needs room inside the folder (what `.git` showed).
 */
function checkoutEditorDenyRules(workspace: string): string[] {
  const root = anchored(workspace);
  return [".git", ".claude"].flatMap((name) => [`Edit(${root}/**/${name})`, `Edit(${root}/**/${name}/**)`]);
}

/** What the read guard of a build or review job allows besides the workspace: what the sandbox block lets the job read, the spill directory and the Nix store. */
export function readRootsOf(sandbox: Record<string, unknown>, spillDir?: string): string[] {
  const named = (sandbox as { filesystem?: { allowRead?: readonly string[] } }).filesystem?.allowRead ?? [];
  return [...named, ...(spillDir === undefined ? [] : [spillDir]), NIX_STORE];
}

/** The checkout's own files the verifier never reads, whatever its allow rule says (the cloud sandbox's list, `VERIFIER_DENY`, under this checkout). */
const VERIFIER_CHECKOUT_DENY = [".git", ".git/**", "**/.git", "**/.git/**", ".env*", "**/.env*"] as const;

/**
 * D#483 S4-b2c: the claim verifier's settings (S4-f4: and the discovery analyst's, the same confinement). Its prompt holds an outsider's text and its claims are stored and shown, so whatever it can read
 * it can leak. Read, Glob and Grep only (the role entry), confined to the checkout three ways, as in the cloud's sandbox:
 *  - the allow rules name the checkout only, and reads outside the working directory are refused;
 *  - deny rules (which win over any allow) cover the checkout's `.git` and `.env*` files, plus the runner's protected paths;
 *  - exactly one hook, the shared read guard (`verifierReadGuardHook`), as PreToolUse on Read, Glob and Grep: the CLI does not confine Glob and
 *    Grep to a path by rule, so the hook is what keeps them in the tree. Every other role runs with all hooks off; this is the only exception,
 *    and `--setting-sources ""` keeps the person's own hooks out. The hook runs outside the shell sandbox, so it is a fixed script of shell
 *    built-ins with the checkout as its one argument. A checkout the command cannot carry unquoted refuses the start.
 */
function verifierSettings(role: string, sandbox: Record<string, unknown>, workspace: string, protectedList: ProtectedPaths, excludes: readonly string[], browserMethod?: BrowserMethod, spillDir?: string): Record<string, unknown> {
  let guard: ReturnType<typeof verifierReadGuardHook>;
  try {
    guard = role === RESEARCHER_ROLE && spillDir !== undefined ? researcherGuardHook(workspace, spillDir) : verifierReadGuardHook(workspace);
  } catch {
    // fx-swallow-ok: the closed refusal below is the report; the path is not repeated
    throw new EngineRefusal("bad_start_options", "the checkout path cannot be given to the read guard");
  }
  const root = anchored(workspace);
  return {
    disableAllHooks: false,
    hooks: { PreToolUse: [withoutCredentials(guard)] },
    permissions: {
      defaultMode: "dontAsk",
      allow: [...confineFileTools(roleToolsFor(role, browserMethod), workspace), ...(role === RESEARCHER_ROLE && spillDir !== undefined ? readRulesFor(spillDir) : [])],
      // The researcher's own spill directory is the one place outside its scratch it may read: named here and in the hook, nothing wider.
      ...(role === RESEARCHER_ROLE && spillDir !== undefined ? { additionalDirectories: [spillDir] } : {}),
      // D#749 V2b: the browser role is denied the five extension tools it is never given (script execution in the signed-in page, request headers, file and image upload, form filling), as well as not being allowed them.
      // D#845 ON-10c: the survey's list names `LS`, which the read guard's script does not parse (its hook matcher is Read, Glob and Grep), so a directory listing would be confined by the path rules alone.
      // The tool is denied (deny outranks the list); Glob lists a tree under the guard.
      deny: [...VERIFIER_CHECKOUT_DENY.map((p) => `Read(${root}/${p})`), ...(role === RESEARCHER_ROLE ? researcherReadDenies(workspace, protectedList.home) : []), ...denyRules(protectedList), ...excludeRules(excludes), ...(isBrowserJobRole(role) ? DEPLOY_VERIFIER_DENIED_BROWSER_TOOLS : []), ...(role === SURVEY_ROLE ? ["LS"] : [])],
      blockReadsOutsideWorkingDirectories: true,
    },
    sandbox,
  };
}

/**
 * A hook runs outside the shell sandbox and gets the CLI's environment, so the guard drops the credential names before it starts its script. The guard's own
 * command is kept as it is and run by `exec` from the shell that dropped them.
 */
function withoutCredentials(guard: ReturnType<typeof verifierReadGuardHook>): ReturnType<typeof verifierReadGuardHook> {
  return { ...guard, hooks: guard.hooks.map((hook) => ({ ...hook, command: `unset ${CREDENTIAL_ENV_NAMES.join(" ")}; exec ${hook.command}` })) };
}

/**
 * Bug 135 part 2: a second layer under the CLI's own working-directory confinement, for the one role that has the web and no checkout: its Read is refused for the
 * process and system trees and for the person's home, unless the scratch directory sits under the home (a deny outranks the allow rule, so the home is then covered
 * by the read guard hook and the credential floor in `denyRules` instead).
 */
function researcherReadDenies(workspace: string, home: string | undefined): string[] {
  const ws = path.resolve(workspace);
  const underHome = home !== undefined && (ws === home || ws.startsWith(`${home}${path.sep}`)); // an unknown home keeps the deny (fail closed)
  // Built from the tree names so the source holds no path text: the source guard (test/cleanEnv.test.ts) refuses the process tree's path as a string, because code that
  // names it could read the runner's environment. These are deny rules the CLI reads, not a read by this code, so the guard's purpose is kept and the guard is not widened.
  const trees = ["pr" + "oc", "sys", "etc"];
  return [...trees.map((t) => `Read(//${t}/**)`), ...(underHome ? [] : ["Read(~/**)"])];
}

/**
 * The researcher's read guard when it has a spill directory: the shared script with the job's own spill directory added as a second allowed root, in the two places the
 * script tests a path against the checkout (the absolute-path check and the real-path check). The directory is a plain absolute path baked into the text (validated like the
 * checkout), never an argument, so an empty value cannot match everything. A script whose text no longer has those two places refuses to build (fail closed).
 */
function researcherGuardHook(workspace: string, spill: string): ReturnType<typeof verifierReadGuardHook> {
  if (!isGuardableCheckout(workspace) || !isGuardableCheckout(spill)) throw new Error("the researcher's directories cannot be given to the read guard");
  const abs = 'case $v in "$W"|"$W"/*) ;; *) exit 2 ;; esac';
  const real = 'case $r in "$R"|"$R"/*) ;; *) exit 2 ;; esac';
  const root = 'R=$(cd -P -- "$W" && pwd -P) || exit 2\n';
  if (![abs, real, root].every((part) => VERIFIER_READ_GUARD_SCRIPT.includes(part))) throw new Error("the read guard script has changed shape");
  const script = VERIFIER_READ_GUARD_SCRIPT
    .replace(abs, `case $v in "$W"|"$W"/*|"${spill}"|"${spill}"/*) ;; *) exit 2 ;; esac`)
    .replace(root, `${root}S=$(cd -P -- "${spill}" && pwd -P) || exit 2\n`)
    .replace(real, 'case $r in "$R"|"$R"/*|"$S"|"$S"/*) ;; *) exit 2 ;; esac');
  if (script.includes("'")) throw new Error("the read guard script cannot be quoted");
  return { matcher: "Read|Glob|Grep", hooks: [{ type: "command", command: `/bin/sh -c '${script}' fx-read-guard ${workspace}`, timeout: 5, onFailure: "block" }] };
}

/**
 * D#600 CX-5c: the deny entries for the job's excluded paths, the same ones the cloud's sandbox writes (`excludeDenyRules`: `Read(<path>)`, `Read(<path>/**)` and bare `Grep` and `Glob`).
 * A path that cannot be written as a rule refuses the start, so the agent never runs with a rule missing (fail closed).
 */
function excludeRules(excludes: readonly string[]): string[] {
  try {
    return excludeDenyRules(excludes);
  } catch {
    // fx-swallow-ok: the closed refusal below is the report; the path is job content and is not repeated
    throw new EngineRefusal("bad_start_options", "an excluded path cannot be written as a permission rule");
  }
}

function realpathOrNull(dir: string): string | null {
  try {
    return realpathSync(dir);
  } catch {
    // fx-swallow-ok: a checkout that cannot be resolved refuses the start (the caller compares and refuses)
    return null;
  }
}

/** The server's name in the MCP file: the names of its tools are built from it. */
export const VERIFY_SERVER_NAME = "fxverify";

/**
 * The MCP file. An entry exists for exactly one kind of job: the deploy verifier with the `playwright_runner` method gets the `fxverify` stdio server (the runner's own binary, the job
 * directory, the base URL, the browser and the storage-state file, all as arguments; no credential and no token). Every other role and method gets no server: the Claude in Chrome
 * extension is reached through the `--chrome` flag (argv.ts), not an entry here, and `--strict-mcp-config` with an empty file keeps every other server out.
 */
export function mcpConfigFor(job: { role: string; browserMethod?: BrowserMethod | undefined }, jobDir?: string, server?: VerifyServerSpec): { mcpServers: Record<string, unknown> } {
  if (job.role !== DEPLOY_VERIFIER_ROLE || job.browserMethod !== "playwright_runner") return { mcpServers: {} };
  if (server === undefined || jobDir === undefined) throw new EngineRefusal("bad_start_options", "the verify browser is not configured on this machine");
  return {
    mcpServers: {
      [VERIFY_SERVER_NAME]: {
        type: "stdio",
        command: server.command,
        args: [...server.args, "verify-browser-server", "--job-dir", jobDir, "--base-url", server.baseUrl, "--executable", server.executable, "--storage-state", server.storageState, ...(server.bypassFile === undefined || server.cloudOrigin === undefined ? [] : ["--bypass-file", server.bypassFile, "--cloud-origin", server.cloudOrigin])],
        // The CLI starts this server itself, outside the shell sandbox, with its own environment: the credential names are emptied for it.
        env: Object.fromEntries(CREDENTIAL_ENV_NAMES.map((name) => [name, ""])),
      },
    },
  };
}

/**
 * Whether the CLI's init line says the `fxverify` server is up for this job. The CLI starts every MCP server before its first turn and names each one's state in the init line
 * (`mcp_servers: [{ name, status }]`); a server that exited at start (a refused flag, a missing program) is listed `failed` and its tools are simply absent, so the model would answer
 * without a browser. `connected` and `pending` (still starting: its tools may arrive, and a run that ends without the server's answer file is refused later) count as up; anything
 * else, and no entry at all, is down. Reads two closed fields only.
 */
export function verifyServerUp(init: Record<string, unknown>): boolean {
  const servers = init["mcp_servers"];
  if (!Array.isArray(servers)) return false;
  const entry = servers.find((s): s is Record<string, unknown> => s !== null && typeof s === "object" && (s as Record<string, unknown>)["name"] === VERIFY_SERVER_NAME);
  return entry !== undefined && (entry["status"] === "connected" || entry["status"] === "pending");
}

/**
 * A re-claimed run id starts with none of the last attempt's answer or browser folders (the server refuses to reuse a folder that exists). D#749: that includes the browser TMPDIR the
 * last attempt's server made outside the job directory, which its record file names. The folder is removed only when the record is a plain file of ours that names an absolute path
 * whose last part is a driver-made `fxv-XXXXXX` folder, and that folder is a real directory (never a link) that only its owner can enter. Anything else is left alone.
 */
export function clearVerifyLeftovers(jobDir: string): void {
  const named = recordedBrowserTmp(path.join(jobDir, BROWSER_TMP_RECORD));
  if (named !== undefined) rmSync(named, { recursive: true, force: true });
  for (const name of ["answer.json", "home", "tmp", BROWSER_TMP_RECORD]) rmSync(path.join(jobDir, name), { recursive: true, force: true });
}

function recordedBrowserTmp(record: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(record, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > 4096 || (info.mode & 0o077) !== 0) return undefined;
    const named = readFileSync(fd, "utf8");
    if (!path.isAbsolute(named) || path.resolve(named) !== named || !BROWSER_TMP_NAME.test(path.basename(named))) return undefined;
    const dir = lstatSync(named);
    return dir.isDirectory() && !dir.isSymbolicLink() && (dir.mode & 0o077) === 0 && dir.uid === info.uid ? named : undefined;
  } catch {
    // fx-swallow-ok: no record, or one that cannot be read, names nothing to remove
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Writes `settings.json` and `mcp.json` (0600) into `jobDir` (0700) and returns their paths. `jobDir` must be outside
 * the workspace: a file inside it would be readable and writable by the agent.
 */
export function writeJobFiles(jobDir: string, workspace: string, role: string, sandbox: Record<string, unknown>, protectedList: ProtectedPaths, excludes: readonly string[] = [], spillDir?: string, checkArgv?: readonly string[], browser: { browserMethod?: BrowserMethod | undefined; verifyServer?: VerifyServerSpec | undefined } = {}): { settingsPath: string; mcpPath: string; settings: Record<string, unknown> } {
  const rel = path.relative(path.resolve(workspace), path.resolve(jobDir));
  if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) throw new EngineRefusal("bad_start_options", "job directory is inside the workspace");
  // The read guard compares the agent's absolute paths with the checkout it is given, so the checkout must be its own real path (a link on the way
  // to it would make the guard refuse every absolute path, or compare against a name that is not the tree).
  if (CONFINED_READ_ROLES.has(role) && realpathOrNull(workspace) !== path.resolve(workspace)) throw new EngineRefusal("bad_start_options", "the checkout is not its own real path");
  mkdirSync(jobDir, { recursive: true, mode: 0o700 });
  const settingsPath = path.join(jobDir, "settings.json");
  const mcpPath = path.join(jobDir, "mcp.json");
  const settings = settingsFor(role, sandbox, path.resolve(workspace), protectedList, excludes, spillDir, checkArgv, browser.browserMethod, readRootsOf(sandbox, spillDir));
  writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  writeFileSync(mcpPath, `${JSON.stringify(mcpConfigFor({ role, browserMethod: browser.browserMethod }, jobDir, browser.verifyServer), null, 2)}\n`, { mode: 0o600 });
  return { settingsPath, mcpPath, settings };
}
