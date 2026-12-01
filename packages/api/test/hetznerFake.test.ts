import { afterEach, describe, expect, it, vi } from "vitest";
import { MachineOpsError } from "@fx/model-connection";
import { hetznerFakeOptions } from "../src/machines/hetznerFake.js";
import { machineServerDeps } from "../src/machines/servers.js";
import { machineCredentialDeps } from "../src/routes/machine-credential.js";

const ON = { FX_MACHINE_PROVIDER_FAKE: "1", FX_DEPLOY_KIND: "staging", FX_APP_ORIGIN: "https://staging.example.test" };

describe("hetznerFakeOptions", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("gate on: points at this app's fake route", () => {
    expect(hetznerFakeOptions(ON)).toEqual({ fakeBaseUrl: "https://staging.example.test/api/_fake/hetzner" });
    expect(hetznerFakeOptions({ ...ON, FX_APP_ORIGIN: "https://staging.example.test/" })).toEqual({ fakeBaseUrl: "https://staging.example.test/api/_fake/hetzner" });
  });

  it("gate off or production: no options at all", () => {
    expect(hetznerFakeOptions({ FX_APP_ORIGIN: ON.FX_APP_ORIGIN })).toEqual({});
    expect(hetznerFakeOptions({ ...ON, FX_DEPLOY_KIND: "production" })).toEqual({});
    expect(hetznerFakeOptions({ ...ON, FX_DEPLOY_KIND: undefined })).toEqual({});
    expect(hetznerFakeOptions({ ...ON, FX_MACHINE_PROVIDER_FAKE: "0" })).toEqual({});
    expect(hetznerFakeOptions({ FX_MACHINE_PROVIDER_FAKE: "1", FX_DEPLOY_KIND: "production" })).toEqual({});
  });

  it("gate on but origin missing or blank: fails closed with not_configured", () => {
    for (const origin of [undefined, "", "  "]) {
      let caught: unknown;
      try { hetznerFakeOptions({ ...ON, FX_APP_ORIGIN: origin }); } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(MachineOpsError);
      expect((caught as MachineOpsError).code).toBe("not_configured");
    }
  });

  it("server deps and the credential probe both read the helper", () => {
    vi.stubEnv("FX_MACHINE_PROVIDER_FAKE", "1");
    vi.stubEnv("FX_DEPLOY_KIND", "staging");
    vi.stubEnv("FX_APP_ORIGIN", "https://staging.example.test");
    expect(machineServerDeps.hetznerOptions()).toEqual({ fakeBaseUrl: "https://staging.example.test/api/_fake/hetzner" });
    expect(() => machineCredentialDeps.getProbe()).not.toThrow();
    vi.stubEnv("FX_APP_ORIGIN", "");
    expect(() => machineServerDeps.hetznerOptions()).toThrow(MachineOpsError);
    expect(() => machineCredentialDeps.getProbe()).toThrow(MachineOpsError);
    vi.stubEnv("FX_MACHINE_PROVIDER_FAKE", "");
    expect(machineServerDeps.hetznerOptions()).toEqual({});
  });
});
