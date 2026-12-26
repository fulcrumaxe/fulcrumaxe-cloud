/**
 * D#587 (12-11): why the standard tier's sandbox cannot start on a stock Ubuntu 24.04 or later, said as one closed word instead of `holder_failed`.
 *
 * The standard tier is two bubblewraps: an outer one (the forwarder and the supervisor) and an inner one that loads the seccomp filter and a pid namespace of its own
 * (`--seccomp 3 --unshare-pid --dev-bind / / --proc /proc`, `setup/hostGuest.ts`). Ubuntu ships the AppArmor profile `/etc/apparmor.d/bwrap-userns-restrict`, attached to
 * `/usr/bin/bwrap`: it lets the bubblewrap it names make a user namespace, and stacks every descendant under `unpriv_bwrap`, which denies capabilities. The outer
 * bubblewrap works; the inner one, a descendant, is refused and prints "No permissions to create a new namespace" (exit 1). `kernel.apparmor_restrict_unprivileged_userns=0`
 * does not help: the profile is attached to the program, not to the switch.
 *
 * This file runs the nested layer once (outer bubblewrap running the inner one with a trivial command) and classifies what it said. It starts no process itself: the caller
 * brings `run` (the runner's own process start) and the sandbox rules of the outer level. Nothing here throws for what the machine does.
 */
import path from "node:path";
import { printable } from "../commands/logs.js";
import { cleanEnv } from "../job/cleanEnv.js";
import { probeSettings, sandboxLaunch, type MachineFacts, type SandboxHost, type SandboxLaunch, type SandboxProbeInput } from "./probe.js";
import { APPARMOR_BWRAP_PROFILE, APPARMOR_BWRAP_SENTENCE, APPARMOR_LOADED_PATH, loadedProfileNames, UBUNTU_PROFILE_PATH } from "./sandboxFix.js";
import { chooseStandardBwrap, type CopyUse } from "../setup/bwrapCopyUse.js";
import { mountSentence, runWithMountRetry } from "./mountRetry.js";

/** The one closed word and its plain sentence are defined in `sandboxFix.ts` (the setup code reads them too, and this file must not be imported from there); they are re-exported here, where the tier and `doctor` have always read them. */
export { APPARMOR_BWRAP_PROFILE, APPARMOR_BWRAP_SENTENCE };

/** What bubblewrap prints when it is refused a namespace; the only failure of the nested layer that is blamed on the profile. Captured from bubblewrap 0.11.1 on Ubuntu 26.04 (`test/fixtures/bwrap-0.11.1-nested-denied.stderr.txt`): once on the hosted ubuntu-26.04 runner, once on a Hetzner box with the stock profile loaded for a copy of bwrap. */
export const NAMESPACE_REFUSED = /No permissions to create a new namespace/i;

/** The inner level's arguments as the tier gives them (`wrapper` in `setup/hostGuest.ts`), without the seccomp filter: the filter is loaded after the namespaces are made, so it cannot change this answer, and a probe that needs no descriptor feed runs through every process start. */
export const NESTED_INNER_ARGS = ["--die-with-parent", "--new-session", "--unshare-pid", "--dev-bind", "/", "/", "--proc", "/proc"] as const;

const PROBE_TIMEOUT_MS = 10_000;
const DETAIL_MAX = 160;

/** The profile names Ubuntu's file defines, as the kernel's list prints them: `bwrap`, `unpriv_bwrap` and a stack of the two. A profile of another program that merely has "bwrap" in its name (`:glycin:bwrap`) is not it. */
export function isBwrapStackProfile(name: string): boolean {
  return name === "bwrap" || name === "unpriv_bwrap" || name.startsWith("bwrap//") || name.endsWith("//&unpriv_bwrap");
}

export type NestedVerdict =
  /** The nested layer ran. */
  | { kind: "ok" }
  /** The nested layer was refused a namespace and the machine says why: the profile. `confirmed` is true when the kernel's loaded-profile list names it, false when that list could not be read (it needs root) and Ubuntu's profile file is on disk. */
  | { kind: "blocked"; confirmed: boolean; detail: string }
  /** Anything else: not run, timed out, or failed for a reason this probe does not name. The caller does nothing different from before. */
  | { kind: "unknown"; detail: string };

/** Pure: what the nested layer's output and the machine's AppArmor facts say. `loaded` is undefined when the kernel's list could not be read. */
export function classifyNested(i: { code: number | null; output: string; loaded: string[] | undefined; ubuntuProfileFile: boolean }): NestedVerdict {
  if (i.code === 0) return { kind: "ok" };
  if (i.code === null || !NAMESPACE_REFUSED.test(i.output)) return { kind: "unknown", detail: firstLine(i.output) || "the nested test command failed with no message" };
  if (i.loaded !== undefined) return i.loaded.some(isBwrapStackProfile) ? { kind: "blocked", confirmed: true, detail: APPARMOR_BWRAP_SENTENCE } : { kind: "unknown", detail: "the nested layer was refused a namespace, and no bubblewrap profile is loaded" };
  return i.ubuntuProfileFile ? { kind: "blocked", confirmed: false, detail: APPARMOR_BWRAP_SENTENCE } : { kind: "unknown", detail: "the nested layer was refused a namespace and the kernel's profile list could not be read" };
}

