import { describe, expect, it } from "vitest";
import { APP_BACKEND_CAPABILITY } from "@fulcrumaxe/runner-protocol";
import { APP_BACKEND_RUNNER_COMPLETE, createAppBackendAdvertise } from "../src/daemon/appBackendAdvertise.js";
import { RUNNER_BUILD_CAPABILITIES } from "../src/version.js";

/**
 * Forge FA-11a, extended by FA-12a: no runner build lists `app_backend_v1`. The service host exists (FA-12a), but the capability is advertised only by a runner that is complete (FA-12 to FA-15):
 * the build constant is false, and with it false NO machine state yields the capability, even one that passes every probe. FA-15's change flips the constant.
 */
describe("app_backend_v1", () => {
  it("is not in the capabilities a runner build sends in its hello", () => {
    expect(RUNNER_BUILD_CAPABILITIES as readonly string[]).not.toContain("app_backend_v1");
  });
  it("is behind a build constant that is false", () => {
    expect(APP_BACKEND_RUNNER_COMPLETE).toBe(false);
  });
  it("is not offered on a machine that passes every probe, while the constant is false", async () => {
    const advertise = createAppBackendAdvertise({
      platform: "linux", arch: "x64", wsl: () => false, engineAllows: () => true, now: () => 0,
      limits: async () => ({ ok: true, tools: { systemdRun: "/a", systemctl: "/b", env: "/c", prlimit: "/d", python3: "/g", bwrap: "/e", node: "/f" }, runtimeDir: "/run/user/1000", disableUserns: true, runtime: { binds: ["/nix/store"], links: [], masks: [] }, protectedReal: [] }),
      selfProbe: async () => ({ ok: true }),
    });
    expect(await advertise.capabilities()).toEqual([]);
    expect(APP_BACKEND_CAPABILITY).toBe("app_backend_v1");
  });
});
