/**
 * D#587, standard tier on Ubuntu 24.04+ (PR 2 of 4): runs the plans of `bwrapCopy.ts` with sudo. Nothing here touches the machine itself: every fact, the process start and the question to the
 * person come in through `BwrapCopyHost`, so a fake host can run the whole of setup and uninstall.
 *
 * Install: read the facts, plan (`planInstall`), say what will run, ask once, then run each planned step as root IN ORDER and stop at the first failure (a failed step is named; later steps never run). After
 * the last step the copy is verified again (its hash) and the nested test is run. The record of what install made is written by two more root steps, so it is owned by root; a record that is not a root-owned
 * regular file in a safe directory is not believed. Uninstall: the plan from the record, run the same way, with the record's own removal before the directories go.
 *
 * Without sudo (none trusted on this machine, or the person says no) NO root step runs, and the reason printed names no path.
 */
import { copyRefusalSentence, COPY_DIR, COPY_PATH, findPlanTools, findSourceBwrap, observe, planInstall, planUninstall, probeBwrapCopy, verifyCopy, type CopyIo, type CopyProbeRun, type InstallRecord, type Plan, type PlanStep } from "./bwrapCopy.js";
import { findTools } from "../daemon/nixShell.js";
import type { RestrictedVerdict } from "./usernsDetect.js";
import { APPARMOR_BWRAP_PROFILE, APPARMOR_BWRAP_SENTENCE } from "../sandbox/sandboxFix.js";
import { resolveTrustedToolAmong, type CloserPythonIo } from "../sandbox/serviceSandbox.js";

/** Where install's record is kept: inside the runner's own directory, written by root, so it goes away with it. */
export const RECORD_PATH = `${COPY_DIR}/install-record.json`;

/** What the apply code needs of the machine. The real one is made in `bin/fx-runner.mjs`. */
export interface BwrapCopyHost {
  searchPath: string;
  trust: CloserPythonIo;
  io: CopyIo;
  readText(target: string): string | undefined;
  /** The kernel's list of loaded profile names, or undefined when it cannot be read (it needs root). */
  loadedProfiles(): readonly string[] | undefined;
  /** Whether AppArmor's refusal of a NESTED bubblewrap is what stops the standard tier here (see `bwrapCopyRestricted`); `reason` says why it could not be told. */
  restricted(): Promise<RestrictedVerdict>;
  /** Whether anybody can be asked (a terminal is attached). Absent: yes. */
  canAsk?(): boolean;
  /** The one question to the person; false when declined. */
  confirm(question: string): Promise<boolean>;
  /** Runs one program with its arguments (no shell) and the standard input, in the foreground so sudo can ask for a password. The exit code; null when it could not be started. */
  run(argv: readonly string[], stdin?: string): Promise<number | null>;
  probe: CopyProbeRun;
}

export type ApplyOutcome = "installed" | "removed" | "already" | "nothing" | "unavailable" | "declined" | "no_terminal" | "refused" | "failed" | "blocked";

/** The sentences. None names a path. */
export const NO_SUDO_REASON = "administrator rights (sudo) are not available on this machine, so nothing was installed";
export const DECLINED_REASON = "you answered no, so nothing was installed";
export const NO_TERMINAL_REASON = "there was no terminal to ask on, so nothing was installed; run `fx-runner sandbox-copy install` from a terminal";
/** Shown before the question: what the person agrees to besides the files. No path. */
export const TRADEOFF_LINE = "Trade-off: afterwards any local user or program can create user namespaces by running the runner's bubblewrap copy (its AppArmor profile is unconfined and allows user namespaces). Ubuntu's restriction stays in place for every other program.";

/** Why the standard tier cannot start here when nothing is installed: the one cause (AppArmor's restriction) and the copy's own "not there" sentence. */
export const noCopyHere = (because: string): string => `The standard tier cannot start on this machine: AppArmor restricts nested sandboxes, and ${copyRefusalSentence("missing")}. Installing it needs administrator rights, and ${because}.`;
/** The closed word and its sentence the tier's refusal and `doctor` use, printed after every "nothing was installed" so the person sees the same words in setup, in doctor and on the Team page. */
export const REFUSAL_WORD_LINE = `${APPARMOR_BWRAP_PROFILE}: ${APPARMOR_BWRAP_SENTENCE}`;

const RECORD_KEYS = ["createdParent", "createdDir", "createdCopy", "createdProfile"] as const;
const SHA = /^[0-9a-f]{64}$/;

export type RecordRead = { state: "absent" } | { state: "untrusted" } | { state: "ok"; record: InstallRecord };

