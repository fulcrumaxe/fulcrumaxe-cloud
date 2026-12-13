import { describe, expect, it } from "vitest";
import { engineTokenLoginOffered } from "../../src/daemon/engineTokenLogin.js";

describe("engineTokenLoginOffered (D#587 bug 93)", () => {
  const base = { managed: true, microvm: false, missing: ["token"] as const };

  it("is offered only on a managed standard-tier machine whose single missing part is the token", () => {
    expect(engineTokenLoginOffered(base)).toBe(true);
  });

  it("is not offered once the token is stored (nothing missing): no repeat one-year tokens", () => {
    expect(engineTokenLoginOffered({ ...base, missing: [] })).toBe(false);
  });

  it("is not offered while the scope or the supervisor part is missing too: a token alone would not make a session possible", () => {
    expect(engineTokenLoginOffered({ ...base, missing: ["scope", "token"] })).toBe(false);
    expect(engineTokenLoginOffered({ ...base, missing: ["supervisor", "token"] })).toBe(false);
    expect(engineTokenLoginOffered({ ...base, missing: ["scope", "supervisor", "token"] })).toBe(false);
  });

  it("is not offered when the token is present but another part is missing", () => {
    expect(engineTokenLoginOffered({ ...base, missing: ["scope"] })).toBe(false);
    expect(engineTokenLoginOffered({ ...base, missing: ["supervisor"] })).toBe(false);
  });

  it("is not offered on the microVM engine (its ordinary sign-in stores the token) or on a machine that is not a managed server", () => {
    expect(engineTokenLoginOffered({ ...base, microvm: true })).toBe(false);
    expect(engineTokenLoginOffered({ ...base, managed: false })).toBe(false);
  });
});
