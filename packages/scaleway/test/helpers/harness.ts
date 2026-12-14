import { afterAll, afterEach, beforeAll, beforeEach } from "vitest";
import { createScalewayClient, type ScalewayOptions } from "../../src/client.js";
import { FAKE_PROJECT } from "../../src/fake.js";
import { newWorld, startStrictScaleway, type StrictScaleway, type World } from "./strictScaleway.js";

// Fake credentials are built from joined pieces so the file holds no whole token (the repo's test convention).
export const SECRET = ["fxtest", "SENTINEL", "secret", "0123456789abcdef"].join("-"); // gitleaks:allow
export const OTHER_KEY = ["fxtest", "OTHER", "unknown", "key", "9999"].join("-"); // gitleaks:allow
export const PROJECT = FAKE_PROJECT;
export const ZONE = "fr-par-2";
export interface Rig { fake: StrictScaleway; world: World; sleeps: number[]; client(o?: Partial<ScalewayOptions>): ReturnType<typeof createScalewayClient>; opts(o?: Partial<ScalewayOptions>): Omit<ScalewayOptions, "secretKey"> }

/** One strict TLS fake per test, with the real client pointed at it. */
export function useRig(): Rig {
  const rig = { sleeps: [] as number[] } as Rig;
  const prev = process.env.NODE_ENV;
  beforeAll(() => { process.env.NODE_ENV = "test"; });
  afterAll(() => { process.env.NODE_ENV = prev; });
  beforeEach(async () => {
    rig.sleeps.length = 0;
    rig.world = newWorld([SECRET]);
    rig.fake = await startStrictScaleway(rig.world);
    rig.opts = (o = {}) => ({ maxRetries: 2, timeoutMs: 2000, sleep: async (ms) => { rig.sleeps.push(ms); }, testTarget: { lookup: rig.fake.lookup, port: rig.fake.port, ca: rig.fake.ca }, ...o });
    rig.client = (o = {}) => createScalewayClient({ secretKey: SECRET, ...rig.opts(o) });
  });
  afterEach(async () => { await rig.fake.close(); });
  return rig;
}
export const thrown = async (p: Promise<unknown>): Promise<Error & { code?: string; extra?: Record<string, unknown> }> => { try { await p; } catch (e) { return e as Error; } throw new Error("did not throw"); };
export const U = (kind: number, n: number): string => `00000000-0000-4000-${kind.toString(16).padStart(4, "0")}-${String(n).padStart(12, "0")}`;
export const OFFER = (n: number): string => U(0xa, n);
export const DEBIAN = U(0xb, 1);
