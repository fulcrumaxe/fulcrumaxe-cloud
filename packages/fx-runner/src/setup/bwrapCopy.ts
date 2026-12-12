/**
 * D#587, standard tier on Ubuntu 24.04+ (PR 1 of 4): the library for a runner-owned copy of bubblewrap and the AppArmor profile that lets only that copy make nested user namespaces.
 *
 * Ubuntu's profile for `/usr/bin/bwrap` stacks everything the outer bubblewrap starts under a profile with no capabilities, so the inner sandbox level is refused. This file never touches
 * that profile. It describes a second program, a root-owned copy at a fixed path, and a profile of its own (`fx-runner-bwrap`) attached to that path alone.
 *
 * Nothing here runs a command or needs root. It makes and checks the facts (`verifyCopy`, `observe`), renders the profile, and PLANS the privileged work as a list of explicit steps (a program,
 * its arguments, and for the one file write its standard input): there is no shell, and no step contains text from the machine except the path of the bubblewrap that was found through the trusted-tool
 * rules. A later change runs a plan; a plan that cannot be made safely is a refusal with a sentence, never a partial plan.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { findTools } from "../daemon/nixShell.js";
import { resolveTrustedToolAmong, type CloserPythonIo } from "../sandbox/serviceSandbox.js";
import { apparmorProfile, DOCTOR_PROFILE_NAME, DOCTOR_PROFILE_PATH } from "../sandbox/sandboxFix.js";

/** The fixed places. Nothing is configurable: a path taken from a setting or the environment would be a path an attacker can name. */
export const COPY_PARENT_DIR = "/usr/local/libexec";
export const COPY_DIR = "/usr/local/libexec/fx-runner";
export const COPY_PATH = "/usr/local/libexec/fx-runner/bwrap";
export const COPY_PROFILE_NAME = DOCTOR_PROFILE_NAME;
export const COPY_PROFILE_PATH = DOCTOR_PROFILE_PATH;
/** Owner root, mode rwxr-xr-x: not writable by the group or by others, and not setuid (the copy makes its namespaces through the profile, not through a set-user-id bit). */
export const COPY_MODE = 0o755;

/** The profile text for the copy: unconfined plus `userns`, attached to `COPY_PATH` and to nothing else. One line per entry. */
export function renderCopyProfile(): string {
  return `${apparmorProfile(COPY_PATH, COPY_PROFILE_NAME).join("\n")}\n`;
}

export type CopyRefusal = "missing" | "symlink" | "not_file" | "owner" | "mode" | "dir_unsafe" | "unreadable" | "hash_mismatch";

const COPY_REFUSAL: Record<CopyRefusal, string> = {
  missing: "the runner's bubblewrap copy is not there",
  symlink: "the runner's bubblewrap copy is a link, not a file",
  not_file: "the runner's bubblewrap copy is not a regular file",
  owner: "the runner's bubblewrap copy is not owned by root (user and group)",
  mode: "the runner's bubblewrap copy has the wrong permissions (it must be rwxr-xr-x: no write for the group or others, no set-user-id)",
  dir_unsafe: "a directory above the runner's bubblewrap copy is a link, is not owned by root, or can be changed by other users",
  unreadable: "the runner's bubblewrap copy could not be read",
  hash_mismatch: "the runner's bubblewrap copy is not the file that was installed (its content differs)",
};
export const copyRefusalSentence = (why: CopyRefusal): string => COPY_REFUSAL[why];

export interface FileFacts {
  kind: "file" | "symlink" | "dir" | "other";
  uid: number;
  gid: number;
  /** The permission and special bits only (`mode & 0o7777`). */
  mode: number;
}

/** The two questions the checks ask the file system; `lstat` must NOT follow links. Every answer is injectable so any machine can run the tests. */
export interface CopyIo {
  lstat(target: string): FileFacts | undefined;
  /** The SHA-256 of the file's content as lower-case hex, or undefined when it cannot be read. */
  sha256(target: string): string | undefined;
}

