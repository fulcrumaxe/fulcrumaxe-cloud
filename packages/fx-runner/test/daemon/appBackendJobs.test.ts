import { describe, expect, it } from "vitest";
import { appBackendDesiredDigest, type AppBackendJob } from "@fulcrumaxe/runner-protocol";
import type { MachineJobClaimResult } from "../../src/daemon/client.js";
import { appBackendLocalRefusal, createAppBackendGenerations } from "../../src/daemon/appBackendGate.js";
import { createMachineJobDispatcher, type MachineJobEvent } from "../../src/daemon/machineJobs.js";
import { JOB_KEYRING, OTHER_JOB_KEYRING, RUNNER_ID, signedAppJob } from "../helpers/machineJobFixture.js";

/** Forge FA-11c: the dispatcher answers an app backend job `unsupported` and applies nothing (C6, C5 runner half). No handler exists, so a job is never started. */
type Engine = "os_sandbox" | "microvm";
function rig(claims: unknown[], over: { engine?: Engine; busy?: boolean; omitBusy?: boolean; keyring?: typeof JOB_KEYRING } = {}) {
  const events: MachineJobEvent[] = [];
  const states: Array<{ install: string; report: unknown }> = [];
  let n = 0;
  const client = {
    machineJobClaim: async (): Promise<MachineJobClaimResult> => (claims[n++] ? { kind: "app_job", signedJob: claims[n - 1] as never } : { kind: "none", retryAfter: 60 }),
    setupProgress: async () => ({ kind: "recorded" as const }),
    machineJobProgress: async () => ({ kind: "recorded" as const }),
    appBackendState: async (install: string, report: unknown) => {
      states.push({ install, report });
      return { kind: "recorded" as const };
    },
  };
  const generations = createAppBackendGenerations();
  const dispatcher = createMachineJobDispatcher({
    client: client as never, keyring: over.keyring ?? JOB_KEYRING, runnerId: RUNNER_ID, now: () => new Date(), handlers: {}, sandboxEngine: () => over.engine ?? "microvm", log: (e) => events.push(e),
    ...(over.omitBusy === true ? {} : { appBackend: { generations, engineBusy: () => over.busy ?? false } }),
  });
  return { dispatcher, events, states, generations };
}

describe("an app backend job on the dispatcher", () => {
  it.each(["app_backend_start", "app_backend_stop", "app_backend_delete"] as const)("%s is answered failed / unsupported and nothing is applied", async (kind) => {
    const signed = signedAppJob({}, kind);
    const r = rig([signed]);
    expect(await r.dispatcher.run()).toBe("handled");
    expect(r.states).toEqual([{ install: signed.job["install_id"], report: { state: "failed", code: "unsupported" } }]);
    expect(r.events).toEqual([{ event: "app_backend", kind, outcome: "unsupported" }]);
    expect(r.generations.stale(signed.job as unknown as AppBackendJob)).toBe(false);
  });

  it("drops a job that does not verify and says nothing to the cloud", async () => {
    const r = rig([signedAppJob()], { keyring: OTHER_JOB_KEYRING });
    await r.dispatcher.run();
    expect(r.states).toEqual([]);
    expect(r.events).toEqual([{ event: "dropped", code: "bad_signature" }]);
  });

  it("drops a job signed with an unknown field (a command line) and one for another runner", async () => {
    const r = rig([signedAppJob({ argv: ["--inspect"] }), signedAppJob({ runner_id: "1b9b3a52-6c1e-4c53-9d5f-1f3f2a6f7a10" })]);
    await r.dispatcher.run();
    await r.dispatcher.run();
    expect(r.events.map((e) => (e as { code: string }).code)).toEqual(["malformed", "bad_signature"]);
    expect(r.states).toEqual([]);
  });

  it("C6: a job at or below the applied generation is ignored (start g1 after stop g2), a replay too", async () => {
    const install = "9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f";
    const r = rig([signedAppJob({ install_id: install, generation: 1 }), signedAppJob({ install_id: install, generation: 2 }, "app_backend_stop")]);
    r.generations.record(signedAppJob({ install_id: install, generation: 2 }, "app_backend_stop").job as unknown as AppBackendJob);
    await r.dispatcher.run();
    await r.dispatcher.run();
    expect(r.events.map((e) => (e as { outcome: string }).outcome)).toEqual(["stale", "stale"]);
    expect(r.states).toEqual([]);
  });

  it("C5: built the way run.ts builds it (no appBackend dependency, so the engine state is unknown), a marketplace start is refused on an OS-sandbox machine and refused on a microVM too (9.3: no exemption until a microVM service runtime exists)", async () => {
    for (const engine of ["os_sandbox", "microvm"] as const) {
      const refused = rig([signedAppJob({ origin: "marketplace" })], { engine, omitBusy: true });
      await refused.dispatcher.run();
      expect(refused.events).toEqual([{ event: "app_backend", kind: "app_backend_start", outcome: "refused" }]);
      expect(refused.states[0]?.report).toEqual({ state: "failed", code: "start_failed" });
    }
  });

  it("C5: a marketplace start on an OS-sandbox machine that holds an engine is refused, on a microVM that holds one too (9.3), and only an idle machine is not", async () => {
    const market = { origin: "marketplace" };
    const refused = rig([signedAppJob(market)], { engine: "os_sandbox", busy: true });
    await refused.dispatcher.run();
    expect(refused.events).toEqual([{ event: "app_backend", kind: "app_backend_start", outcome: "refused" }]);
    expect(refused.states[0]?.report).toEqual({ state: "failed", code: "start_failed" });
    const microvm = rig([signedAppJob(market)], { engine: "microvm", busy: true });
    await microvm.dispatcher.run();
    expect(microvm.events[0]).toMatchObject({ outcome: "refused" });
    const idle = rig([signedAppJob(market)], { engine: "os_sandbox", busy: false });
    await idle.dispatcher.run();
    expect(idle.events[0]).toMatchObject({ outcome: "unsupported" });
  });
});

