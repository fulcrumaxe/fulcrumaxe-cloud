import type { SandboxHost } from "../sandbox/probe.js";
import { findTrustedBwrap } from "../sandbox/trustedBwrap.js";
import type { CloserPythonIo } from "../sandbox/serviceSandbox.js";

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