/** The file system's answers. A path that does not exist is `undefined`; any other failure to look is also `undefined` (the checks then refuse, they never pass on a guess). */
export function fsCopyIo(): CopyIo {
  return {
    lstat: (target) => {
      let st;
      try {
        st = lstatSync(target, { throwIfNoEntry: false });
      } catch {
        // fx-swallow-ok: a path that cannot be examined is reported as absent, and every caller refuses on absent
        return undefined;
      }
      if (st === undefined) return undefined;
      const kind = st.isSymbolicLink() ? "symlink" : st.isFile() ? "file" : st.isDirectory() ? "dir" : "other";
      return { kind, uid: st.uid, gid: st.gid, mode: st.mode & 0o7777 };
    },
    sha256: (target) => {
      try {
        return createHash("sha256").update(readFileSync(target)).digest("hex");
      } catch {
        // fx-swallow-ok: unreadable content is the "unreadable" refusal in verifyCopy
        return undefined;
      }
    },
  };
}

/** Every directory from `/` down to `COPY_DIR` itself must be a real directory (not a link), owned by root, and closed to the group and others. */
function dirChain(): string[] {
  const dirs = ["/"];
  let current = "";
  for (const part of COPY_DIR.split("/").filter((p) => p !== "")) {
    current = `${current}/${part}`;
    dirs.push(current);
  }
  return dirs;
}

/** Why a directory on the way to the copy is not safe, or undefined when it is. An absent directory is "missing", not a failure of safety. */
function dirProblem(io: CopyIo, dir: string): "missing" | "dir_unsafe" | undefined {
  const facts = io.lstat(dir);
  if (facts === undefined) return "missing";
  if (facts.kind !== "dir" || facts.uid !== 0 || (facts.mode & 0o022) !== 0) return "dir_unsafe";
  return undefined;
}

/** Every check on the copy except its content: every directory above it, then the file itself (looked at without following links: a link is refused), its owner and group (root) and its permissions (exactly rwxr-xr-x). */
function copyFactsProblem(io: CopyIo): CopyRefusal | undefined {
  for (const dir of dirChain()) {
    const problem = dirProblem(io, dir);
    if (problem !== undefined) return problem;
  }
  const facts = io.lstat(COPY_PATH);
  if (facts === undefined) return "missing";
  if (facts.kind === "symlink") return "symlink";
  if (facts.kind !== "file") return "not_file";
  if (facts.uid !== 0 || facts.gid !== 0) return "owner";
  if (facts.mode !== COPY_MODE) return "mode";
  return undefined;
}

/** The checks on the copy (`copyFactsProblem`), then its content hash against `expectedSha256`. Returns the copy's hash when everything holds. */
export function verifyCopy(io: CopyIo, expectedSha256: string): { ok: true; sha256: string } | { ok: false; why: CopyRefusal } {
  const problem = copyFactsProblem(io);
  if (problem !== undefined) return { ok: false, why: problem };
  const sha = io.sha256(COPY_PATH);
  if (sha === undefined) return { ok: false, why: "unreadable" };
  if (sha !== expectedSha256) return { ok: false, why: "hash_mismatch" };
  return { ok: true, sha256: sha };
}

/** The system's bubblewrap that gets copied: found on the search path under the runner's trust rule (root-owned, closed directories, the system profile for the Nix store), never a copy a login controls. */
export function findSourceBwrap(searchPath: string, io: CloserPythonIo): { ok: true; source: string } | { ok: false; reason: string } {
  const found = resolveTrustedToolAmong("bwrap", findTools("bwrap", searchPath), io);
  return found.ok ? { ok: true, source: found.tool } : { ok: false, reason: found.reason };
}

/** The programs the plan names, each found under the same trust rule. A tool that is not trusted is a refusal; the plan never falls back to a bare name. */
export interface PlanTools {
  install: string;
  rm: string;
  rmdir: string;
  tee: string;
  apparmorParser: string;
}

