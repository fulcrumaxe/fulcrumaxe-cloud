import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { HETZNER_CAPABILITIES, createHetznerClient, createHetznerProvider, type ProviderCapabilities } from "../src/index.js";
import { newWorld, startStrictHetzner, type FakeWorld, type StrictHetzner } from "./helpers/strictHetzner.js";
import { fakeProvider } from "./helpers/fakeProvider.js";

const TOKEN = "fxtest-SENTINEL-token-0123456789abcdef";
let fake: StrictHetzner;
let world: FakeWorld;
const prevEnv = process.env.NODE_ENV;
beforeAll(() => { process.env.NODE_ENV = "test"; });
afterAll(() => { process.env.NODE_ENV = prevEnv; });
beforeEach(async () => { world = newWorld([TOKEN]); fake = await startStrictHetzner(world); });
afterEach(async () => { await fake.close(); });

const EXPECTED: ProviderCapabilities = { snapshots: true, firewalls: true, stop: true, poweredOffBills: true, kvm: "never", userData: true, hourlyBilling: "per_started_hour" };

describe("provider capabilities", () => {
  it("Hetzner reports what the app does with it today: snapshots, a firewall object, power off that still bills, no hardware virtualisation", () => {
    expect(HETZNER_CAPABILITIES).toEqual(EXPECTED);
    const p = createHetznerProvider(createHetznerClient({ token: TOKEN, timeoutMs: 2000, sleep: async (ms) => { world.clock.t += ms; }, now: () => world.clock.t, testTarget: { lookup: fake.lookup, port: fake.port, ca: fake.ca } }));
    expect(p.capabilities).toEqual(EXPECTED);
    expect(p.capabilities).toBe(HETZNER_CAPABILITIES);
  });
  it("the table cannot be changed by a caller", () => {
    expect(Object.isFrozen(HETZNER_CAPABILITIES)).toBe(true);
    expect(() => { (HETZNER_CAPABILITIES as { snapshots: boolean }).snapshots = false; }).toThrow();
    expect(HETZNER_CAPABILITIES.snapshots).toBe(true);
  });
  it("the test double used by the park suites carries the same table, so a suite that reads a flag sees Hetzner's values", () => {
    expect(fakeProvider().capabilities).toEqual(EXPECTED);
  });
});
