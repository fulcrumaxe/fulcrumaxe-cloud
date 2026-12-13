/**
 * D#587 bug 21, PR4: when a standard-tier machine (no microVM) may list `engine_session_v1`, and what `doctor` says while it may not.
 *
 * A session on this tier needs three things the machine itself provides: a systemd user scope to hold the supervisor in (`scope`), the supervisor switched on so the held
 * program is the real supervisor and not the idle holder (`supervisor`; its start refuses when the sandbox cannot run it, so a machine whose bwrap fails the probe never
 * runs an unfiltered host), and the stored model token the host-side relay reads (`token`; the CLI's own login file is never used, Ruling 65 / B-6). Linux and the runner's
 * user id are the preconditions of all three. One function decides, so the hello and `doctor` cannot disagree.
 */
import { probeNestedMachine, type NestedVerdict } from "../sandbox/nestedProbe.js";
import { probeMachine, type MachineFacts, type SandboxHost } from "../sandbox/probe.js";

export type StandardSessionPart ="scope" | "supervisor" | "token";

export interface StandardSessionFacts {
  platform: NodeJS.Platform;
  uid: number | undefined;
  /** `detectScopeSupport(...).ok`: a user manager that can hold a scope. */
  scopeOk: boolean;
  /** The supervise switch (`host.engineSupervise`): on by default, off only when FX_ENGINE_SUPERVISE is `0`. */
  supervise: boolean;
  /** A model token the relay can read right now (a derived reading, never cached). */
  tokenReadable: boolean;
}

export interface StandardSessionStatus {
  armed: boolean;
  /** The parts that are missing, in a fixed order; empty when armed. A non-Linux machine or one with no user id lists all three. */
  missing: StandardSessionPart[];
}

export function standardSessionStatus(facts: StandardSessionFacts): StandardSessionStatus {
  const base = facts.platform === "linux" && facts.uid !== undefined;
  const missing: StandardSessionPart[] = [];
  if (!base || !facts.scopeOk) missing.push("scope");
  if (!base || !facts.supervise) missing.push("supervisor");
  if (!base || !facts.tokenReadable) missing.push("token");
  return { armed: missing.length === 0, missing };
}

/** The closed `doctor` code and the one fixed fix for each missing part. */
export const ENGINE_SESSION_UNSUPPORTED = "engine_session_unsupported";
export const STANDARD_SESSION_FIX: Readonly<Record<StandardSessionPart, string>> = {
  scope: "a systemd user service manager that can hold a scope (see Job limits above)",
  supervisor: "the engine supervisor switched on and a sandbox that passes the test above (it is on unless FX_ENGINE_SUPERVISE is 0)",
  token: "a stored model token: run fx-runner credentials set-vm-token (the runner notices it by itself within a few minutes; no restart is needed)",
};
/**
 * Whether the sandbox can run the supervisor: the outer sandbox probe passes AND the nested layer (the engine host runs in a second bubblewrap inside the first) is not refused. A nested layer that is "unknown" counts as usable, as `doctor` has always treated it (it warns only on a confirmed block).
 * `doctor` and the hello both apply this one rule, so on a machine whose AppArmor refuses nested bubblewrap neither lists a session.
 */
export const supervisorSandboxUsable = (outerOk: boolean, nested: NestedVerdict | undefined): boolean => outerOk && nested?.kind !== "blocked";

/** The probe the hello runs (`doctor` runs the same two probes on its printing path and applies `supervisorSandboxUsable`). A probe that cannot be run reads as not usable: fail closed. */
export async function probeSupervisorSandbox(facts: MachineFacts, host: SandboxHost): Promise<boolean> {
  try {
    const outer = await probeMachine(facts, host);
    if (!outer.ok) return false;
    return supervisorSandboxUsable(true, (await probeNestedMachine(facts, host)).verdict);
  } catch {
    // fx-swallow-ok: a probe that cannot even be set up is the answer "not usable"; `doctor` prints the real reason
    return false;
  }
}

export const standardSessionUnsupportedText =(missing: readonly StandardSessionPart[]): string =>
  `${ENGINE_SESSION_UNSUPPORTED}: this machine cannot hold a cloud engine session; missing ${missing.join(", ")}: ${missing.map((m) => STANDARD_SESSION_FIX[m]).join("; ")}`;