export function findPlanTools(searchPath: string, io: CloserPythonIo): { ok: true; tools: PlanTools } | { ok: false; reason: string } {
  const found: Record<keyof PlanTools, string> = { install: "", rm: "", rmdir: "", tee: "", apparmorParser: "" };
  const names: Array<[keyof PlanTools, string]> = [["install", "install"], ["rm", "rm"], ["rmdir", "rmdir"], ["tee", "tee"], ["apparmorParser", "apparmor_parser"]];
  for (const [key, name] of names) {
    const tool = resolveTrustedToolAmong(name, findTools(name, searchPath), io);
    if (!tool.ok) return { ok: false, reason: tool.reason };
    found[key] = tool.tool;
  }
  return { ok: true, tools: found };
}

/** One privileged command: the program and its arguments as a list (never a shell string), the text for its standard input when it has any, and why it is there. */
export interface PlanStep {
  argv: readonly string[];
  stdin?: string;
  why: string;
  /** Only the unload of a profile whose loaded state could not be read (the kernel's list needs root): the program answers that it is not loaded, and that is fine. */
  tolerateFailure?: true;
}

/** What the plan needs to know of the machine. `observe` makes it from the file system. */
export interface Observed {
  parentExists: boolean;
  dirExists: boolean;
  /** False when any directory that EXISTS on the way (`/` down to the runner's directory) is a link, not owned by root, or writable by the group or others. Absent directories are fine: install makes them. */
  dirsSafe: boolean;
  /** `absent`; `safe` (a root-owned regular file that passes every check but may differ in content, with its hash); `unsafe` (anything else, with the reason). */
  copy: { state: "absent" } | { state: "safe"; sha256: string } | { state: "unsafe"; why: CopyRefusal };
  /** The profile file: absent, exactly the text this library renders, or something else (never written over). */
  profile: "absent" | "ours" | "other";
  /** Whether the kernel lists the profile: undefined when that list could not be read. */
  loaded: boolean | undefined;
}

/** Reads the machine's facts. `loadedProfiles` is the kernel's list as profile names, or undefined when it could not be read. */
export function observe(io: CopyIo, readText: (target: string) => string | undefined, loadedProfiles: readonly string[] | undefined): Observed {
  const dirOk = (dir: string): boolean => io.lstat(dir) !== undefined;
  let copy: Observed["copy"];
  if (io.lstat(COPY_PATH) === undefined) copy = { state: "absent" };
  else {
    const problem = copyFactsProblem(io);
    const sha = problem === undefined ? io.sha256(COPY_PATH) : undefined;
    copy = problem !== undefined ? { state: "unsafe", why: problem } : sha === undefined ? { state: "unsafe", why: "unreadable" } : { state: "safe", sha256: sha };
  }
  const text = io.lstat(COPY_PROFILE_PATH) === undefined ? undefined : readText(COPY_PROFILE_PATH);
  const profile: Observed["profile"] = io.lstat(COPY_PROFILE_PATH) === undefined ? "absent" : text === renderCopyProfile() && io.lstat(COPY_PROFILE_PATH)?.kind === "file" ? "ours" : "other";
  const dirsSafe = dirChain().every((dir) => dirProblem(io, dir) !== "dir_unsafe");
  return { parentExists: dirOk(COPY_PARENT_DIR), dirExists: dirOk(COPY_DIR), dirsSafe, copy, profile, loaded: loadedProfiles === undefined ? undefined : loadedProfiles.includes(COPY_PROFILE_NAME) };
}

/** What install made, so uninstall puts back exactly the prior state and removes nothing that was there before. Kept by the caller (a later change stores it). */
export interface InstallRecord {
  createdParent: boolean;
  createdDir: boolean;
  createdCopy: boolean;
  createdProfile: boolean;
  /** The hash of the copy install put there; uninstall removes a copy only when it still has this content. */
  copySha256: string;
}

export type Plan = { ok: true; steps: PlanStep[]; record: InstallRecord } | { ok: false; reason: string };

