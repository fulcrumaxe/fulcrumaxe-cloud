import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHetznerClient, normaliseMoney } from "../src/index.js";
import { newWorld, startStrictHetzner, type StrictHetzner } from "./helpers/strictHetzner.js";

const TOKEN = "fxtest-SENTINEL-token-0123456789abcdef";

describe("normaliseMoney: Hetzner answers prices with 16 decimals", () => {
  it("rounds half up at six places and keeps at least two decimals, exactly", () => {
    expect(normaliseMoney("35.4900000000000000")).toBe("35.49");
    expect(normaliseMoney("0.0569000000000000")).toBe("0.0569");
    expect(normaliseMoney("0.5000000000000000")).toBe("0.50");
    expect(normaliseMoney("3")).toBe("3.00");
    expect(normaliseMoney("0.0000004999999999999")).toBe("0.00");
    expect(normaliseMoney("0.0000005")).toBe("0.000001");
    expect(normaliseMoney("1.9999995")).toBe("2.00");
    expect(normaliseMoney("4.5100999999999996")).toBe("4.5101");
    expect(normaliseMoney("123456.123456789")).toBe("123456.123457");
  });
  it("refuses what is not a plain decimal", () => {
    expect(() => normaliseMoney("4,51")).toThrow();
    expect(() => normaliseMoney("-1")).toThrow();
  });
});

describe("the real client against a fake that answers in Hetzner's own 16-decimal format", () => {
  let fake: StrictHetzner;
  const prevEnv = process.env.NODE_ENV;
  beforeAll(() => { process.env.NODE_ENV = "test"; });
  afterAll(() => { process.env.NODE_ENV = prevEnv; });
  beforeEach(async () => { fake = await startStrictHetzner(newWorld([TOKEN])); });
  afterEach(async () => { await fake.close(); });

  it("hands back short, normalised prices from every price the real parse reads", async () => {
    const c = createHetznerClient({ token: TOKEN, maxRetries: 0, timeoutMs: 2000, testTarget: { lookup: fake.lookup, port: fake.port, ca: fake.ca } });
    const pricing = await c.getPricing();
    const all = [...pricing.serverTypes, ...pricing.primaryIps].flatMap((t) => t.prices);
    expect(all.length).toBeGreaterThan(0);
    for (const p of all) for (const v of [p.hourlyNet, p.hourlyGross, p.monthlyNet, p.monthlyGross]) expect(v).toMatch(/^\d+\.\d{2,6}$/);
    const types = await c.listServerTypes();
    for (const t of types) for (const p of t.prices) expect(p.monthlyGross).toMatch(/^\d+\.\d{2,6}$/);
  });
});
