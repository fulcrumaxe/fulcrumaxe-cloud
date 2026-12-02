// The Playwright port helper: free ports by default, refusal of a port with a listener, reuse only on opt-in.
import net from "node:net";
import { describe, expect, it } from "vitest";
import { applyE2ePorts, isPortInUse, pickFreePort, resolveE2ePorts } from "../e2e/e2e-ports.mjs";

const listen = () =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, () => resolve({ s, port: s.address().port }));
  });

describe("resolveE2ePorts", () => {
  it("picks two distinct ports when none are set", () => {
    const seq = [5001, 5001, 5002];
    const r = resolveE2ePorts({}, { probe: () => false, pick: () => seq.shift() });
    expect(r).toEqual({ port: 5001, firstPartyPort: 5002, reuse: false });
  });
  it("accepts set ports that are free", () => {
    const r = resolveE2ePorts({ E2E_PORT: "4419", E2E_FIRST_PARTY_PORT: "4420" }, { probe: () => false });
    expect(r).toMatchObject({ port: 4419, firstPartyPort: 4420 });
  });
  it("refuses a set port that has a listener, with a clear message", () => {
    expect(() => resolveE2ePorts({ E2E_PORT: "4419" }, { probe: (p) => p === 4419, pick: () => 6000 })).toThrow(
      /E2E_PORT=4419 already has a listener[\s\S]*E2E_REUSE_SERVER=1/,
    );
  });
  it("reuses a listener only with E2E_REUSE_SERVER=1", () => {
    const r = resolveE2ePorts({ E2E_PORT: "4419", E2E_FIRST_PARTY_PORT: "4420", E2E_REUSE_SERVER: "1" }, { probe: () => true });
    expect(r.reuse).toBe(true);
  });
  it("rejects bad or equal ports", () => {
    expect(() => resolveE2ePorts({ E2E_PORT: "abc" }, { probe: () => false })).toThrow(/not a port/);
    expect(() => resolveE2ePorts({ E2E_PORT: "4419", E2E_FIRST_PARTY_PORT: "4419" }, { probe: () => false })).toThrow(/must differ/);
  });
  it("trusts the recorded choice in a worker without probing", () => {
    const env = { E2E_PORTS_RESOLVED: "1", E2E_PORT: "7001", E2E_FIRST_PARTY_PORT: "7002" };
    const r = resolveE2ePorts(env, {
      probe: () => {
        throw new Error("must not probe");
      },
    });
    expect(r).toMatchObject({ port: 7001, firstPartyPort: 7002 });
  });
  it("applyE2ePorts records the choice in the environment", () => {
    const env = {};
    let n = 8000;
    applyE2ePorts(env, { probe: () => false, pick: () => n++ });
    expect(env).toMatchObject({ E2E_PORT: "8000", E2E_FIRST_PARTY_PORT: "8001", E2E_PORTS_RESOLVED: "1" });
  });
});

describe("real listener", () => {
  it("isPortInUse sees a dummy listener and the real resolver refuses it", async () => {
    const { s, port } = await listen();
    try {
      expect(isPortInUse(port)).toBe(true);
      expect(() => resolveE2ePorts({ E2E_PORT: String(port) })).toThrow(/already has a listener/);
    } finally {
      s.close();
    }
  });
  it("pickFreePort returns a port nobody listens on", () => {
    const p = pickFreePort();
    expect(p).toBeGreaterThan(0);
    expect(isPortInUse(p)).toBe(false);
  });
});