const ROOT_FILE = ["-o", "root", "-g", "root"] as const;

/**
 * The commands that make the copy and load the profile. Already done: no step for it (running install twice changes nothing). Refused, never overwritten: a copy that is unsafe, or is not the one a
 * previous install made; a profile file that holds other text (including the older remedy's profile for `/usr/bin/bwrap`, which uses this file name). `source` is the trusted system bubblewrap and
 * `sourceSha256` its hash. `prior` is the record of an earlier install, which allows a copy it made to be refreshed when the system bubblewrap changes.
 */
export function planInstall(i: { tools: PlanTools; source: string; sourceSha256: string; observed: Observed; prior?: InstallRecord | undefined }): Plan {
  const { tools, source, observed, prior } = i;
  if (!path.isAbsolute(source) || /[\0\n]/.test(source) || source === COPY_PATH) return { ok: false, reason: "the system bubblewrap path is not usable for a copy" };
  if (observed.profile === "other") return { ok: false, reason: `${COPY_PROFILE_PATH} already exists with other content; it is not written over (read it, and remove it only if it is yours)` };
  if (!observed.dirsSafe) return { ok: false, reason: copyRefusalSentence("dir_unsafe") };
  const steps: PlanStep[] = [];
  const record: InstallRecord = { createdParent: prior?.createdParent ?? false, createdDir: prior?.createdDir ?? false, createdCopy: prior?.createdCopy ?? false, createdProfile: prior?.createdProfile ?? false, copySha256: i.sourceSha256 };
  if (!observed.parentExists) {
    steps.push({ argv: [tools.install, "-d", "-m", "0755", ...ROOT_FILE, "--", COPY_PARENT_DIR], why: "create the directory that holds the runner's helper programs" });
    record.createdParent = true;
  }
  if (!observed.dirExists) {
    steps.push({ argv: [tools.install, "-d", "-m", "0755", ...ROOT_FILE, "--", COPY_DIR], why: "create the runner's own directory for the bubblewrap copy" });
    record.createdDir = true;
  }
  let copyStep = false;
  if (observed.copy.state === "unsafe") return { ok: false, reason: copyRefusalSentence(observed.copy.why) };
  if (observed.copy.state === "absent") {
    copyStep = true;
    record.createdCopy = true;
  } else if (observed.copy.sha256 !== i.sourceSha256) {
    if (prior === undefined || prior.copySha256 !== observed.copy.sha256) return { ok: false, reason: "a bubblewrap copy is already there that this tool did not make (its content differs); it is not replaced" };
    copyStep = true;
  } else if (prior !== undefined) record.copySha256 = i.sourceSha256;
  if (copyStep) steps.push({ argv: [tools.install, "-m", "0755", ...ROOT_FILE, "--", source, COPY_PATH], why: "copy the system bubblewrap to the runner's root-owned path" });
  if (observed.profile === "absent") {
    steps.push({ argv: [tools.install, "-m", "0644", ...ROOT_FILE, "--", "/dev/null", COPY_PROFILE_PATH], why: "create the empty profile file with its owner and mode before any text is in it" });
    steps.push({ argv: [tools.tee, "--", COPY_PROFILE_PATH], stdin: renderCopyProfile(), why: "write the profile for the copy" });
    record.createdProfile = true;
  }
  if (observed.profile === "absent" || observed.loaded !== true) steps.push({ argv: [tools.apparmorParser, "-r", "--", COPY_PROFILE_PATH], why: "load the profile into the kernel" });
  return { ok: true, steps, record };
}

/**
 * The commands that take it back out, from the record of what install made. Only what install made is removed, and only when it is still what install wrote (the profile text, the copy's hash):
 * anything else is a refusal and nothing is removed. Nothing left to remove: no steps.
 */
