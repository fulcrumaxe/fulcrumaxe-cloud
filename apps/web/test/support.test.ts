import { describe, expect, it } from "vitest";
import { ENV_MANIFEST } from "../env-manifest";
import { evaluateEnv } from "../lib/env/check";
import { DEFAULT_SUPPORT_URL, supportUrlFromEnv } from "../lib/support";
import { completeEnv } from "./support/envFixtures";

describe("supportUrlFromEnv (G3)", () => {
  it("defaults to the help site when unset or blank", () => {
    expect(DEFAULT_SUPPORT_URL).toBe("https://help.formalhosting.com");
    expect(supportUrlFromEnv({})).toBe(DEFAULT_SUPPORT_URL);
    expect(supportUrlFromEnv({ FX_SUPPORT_URL: "  " })).toBe(DEFAULT_SUPPORT_URL);
  });

  it("serves a set https URL", () => {
    expect(supportUrlFromEnv({ FX_SUPPORT_URL: "https://help.example.test/forge" })).toBe("https://help.example.test/forge");
  });

  it("never serves a value that is not an https URL as a link", () => {
    for (const bad of ["http://help.example.test", "javascript:alert(1)", "not a url", "https://user:pw@help.example.test"]) {
      expect(supportUrlFromEnv({ FX_SUPPORT_URL: bad }), bad).toBe(DEFAULT_SUPPORT_URL);
    }
  });
});

describe("FX_SUPPORT_URL in the env manifest", () => {
  it("is required in production only, and must be an https URL", () => {
    const entry = ENV_MANIFEST.find((e) => e.name === "FX_SUPPORT_URL");
    expect(entry?.requiredIn).toEqual(["production"]);
    expect(entry?.validation).toEqual({ type: "https-url" });
    const missing = completeEnv("production");
    delete missing.FX_SUPPORT_URL;
    expect(evaluateEnv(ENV_MANIFEST, missing, "production").missing).toEqual(["FX_SUPPORT_URL"]);
    expect(evaluateEnv(ENV_MANIFEST, { ...completeEnv("production"), FX_SUPPORT_URL: "http://help.example.test" }, "production").invalid).toEqual([
      { name: "FX_SUPPORT_URL", reason: expect.any(String) },
    ]);
    expect(evaluateEnv(ENV_MANIFEST, completeEnv("staging"), "staging").ok).toBe(true);
  });
});