function firstLine(text: string): string {
  return text.split(/[\r\n\u2028\u2029]/).map((part) => printable(part, DETAIL_MAX).trim()).find((part) => part !== "") ?? "";
}

export type NestedRun = (command: string, args: readonly string[], env: Record<string, string>, timeoutMs: number) => Promise<{ code: number | null; output: string; timedOut: boolean }>;

export interface NestedProbeInput {
  /** The outer sandbox's launch of this command (`sandboxLaunch` with the tier's settings); a refusal to launch is `unknown`. */
  launch: (command: readonly string[]) => SandboxLaunch;
  /** The bubblewrap program the inner level runs (the tool the outer launch resolved). */
  bwrap: string;
  searchPath: string;
  run: NestedRun;
  readText: (target: string) => string | undefined;
  isFile: (target: string) => boolean;
}

/** Runs the outer bubblewrap with the inner one inside and classifies the answer. Never throws; no network, no model request. */
export async function probeNestedBwrap(i: NestedProbeInput): Promise<NestedVerdict> {
  try {
    const launch = i.launch([i.bwrap, ...NESTED_INNER_ARGS, "--", "true"]);
    if (!launch.ok || launch.kind !== "bubblewrap") return { kind: "unknown", detail: "no bubblewrap launch for the nested test" };
    const out = await i.run(launch.tool, launch.args, { PATH: i.searchPath, LC_ALL: "C" }, PROBE_TIMEOUT_MS);
    if (out.timedOut) return { kind: "unknown", detail: "the nested test command did not finish in 10 seconds" };
    return classifyNested({ code: out.code, output: out.output, loaded: loadedProfileNames(i.readText(APPARMOR_LOADED_PATH)), ubuntuProfileFile: i.isFile(UBUNTU_PROFILE_PATH) });
  } catch {
    // fx-swallow-ok: a probe that cannot run is "not known", never a reason to blame AppArmor
    return { kind: "unknown", detail: "the nested test could not be run" };
  }
}

/** `doctor`'s nested test for the facts it has: the same outer rules as the sandbox probe (`probeSettings`), run through the sandbox host. Linux only; every other platform has one sandbox level and answers `ok`. */
export async function probeNestedMachine(facts: MachineFacts, host: SandboxHost): Promise<{ verdict: NestedVerdict; bwrapPath: string | undefined; copy: CopyUse }> {
  if (facts.platform !== "linux" || facts.home === undefined || !path.isAbsolute(facts.home)) return { verdict: { kind: "ok" }, bwrapPath: undefined, copy: { state: "absent" } };
  const binaryDir = facts.binaryPath === undefined ? path.join(facts.stateDir, "engine") : path.dirname(facts.binaryPath);
  const searchPath = facts.searchPath ?? cleanEnv({ mode: "subscription" }).PATH ?? "";
  // The same choice the standard tier makes: the runner's verified copy for both levels when it is installed, the system program otherwise.
  const standard = chooseStandardBwrap(host, searchPath);
  const input: SandboxProbeInput = { platform: facts.platform, home: facts.home, stateDir: facts.stateDir, binaryDir, xdgCacheHome: facts.xdgCacheHome, searchPath: facts.searchPath, ...(standard.program === undefined ? {} : { bwrapProgram: standard.program }) };
  const settings = probeSettings(input);
  const outer = sandboxLaunch(input, settings, searchPath, ["true"], host);
  if (!outer.ok || outer.kind !== "bubblewrap") return { verdict: { kind: "unknown", detail: "no bubblewrap launch for the nested test" }, bwrapPath: undefined, copy: standard.use };
  let gone: string | undefined;
  const verdict = await probeNestedBwrap({
    launch: (command) => sandboxLaunch(input, settings, searchPath, command, host),
    bwrap: outer.tool,
    searchPath,
    run: async (command, args, env, timeoutMs) => {
      const { outcome: out, mount } = await runWithMountRetry(args, (same) => host.run(command, same, env, timeoutMs), true);
      gone = mount;
      return { code: out.code, output: `${out.stdout}\n${out.stderr}`, timedOut: out.timedOut };
    },
    readText: (target) => host.readText(target),
    isFile: (target) => host.isFile(target),
  });
  // A mount that went away says nothing about nested sandboxes.
  return { verdict: gone === undefined ? verdict : { kind: "unknown", detail: mountSentence(gone) }, bwrapPath: outer.tool, copy: standard.use };
}
