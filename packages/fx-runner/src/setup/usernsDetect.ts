import type { SandboxHost } from "../sandbox/probe.js";
import { findTrustedBwrap } from "../sandbox/trustedBwrap.js";
import type { CloserPythonIo } from "../sandbox/serviceSandbox.js";
import { classifyCopyProbe, nestedProbeArgv } from "./bwrapCopy.js";

/**
 * D#587 (12-08 live install, bug 8): why a VM or sandbox that cannot start is blamed on AppArmor. Ubuntu 26.04 sets `kernel.apparmor_restrict_unprivileged_userns` to 1, and a nested bubblewrap then dies with
 * `setting up uid map`. Both facts are needed (the switch is on AND a bare bubblewrap really prints that line), the same two the sandbox probe uses (`probe.ts`), so a boot that failed for any other reason is never blamed on it.
 * Reads one sysctl and runs one fixed command (`bwrap --unshare-user --ro-bind / / true`), both through the sandbox host the probe uses (the engine kit's bounded, shell-less capture): this file starts no process of its own. Never throws.
 */
export const USERNS_RESTRICTED_REASON = "apparmor_userns_restricted";
const USERNS_DENIED = /setting up uid map/i;
const PROBE_TIMEOUT_MS = 10_000;

export async function appArmorBlocksUserns(host: Pick<SandboxHost, "run" | "sysctl">, searchPath: string, io?: CloserPythonIo): Promise<boolean> {
  // The same rule as the app-backend probe: `bwrap` only from a place root alone can change. No trusted copy is "not known" (false), and the probe never starts a copy a login could have planted.
  const found = io === undefined ? findTrustedBwrap(searchPath) : findTrustedBwrap(searchPath, io);
  if (!found.ok) return false;
  const bwrap = found.bwrap;
  try {
    if ((await host.sysctl("kernel.apparmor_restrict_unprivileged_userns"))?.trim() !== "1") return false;
    const outcome = await host.run(bwrap, ["--unshare-user", "--ro-bind", "/", "/", "true"], { PATH: searchPath, LC_ALL: "C" }, PROBE_TIMEOUT_MS);
    return outcome.code !== 0 && !outcome.timedOut && USERNS_DENIED.test(outcome.stderr);
  } catch {
    // fx-swallow-ok: a probe that cannot run is "not known", never a reason to blame AppArmor
    return false;
  }
}

/** The answer of the setup check: whether the runner's own bubblewrap copy is what this machine needs, and, when it could not be told, why (a sentence with no path). */
export interface RestrictedVerdict {
  restricted: boolean;
  reason?: string;
}

const NOT_KNOWN = "AppArmor's restriction of nested sandboxes could not be checked on this machine";

/**
 * D#587: is this a host where only a NESTED bubblewrap is refused (stock Ubuntu 24.04+: the system bubblewrap's profile lets one level start, the inner level is denied)? Fixed trusted system bubblewrap,
 * never PATH. True when one level is refused with the uid-map line (as before), or when one level runs and the same program started inside itself is refused a namespace. Everything else, including a
 * probe that cannot run, is false, and an unclear case says so in `reason`.
 * The nested refusal text is the same as `nestedProbe.ts` reads (`NAMESPACE_REFUSED`); this check asks only whether the stock program is refused, before any copy exists, so it stays on the system bubblewrap.
 */
export async function bwrapCopyRestricted(host: Pick<SandboxHost, "run" | "sysctl">, searchPath: string, io?: CloserPythonIo): Promise<RestrictedVerdict> {
  const found = io === undefined ? findTrustedBwrap(searchPath) : findTrustedBwrap(searchPath, io);
  if (!found.ok) return { restricted: false, reason: NOT_KNOWN };
  const bwrap = found.bwrap;
  const env = { PATH: searchPath, LC_ALL: "C" };
  try {
    if ((await host.sysctl("kernel.apparmor_restrict_unprivileged_userns"))?.trim() !== "1") return { restricted: false };
    const single = await host.run(bwrap, ["--unshare-user", "--ro-bind", "/", "/", "true"], env, PROBE_TIMEOUT_MS);
    if (single.timedOut) return { restricted: false, reason: NOT_KNOWN };
    if (single.code !== 0) return USERNS_DENIED.test(single.stderr) ? { restricted: true } : { restricted: false, reason: NOT_KNOWN };
    // One level runs, so a refusal below comes from the inner level.
    const nested = await host.run(bwrap, nestedProbeArgv(bwrap).slice(1), env, PROBE_TIMEOUT_MS);
    if (nested.timedOut) return { restricted: false, reason: NOT_KNOWN };
    if (nested.code === 0) return { restricted: false };
    const verdict = classifyCopyProbe({ code: nested.code, output: `${nested.stdout}${nested.stderr}` });
    return verdict.kind === "blocked" ? { restricted: true } : { restricted: false, reason: NOT_KNOWN };
  } catch {
    // fx-swallow-ok: a probe that cannot run is "not known", said in the reason, and never a reason to offer a root install
    return { restricted: false, reason: NOT_KNOWN };
  }
}