export function planUninstall(i: { tools: PlanTools; observed: Observed; record: InstallRecord }): Plan {
  const { tools, observed, record } = i;
  if (!observed.dirsSafe) return { ok: false, reason: copyRefusalSentence("dir_unsafe") };
  const steps: PlanStep[] = [];
  if (observed.profile === "other") return { ok: false, reason: `${COPY_PROFILE_PATH} holds other content than this tool wrote; nothing was removed` };
  if (observed.copy.state === "unsafe") return { ok: false, reason: copyRefusalSentence(observed.copy.why) };
  if (record.createdCopy && observed.copy.state === "safe" && observed.copy.sha256 !== record.copySha256) return { ok: false, reason: copyRefusalSentence("hash_mismatch") };
  if (record.createdProfile && observed.profile === "ours") {
    if (observed.loaded !== false) steps.push({ argv: [tools.apparmorParser, "-R", "--", COPY_PROFILE_PATH], why: "unload the profile from the kernel", ...(observed.loaded === undefined ? { tolerateFailure: true as const } : {}) });
    steps.push({ argv: [tools.rm, "-f", "--", COPY_PROFILE_PATH], why: "remove the profile file" });
  }
  if (record.createdCopy && observed.copy.state === "safe") steps.push({ argv: [tools.rm, "-f", "--", COPY_PATH], why: "remove the bubblewrap copy" });
  if (record.createdDir && observed.dirExists) steps.push({ argv: [tools.rmdir, "--", COPY_DIR], why: "remove the runner's directory (it fails, and says so, if anything else is in it)" });
  if (record.createdParent && observed.parentExists) steps.push({ argv: [tools.rmdir, "--", COPY_PARENT_DIR], why: "remove the helper directory this tool created" });
  return { ok: true, steps, record };
}

/** The strings the kernel's refusal of a namespace contains (bubblewrap 0.11.1 on Ubuntu 26.04). */
const NAMESPACE_REFUSED = /No permissions to create a new namespace/i;

/** The inner level's arguments, as the tier gives them (`setup/hostGuest.ts`), without the seccomp filter. */
const INNER_ARGS = ["--die-with-parent", "--new-session", "--unshare-pid", "--dev-bind", "/", "/", "--proc", "/proc"] as const;

/** The nested test for the copy: the copy as the outer level starts the copy as the inner level, with a trivial command. */
export function copyProbeArgv(): string[] {
  return nestedProbeArgv(COPY_PATH);
}

/** The same nested test for any one bubblewrap program (the setup check runs it with the system one). */
export function nestedProbeArgv(bwrap: string): string[] {
  return [bwrap, "--unshare-user", "--dev-bind", "/", "/", "--proc", "/proc", "--", bwrap, ...INNER_ARGS, "--", "true"];
}

export type CopyProbeVerdict = { kind: "ok" } | { kind: "blocked" } | { kind: "unknown"; detail: string };

/** What the nested test's exit and output say: ran, was refused a namespace (the profile is not loaded or not attached), or anything else. */
export function classifyCopyProbe(i: { code: number | null; output: string }): CopyProbeVerdict {
  if (i.code === 0) return { kind: "ok" };
  if (i.code !== null && NAMESPACE_REFUSED.test(i.output)) return { kind: "blocked" };
  return { kind: "unknown", detail: "the nested test of the runner's bubblewrap failed for a reason other than a refused namespace" };
}

export type CopyProbeRun = (argv: readonly string[], timeoutMs: number) => Promise<{ code: number | null; output: string; timedOut: boolean }>;

/** Runs the nested test through the caller's process start. Never throws; no network, no model request. */
export async function probeBwrapCopy(run: CopyProbeRun): Promise<CopyProbeVerdict> {
  try {
    const out = await run(copyProbeArgv(), 10_000);
    if (out.timedOut) return { kind: "unknown", detail: "the nested test did not finish in 10 seconds" };
    return classifyCopyProbe(out);
  } catch {
    // fx-swallow-ok: a probe that cannot run is "not known", never a reason to blame AppArmor
    return { kind: "unknown", detail: "the nested test could not be run" };
  }
}
