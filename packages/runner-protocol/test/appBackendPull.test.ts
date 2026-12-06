import { describe, expect, it } from "vitest";
import { APP_BACKEND_SECRETS_PATH, APP_BACKEND_STATES, APP_BACKEND_STATE_CODES, APP_BACKEND_STATE_PATH, AppBackendSecretsReply, AppBackendSecretsRequest, AppBackendStateReply, AppBackendStateReport } from "../src/index.js";

/** Forge FA-11b: the closed messages of the secret pull and the state report. */
describe("app backend pull and report messages", () => {
  it("names the routes by the job and the install", () => {
    expect(APP_BACKEND_SECRETS_PATH("j1")).toBe("/api/runner/app-backend/jobs/j1/secrets");
    expect(APP_BACKEND_STATE_PATH("i1")).toBe("/api/runner/app-backend/installs/i1/state");
  });
  it("takes an empty pull request and nothing more", () => {
    expect(AppBackendSecretsRequest.safeParse({}).success).toBe(true);
    expect(AppBackendSecretsRequest.safeParse({ job_id: "x" }).success).toBe(false);
  });
  it("holds a reply to allowed secret names and bounded values", () => {
    expect(AppBackendSecretsReply.safeParse({ secrets: [{ name: "DATABASE_URL", value: "v" }] }).success).toBe(true);
    for (const bad of [{ name: "NODE_OPTIONS", value: "v" }, { name: "lower", value: "v" }, { name: "A", value: "x".repeat(16_385) }, { name: "A", value: "v", extra: 1 }]) {
      expect(AppBackendSecretsReply.safeParse({ secrets: [bad] }).success, JSON.stringify(bad).slice(0, 40)).toBe(false);
    }
    expect(AppBackendSecretsReply.safeParse({ secrets: Array.from({ length: 21 }, (_, i) => ({ name: `S${i}`, value: "v" })) }).success).toBe(false);
  });
  it("accepts each closed state with each closed code and nothing else", () => {
    for (const state of APP_BACKEND_STATES) for (const code of APP_BACKEND_STATE_CODES) expect(AppBackendStateReport.safeParse({ state, code }).success).toBe(true);
    for (const bad of [{ state: "up", code: "none" }, { state: "running", code: "some free text" }, { state: "running" }, { code: "none" }, { state: "running", code: "none", log: "line" }]) {
      expect(AppBackendStateReport.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(AppBackendStateReply.safeParse({ recorded: true }).success).toBe(true);
    expect(AppBackendStateReply.safeParse({ recorded: false }).success).toBe(false);
  });
});
