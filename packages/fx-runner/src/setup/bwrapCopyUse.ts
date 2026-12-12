/**
 * D#587, standard tier on Ubuntu 24.04+ (PR 3 of 4): which bubblewrap the standard tier's two levels start. One answer for both levels, so the outer and the inner level can never be two different programs.
 *
 * The runner's own copy (`bwrapCopy.ts`) when it is installed AND believed: the install record is a root-owned file that parses, and the copy passes every check (`verifyCopy`: root-owned, exactly rwxr-xr-x, safe
 * directories above it, not a link, its content is what install wrote) and is still the system's current bubblewrap (`chooseNestedProbeBwrap`). Once it is chosen, the system program is not started at all.
 * Anything else, a missing, tampered, wrong-owner or stale copy, answers "no copy": the tier then runs the system bubblewrap as it always did, and on a host where AppArmor refuses the nested level
 * the nested test reports `apparmor_bwrap_profile` (the honest refusal). The copy is never started on a guess, and nothing here loosens the trusted-tool rule that found the system program.
 *
 * Whether the copy's profile is loaded is not read here: the kernel's list needs root. The nested test answers it by running the nested level through the copy.
 */
import { findTrustedBwrap } from "../sandbox/trustedBwrap.js";
import { trustIo } from "../sandbox/jobLimits.js";
import type { SandboxHost } from "../sandbox/probe.js";
import { chooseNestedProbeBwrap, readRecord } from "./bwrapCopyApply.js";
import { copyRefusalSentence, verifyCopy } from "./bwrapCopy.js";

/** Where the copy stands, for the sentence a person reads: not there, in use, or there and not used (with the reason). */
export type CopyUse = { state: "absent" } | { state: "used" } | { state: "not_used"; why: string };

export interface StandardBwrapChoice {
  /** The program both levels start: the copy's path, or undefined to leave the system program as `sandboxLaunch` finds it. */
  program: string | undefined;
  use: CopyUse;
}

const NONE: StandardBwrapChoice = { program: undefined, use: { state: "absent" } };

/** Pure given the host's file questions. Needs `host.copyIo` (the real entry point sets it); without it there is no copy to believe. Never throws. */
export function chooseStandardBwrap(host: Pick<SandboxHost, "readText" | "copyIo" | "testOnlyTrust">, searchPath: string): StandardBwrapChoice {
  const io = host.copyIo;
  if (io === undefined) return NONE;
  const rec = readRecord(io, host.readText);
  if (rec.state === "absent") return NONE;
  if (rec.state === "untrusted") return { program: undefined, use: { state: "not_used", why: "the install record is not owned by root or is not readable" } };
  const checked = verifyCopy(io, rec.record.copySha256);
  if (!checked.ok) return { program: undefined, use: { state: "not_used", why: copyRefusalSentence(checked.why) } };
  const system = findTrustedBwrap(searchPath, trustIo(host.testOnlyTrust ?? {}));
  if (!system.ok) return { program: undefined, use: { state: "not_used", why: system.missing ? "the system bubblewrap it was copied from is not found" : "the system bubblewrap it was copied from is not a trusted tool (not owned by root, or in a place others can change)" } };
  const picked = chooseNestedProbeBwrap({ io, readText: host.readText, system: system.bwrap, systemSha256: io.sha256(system.bwrap) });
  if (picked.copy) return { program: picked.bwrap, use: { state: "used" } };
  return { program: undefined, use: { state: "not_used", why: picked.stale ? "the system bubblewrap has changed since the copy was made" : "the copy does not match its install record" } };
}
