/**
 * Forge FA-12a: whether this runner tells the cloud it can host app backends (`app_backend_v1`), decided the way `verifyLocal.ts` decides its capabilities: advertised only when every
 * condition holds NOW, read fresh on each hello, and dropped for good once the cloud refuses it. The capability is not in `RUNNER_BUILD_CAPABILITIES`.
 *
 * It is behind a build constant. A runner version advertises only when it has the service host AND its forwarder and logs (FA-12 to FA-15), so the pull request that completes FA-15
 * flips `APP_BACKEND_RUNNER_COMPLETE`. No environment variable, flag or setting turns it on, and while it is false no machine state yields the capability, nothing is probed and no
 * process is started.
 *
 * With the constant true, every one of these must hold: Linux on x86-64 or arm64 (not WSL2, not macOS); the limit probe passes (memory, pids and cpu controllers, read-back of the four limits,
 * prlimit, bubblewrap and a Node 22 binary found); the service self-probe passes under the production launch builder; the sandbox engine allows it. The self-probe runs at start-up and
 * again every 6 hours; a failure at the re-run withdraws the capability at the next hello and tells the supervisor to stop every service.
 */
import { APP_BACKEND_CAPABILITY } from "@fulcrumaxe/runner-protocol";
import { SERVICE_FILTER_ARCHES } from "../sandbox/serviceSeccomp.js";
import type { SelfProbeResult, ServiceLimitProbe } from "../sandbox/serviceProbe.js";

/** The one switch. FA-15 sets it to true in the same change that makes the runner complete. */
export const APP_BACKEND_RUNNER_COMPLETE = false;
export const SELF_PROBE_EVERY_MS = 6 * 60 * 60 * 1000;

export interface AppBackendAdvertiseDeps {
  /** Replaceable only so a test can build the case with the constant true; production passes nothing and gets `APP_BACKEND_RUNNER_COMPLETE`. */
  complete?: boolean;
  platform: NodeJS.Platform;
  arch: string;
  /** Whether this is WSL2. */
  wsl: () => boolean;
  /** The sandbox engine's answer under the tightened isolation rule (FA-12b). */
  engineAllows: () => boolean;
  limits: () => Promise<ServiceLimitProbe>;
  selfProbe: (limits: Extract<ServiceLimitProbe, { ok: true }>) => Promise<SelfProbeResult>;
  now: () => number;
  /** Called when a probe that had passed fails: the supervisor stops every service with `failed` / `start_failed`. */
  onWithdrawn?: (reason: string) => void;
  say?: (line: string) => void;
}

export interface AppBackendAdvertise {
  /** The capability list to add to the hello now. */
  capabilities(): Promise<Array<typeof APP_BACKEND_CAPABILITY>>;
  /** Told the capabilities a cloud refused on the hello; this one is not offered again. */
  refuse(dropped: readonly string[]): void;
  /** Whether a start may begin now (the same gate, without the build constant: a runner only ever receives a start after it advertised). */
  ready(): Promise<boolean>;
}

export function createAppBackendAdvertise(deps: AppBackendAdvertiseDeps): AppBackendAdvertise {
  let refused = false;
  let cached: { ok: boolean; at: number } | undefined;
  const check = async (): Promise<boolean> => {
    const limits = await deps.limits();
    if (!limits.ok) {
      deps.say?.(`fx-runner: app backends are off (${limits.code}: ${limits.reason})`);
      return false;
    }
    const probed = await deps.selfProbe(limits);
    if (!probed.ok) deps.say?.(`fx-runner: app backends are off (the service self-probe failed: ${probed.reason})`);
    return probed.ok;
  };
  const gate = async (): Promise<boolean> => {
    if (deps.platform !== "linux" || !SERVICE_FILTER_ARCHES.includes(deps.arch) || deps.wsl() || !deps.engineAllows()) return false;
    if (cached === undefined || deps.now() - cached.at >= SELF_PROBE_EVERY_MS) {
      const was = cached?.ok === true;
      cached = { ok: await check(), at: deps.now() };
      if (was && !cached.ok) deps.onWithdrawn?.("the service self-probe failed at its re-run");
    }
    return cached.ok;
  };
  return {
    async capabilities() {
      if ((deps.complete ?? APP_BACKEND_RUNNER_COMPLETE) !== true || refused) return [];
      return (await gate()) ? [APP_BACKEND_CAPABILITY] : [];
    },
    refuse(dropped) {
      if (dropped.includes(APP_BACKEND_CAPABILITY)) refused = true;
    },
    ready: gate,
  };
}
