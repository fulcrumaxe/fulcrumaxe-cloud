import { describe, expect, it } from "vitest";
import { MachineOpsError } from "@fx/model-connection";
import { scalewayFakeOptions } from "../src/machines/scalewayFake.js";
import { machineServerDeps } from "../src/machines/servers.js";
import { scalewayCredentialDeps } from "../src/routes/machine-credential-scaleway.js";

const ON = { FX_MACHINE_PROVIDER_FAKE: "1", FX_DEPLOY_KIND: "staging", FX_APP_ORIGIN: "https://staging.example.test" };

describe("scalewayFakeOptions (D#587 S3a)", () => {
  it("gate on: points at this app's fake route; gate off or production: no options at all", () => {
    expect(scalewayFakeOptions(ON)).toEqual({ fakeBaseUrl: "https://staging.example.test/api/_fake/scaleway" });
    expect(scalewayFakeOptions({ ...ON, FX_APP_ORIGIN: "https://staging.example.test/" })).toEqual({ fakeBaseUrl: "https://staging.example.test/api/_fake/scaleway" });
    for (const off of [{ FX_APP_ORIGIN: ON.FX_APP_ORIGIN }, { ...ON, FX_DEPLOY_KIND: "production" }, { ...ON, FX_DEPLOY_KIND: undefined }, { ...ON, FX_MACHINE_PROVIDER_FAKE: "0" }]) expect(scalewayFakeOptions(off)).toEqual({});
  });

  it("gate on but origin missing or blank: fails closed with not_configured, never the real API", () => {
    for (const origin of [undefined, "", "  "]) {
      let caught: unknown;
      try { scalewayFakeOptions({ ...ON, FX_APP_ORIGIN: origin }); } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(MachineOpsError);
      expect((caught as MachineOpsError).code).toBe("not_configured");
    }
  });

  it("production wiring: the default deps use it, and the default probe is built from it", () => {
    expect(machineServerDeps.scalewayOptions()).toEqual({});
    expect(scalewayCredentialDeps.getProbe()).not.toBeNull();
  });
});