/** The record install wrote. Believed only when it is a regular file owned by root (user and group), not writable by others, with every directory above it safe, and well formed: otherwise it is ignored. */
export function readRecord(io: CopyIo, readText: (target: string) => string | undefined): RecordRead {
  const facts = io.lstat(RECORD_PATH);
  if (facts === undefined) return { state: "absent" };
  if (facts.kind !== "file" || facts.uid !== 0 || facts.gid !== 0 || facts.mode !== 0o644) return { state: "untrusted" };
  if (!observe(io, () => undefined, undefined).dirsSafe) return { state: "untrusted" };
  const text = readText(RECORD_PATH);
  if (text === undefined) return { state: "untrusted" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // fx-swallow-ok: a record that does not parse is "not believed", and the caller says so
    return { state: "untrusted" };
  }
  const o = parsed as Record<string, unknown> | null;
  if (typeof o !== "object" || o === null || typeof o.copySha256 !== "string" || !SHA.test(o.copySha256) || RECORD_KEYS.some((k) => typeof o[k] !== "boolean")) return { state: "untrusted" };
  return { state: "ok", record: { createdParent: o.createdParent as boolean, createdDir: o.createdDir as boolean, createdCopy: o.createdCopy as boolean, createdProfile: o.createdProfile as boolean, copySha256: o.copySha256 } };
}

/** The two root steps that write the record with the right owner and mode before any text is in it. */
function recordSteps(tools: { install: string; tee: string }, record: InstallRecord): PlanStep[] {
  return [
    { argv: [tools.install, "-m", "0644", "-o", "root", "-g", "root", "--", "/dev/null", RECORD_PATH], why: "create the install record file, owned by root" },
    { argv: [tools.tee, "--", RECORD_PATH], stdin: `${JSON.stringify(record)}\n`, why: "write the install record" },
  ];
}

/**
 * Which bubblewrap the nested probe starts. The runner's copy, only when it is recorded, passes every check (`verifyCopy`: owner, mode, directories, no link, hash of what install wrote) AND is still
 * the system's current bubblewrap (a copy of a bubblewrap that has since been upgraded is stale and not used). Anything else: the system one, as before. `systemSha256` is the hash of that one.
 * (`setup/bwrapCopyUse.ts` calls this for the standard tier's two levels and for `doctor`'s nested test.)
 */
export function chooseNestedProbeBwrap(i: { io: CopyIo; readText: (t: string) => string | undefined; system: string; systemSha256: string | undefined }): { bwrap: string; copy: boolean; stale: boolean } {
  const rec = readRecord(i.io, i.readText);
  if (rec.state !== "ok") return { bwrap: i.system, copy: false, stale: false };
  if (!verifyCopy(i.io, rec.record.copySha256).ok) return { bwrap: i.system, copy: false, stale: false };
  if (i.systemSha256 === undefined || i.systemSha256 !== rec.record.copySha256) return { bwrap: i.system, copy: false, stale: i.systemSha256 !== undefined };
  return { bwrap: COPY_PATH, copy: true, stale: false };
}

interface Prepared {
  sudo: string | undefined;
  tools: Parameters<typeof planInstall>[0]["tools"];
  source: string;
  sourceSha256: string;
  prior: RecordRead;
}

function prepare(host: BwrapCopyHost, out: (line: string) => void, wantSource: boolean): Prepared | undefined {
  const tools = findPlanTools(host.searchPath, host.trust);
  if (!tools.ok) {
    out(`The runner's bubblewrap copy was not changed: ${tools.reason}`);
    return undefined;
  }
  let source = "";
  let sourceSha256 = "";
  if (wantSource) {
    const found = findSourceBwrap(host.searchPath, host.trust);
    if (!found.ok) {
      out(`The runner's bubblewrap copy was not installed: ${found.reason}`);
      return undefined;
    }
    const sha = host.io.sha256(found.source);
    if (sha === undefined) {
      out("The runner's bubblewrap copy was not installed: the system bubblewrap could not be read");
      return undefined;
    }
    source = found.source;
    sourceSha256 = sha;
  }
  const sudo = resolveTrustedToolAmong("sudo", findTools("sudo", host.searchPath), host.trust);
  return { sudo: sudo.ok ? sudo.tool : undefined, tools: tools.tools, source, sourceSha256, prior: readRecord(host.io, host.readText) };
}

/** Prints what will run, asks once, then runs each step in order as root and stops at the first failure. */
async function runSteps(host: BwrapCopyHost, sudo: string, steps: readonly PlanStep[], intro: string, out: (line: string) => void, tradeoff?: string): Promise<"ran" | "declined" | "no_terminal" | "failed"> {
  if (host.canAsk?.() === false) return "no_terminal";
  out(intro);
  for (const step of steps) out(`  - ${step.why}`);
  if (tradeoff !== undefined) out(tradeoff);
  if (!(await host.confirm("Run these steps with sudo now? [y/N] "))) return "declined";
  for (const step of steps) {
    const code = await host.run([sudo, "--", ...step.argv], step.stdin);
    if (code !== 0 && step.tolerateFailure !== true) {
      out(`Stopped: the step to ${step.why} failed${code === null ? " (it could not be started)" : ` (exit ${code})`}. The steps after it were not run. Nothing was rolled back; running the same command again is safe.`);
      return "failed";
    }
  }
  return "ran";
}

