import { describe, expect, it } from "vitest";
import { APP_BACKEND_CAPABILITY } from "@fulcrumaxe/runner-protocol";
import { APP_BACKEND_RUNNER_COMPLETE, SELF_PROBE_EVERY_MS, createAppBackendAdvertise, type AppBackendAdvertiseDeps } from "../src/daemon/appBackendAdvertise.js";
import { RUNNER_BUILD_CAPABILITIES } from "../src/version.js";
import type { ServiceLimitProbe } from "../src/sandbox/serviceProbe.js";

/** Forge FA-12a, section 9.1: the capability is advertised only by a complete build whose machine passes every check now. */
const okLimits: ServiceLimitProbe = { ok: true, tools: { systemdRun: "/a", systemctl: "/b", env: "/c", prlimit: "/d", python3: "/g", bwrap: "/e", node: "/f" }, runtimeDir: "/run/user/1000", disableUserns: true, runtime: { binds: ["/nix/store"], links: [], masks: [] }, protectedReal: [] };
function rig(over: Partial<AppBackendAdvertiseDeps> = {}) {
  let now = 1_000;
  const state = { limits: okLimits as ServiceLimitProbe, self: { ok: true } as { ok: true } | { ok: false; reason: string }, probes: 0, selfRuns: 0, withdrawn: [] as string[], lines: [] as string[] };
  const advertise = createAppBackendAdvertise({
    complete: true, platform: "linux", arch: "x64", wsl: () => false, engineAllows: () => true,
    limits: async () => (state.probes++, state.limits), selfProbe: async () => (state.selfRuns++, state.self),
    now: () => now, onWithdrawn: (why) => state.withdrawn.push(why), say: (line) => state.lines.push(line), ...over,
  });
  return { advertise, state, tick: (ms: number) => void (now += ms) };
}

describe("app_backend_v1 is advertised only by a complete build", () => {
  it("is off in this build, and no machine state turns it on", async () => {
    expect(APP_BACKEND_RUNNER_COMPLETE).toBe(false);
    expect(RUNNER_BUILD_CAPABILITIES as readonly string[]).not.toContain(APP_BACKEND_CAPABILITY);
    for (const platform of ["linux", "darwin"] as const)
      for (const wsl of [false, true])
        for (const engine of [true, false])
          for (const limits of [okLimits, { ok: false, code: "limits_not_enforced", reason: "x" } as ServiceLimitProbe])
            for (const self of [{ ok: true }, { ok: false, reason: "x" }] as const) {
              const probes = { n: 0 };
              const { advertise } = rig({ complete: undefined as unknown as boolean, platform, wsl: () => wsl, engineAllows: () => engine, limits: async () => (probes.n++, limits), selfProbe: async () => self });
              expect(await advertise.capabilities()).toEqual([]);
              expect(probes.n, "nothing is probed while the build is incomplete").toBe(0);
            }
  });
  it("is offered when the build is complete and the machine passes", async () => {
    const { advertise } = rig();
    expect(await advertise.capabilities()).toEqual([APP_BACKEND_CAPABILITY]);
  });
  it.each([
    ["macOS", { platform: "darwin" as const }], ["WSL2", { wsl: () => true }], ["an architecture without a filter", { arch: "riscv64" }], ["an engine that does not allow it", { engineAllows: () => false }],
    ["failing limits", { limits: async () => ({ ok: false, code: "limits_not_enforced", reason: "cpu controller" }) as ServiceLimitProbe }], ["a failing self-probe", { selfProbe: async () => ({ ok: false, reason: "network" }) as const }],
  ])("is not offered with %s alone", async (_name, change) => {
    const { advertise } = rig(change as Partial<AppBackendAdvertiseDeps>);
    expect(await advertise.capabilities()).toEqual([]);
  });
  it("says why in a fixed sentence, never a value", async () => {
    const { advertise, state } = rig({ limits: async () => ({ ok: false, code: "limits_not_enforced", reason: "the cpu controller is not delegated to the user manager" }) });
    await advertise.capabilities();
    expect(state.lines).toEqual(["fx-runner: app backends are off (limits_not_enforced: the cpu controller is not delegated to the user manager)"]);
  });
  it("is dropped for good once the cloud refuses it", async () => {
    const { advertise } = rig();
    advertise.refuse(["wake_v1"]);
    expect(await advertise.capabilities()).toEqual([APP_BACKEND_CAPABILITY]);
    advertise.refuse([APP_BACKEND_CAPABILITY]);
    expect(await advertise.capabilities()).toEqual([]);
  });
  it("probes once, and again after six hours; a failure at the re-run withdraws the capability and tells the supervisor", async () => {
    const { advertise, state, tick } = rig();
    expect(await advertise.capabilities()).toEqual([APP_BACKEND_CAPABILITY]);
    expect(await advertise.capabilities()).toEqual([APP_BACKEND_CAPABILITY]);
    expect(state.selfRuns).toBe(1);
    tick(SELF_PROBE_EVERY_MS - 1);
    await advertise.capabilities();
    expect(state.selfRuns).toBe(1);
    state.self = { ok: false, reason: "a host path is visible inside the service" };
    tick(1);
    expect(await advertise.capabilities()).toEqual([]);
    expect(state.selfRuns).toBe(2);
    expect(state.withdrawn).toHaveLength(1);
    expect(await advertise.ready()).toBe(false);
  });
});
