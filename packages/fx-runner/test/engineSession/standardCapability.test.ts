import { describe, expect, it } from "vitest";
import { ENGINE_SESSION_UNSUPPORTED, standardSessionStatus, standardSessionUnsupportedText, type StandardSessionFacts, supervisorSandboxUsable, type StandardSessionPart } from "../../src/engineSession/standardCapability.js";

const ok: StandardSessionFacts = { platform: "linux", uid: 1000, scopeOk: true, supervise: true, tokenReadable: true };

describe("standardSessionStatus (D#587 bug 21 PR4)", () => {
  const table: Array<[string, Partial<StandardSessionFacts>, StandardSessionPart[]]> = [
    ["all three present", {}, []],
    ["no scope", { scopeOk: false }, ["scope"]],
    ["supervisor off", { supervise: false }, ["supervisor"]],
    ["no token", { tokenReadable: false }, ["token"]],
    ["scope and token missing", { scopeOk: false, tokenReadable: false }, ["scope", "token"]],
    ["nothing", { scopeOk: false, supervise: false, tokenReadable: false }, ["scope", "supervisor", "token"]],
    ["not Linux, even with everything else", { platform: "darwin" }, ["scope", "supervisor", "token"]],
    ["no user id, even with everything else", { uid: undefined }, ["scope", "supervisor", "token"]],
  ];
  for (const [name, over, missing] of table) {
    it(`${name}: ${missing.length === 0 ? "armed" : `missing ${missing.join(", ")}`}`, () => {
      expect(standardSessionStatus({ ...ok, ...over })).toEqual({ armed: missing.length === 0, missing });
    });
  }

  it("the doctor sentence starts with the closed code and names each missing part once with its fix", () => {
    const text = standardSessionUnsupportedText(["scope", "token"]);
    expect(text.startsWith(`${ENGINE_SESSION_UNSUPPORTED}: `)).toBe(true);
    expect(text).toContain("missing scope, token:");
    expect(text).toContain("systemd user service manager");
    expect(text).toContain("fx-runner credentials set-vm-token");
    expect(text).not.toContain("supervisor");
  });

  it("the sandbox rule both doctor and the hello apply: the outer probe must pass and the nested layer must not be blocked", () => {
    expect(supervisorSandboxUsable(true, { kind: "ok" })).toBe(true);
    expect(supervisorSandboxUsable(true, { kind: "unknown", detail: "x" })).toBe(true);
    expect(supervisorSandboxUsable(true, { kind: "blocked", confirmed: true, detail: "x" })).toBe(false);
    expect(supervisorSandboxUsable(false, { kind: "ok" })).toBe(false);
  });
});