describe("the gate", () => {
  const job = (kind: "app_backend_start" | "app_backend_stop", generation: number, extra: Record<string, unknown> = {}) => signedAppJob({ install_id: "9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f", generation, ...extra }, kind).job as unknown as AppBackendJob;
  const list = (installs: Array<{ install_id: string; generation: number }>) => ({ digest: appBackendDesiredDigest(installs), installs });

  it("C6: a start is admitted only against a desired list that names the install at that generation", () => {
    const g = createAppBackendGenerations();
    expect(g.admit(job("app_backend_start", 3))).toBe("not_desired");
    g.setDesired(list([]));
    expect(g.admit(job("app_backend_start", 3))).toBe("not_desired");
    g.setDesired(list([{ install_id: "9C1D2E3F-4A5B-4C6D-8E7F-0A1B2C3D4E5F", generation: 4 }]));
    expect(g.admit(job("app_backend_start", 3))).toBe("not_desired");
    g.setDesired(list([{ install_id: "9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f", generation: 3 }]));
    expect(g.admit(job("app_backend_start", 3))).toBe("ok");
  });

  it("C6: the highest generation wins, and a list that drops a started install names it to stop", () => {
    const g = createAppBackendGenerations();
    g.record(job("app_backend_start", 3));
    expect(g.stale(job("app_backend_start", 3))).toBe(true);
    expect(g.stale(job("app_backend_stop", 2))).toBe(true);
    expect(g.admit(job("app_backend_stop", 4))).toBe("ok");
    expect(g.setDesired(list([]))).toEqual(["9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f"]);
    g.record(job("app_backend_stop", 4));
    expect(g.setDesired(list([]))).toEqual([]);
  });

  it("FA-12.5: a list that names a started install at another generation names it to stop; a stopped one is not named again", () => {
    const g = createAppBackendGenerations();
    g.record(job("app_backend_start", 3));
    expect(g.setDesired(list([{ install_id: "9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f", generation: 3 }]))).toEqual([]);
    expect(g.setDesired(list([{ install_id: "9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f", generation: 4 }]))).toEqual(["9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f"]);
    g.markStopped("9C1D2E3F-4A5B-4C6D-8E7F-0A1B2C3D4E5F");
    expect(g.setDesired(list([{ install_id: "9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f", generation: 4 }]))).toEqual([]);
  });

  it("C5: an unknown origin counts as marketplace", () => {
    expect(appBackendLocalRefusal(job("app_backend_start", 1, { origin: "other" }), { engine: "os_sandbox", engineBusy: true })).toBe("marketplace_needs_microvm");
    expect(appBackendLocalRefusal(job("app_backend_stop", 1, { origin: "marketplace" }), { engine: "os_sandbox", engineBusy: true })).toBeUndefined();
  });
});
