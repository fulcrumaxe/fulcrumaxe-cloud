import { describe, expect, it } from "vitest";
import { RUNNER_BUILD_CAPABILITIES } from "../src/version.js";

/** Forge FA-11a: no runner build lists `app_backend_v1`. FA-12 turns it on when the service host and its per-service limits exist; until then the cloud's jobs of those kinds are never offered. */
describe("app_backend_v1", () => {
  it("is not in the capabilities a runner build sends in its hello", () => {
    expect(RUNNER_BUILD_CAPABILITIES as readonly string[]).not.toContain("app_backend_v1");
  });
});