const observeNow = (host: BwrapCopyHost) => observe(host.io, host.readText, host.loadedProfiles());

/** Install, or refresh a stale copy. Returns what happened; every line goes to `out`. */
export async function installBwrapCopy(host: BwrapCopyHost, out: (line: string) => void): Promise<ApplyOutcome> {
  const prep = prepare(host, out, true);
  if (prep === undefined) return "refused";
  if (prep.prior.state === "untrusted") {
    out("The runner's bubblewrap copy was not installed: its install record is not owned by root or is not readable, so it is not trusted");
    return "refused";
  }
  const plan: Plan = planInstall({ tools: prep.tools, source: prep.source, sourceSha256: prep.sourceSha256, observed: observeNow(host), prior: prep.prior.state === "ok" ? prep.prior.record : undefined });
  if (!plan.ok) {
    out(`The runner's bubblewrap copy was not installed: ${plan.reason}`);
    return "refused";
  }
  if (plan.steps.length === 0) {
    out("The runner's bubblewrap copy and its AppArmor profile are already in place.");
    return "already";
  }
  if (prep.sudo === undefined) {
    out(noCopyHere(NO_SUDO_REASON));
    out(REFUSAL_WORD_LINE);
    return "unavailable";
  }
  const steps = [...plan.steps, ...recordSteps(prep.tools, plan.record)];
  const ran = await runSteps(host, prep.sudo, steps, "Setup will install the runner's own copy of bubblewrap and an AppArmor profile for that copy. Ubuntu's profile for the system bubblewrap is not changed. These run as root, in this order:", out, TRADEOFF_LINE);
  if (ran === "no_terminal") {
    out(noCopyHere(NO_TERMINAL_REASON));
    out(REFUSAL_WORD_LINE);
    return "no_terminal";
  }
  if (ran === "declined") {
    out(noCopyHere(DECLINED_REASON));
    out(REFUSAL_WORD_LINE);
    return "declined";
  }
  if (ran === "failed") return "failed";
  const checked = verifyCopy(host.io, plan.record.copySha256);
  if (!checked.ok) {
    out(`The runner's bubblewrap copy was installed but did not pass its check afterwards: ${copyRefusalSentence(checked.why)}. It is not used.`);
    return "failed";
  }
  const verdict = await probeBwrapCopy((argv, ms) => host.probe(argv, ms));
  if (verdict.kind === "blocked") {
    out("The runner's bubblewrap copy was installed and checked, but AppArmor still refused a nested sandbox when it was tried; the profile may not be loaded.");
    return "blocked";
  }
  out("Installed the runner's bubblewrap copy and its AppArmor profile.");
  return "installed";
}

/** Takes out what install made, from its record. */
export async function uninstallBwrapCopy(host: BwrapCopyHost, out: (line: string) => void): Promise<ApplyOutcome> {
  const prep = prepare(host, out, false);
  if (prep === undefined) return "refused";
  if (prep.prior.state === "absent") {
    out("Nothing to remove: this tool did not install a bubblewrap copy here.");
    return "nothing";
  }
  if (prep.prior.state === "untrusted") {
    out("Nothing was removed: the install record is not owned by root or is not readable, so it is not trusted");
    return "refused";
  }
  const plan = planUninstall({ tools: prep.tools, observed: observeNow(host), record: prep.prior.record });
  if (!plan.ok) {
    out(`Nothing was removed: ${plan.reason}`);
    return "refused";
  }
  const at = plan.steps.findIndex((s) => s.argv[0] === prep.tools.rmdir);
  const removeRecord: PlanStep = { argv: [prep.tools.rm, "-f", "--", RECORD_PATH], why: "remove the install record" };
  const steps = [...plan.steps.slice(0, at === -1 ? plan.steps.length : at), removeRecord, ...(at === -1 ? [] : plan.steps.slice(at))];
  if (prep.sudo === undefined) {
    out(`Nothing was removed: ${NO_SUDO_REASON.replace(", so nothing was installed", "")}.`);
    return "unavailable";
  }
  const ran = await runSteps(host, prep.sudo, steps, "These run as root, in this order, and take out only what the install made:", out);
  if (ran === "no_terminal") {
    out("Nothing was removed: there was no terminal to ask on; run `fx-runner sandbox-copy uninstall` from a terminal.");
    return "no_terminal";
  }
  if (ran === "declined") {
    out("Nothing was removed: you answered no.");
    return "declined";
  }
  if (ran === "failed") return "failed";
  out("Removed the runner's bubblewrap copy and its AppArmor profile.");
  return "removed";
}
