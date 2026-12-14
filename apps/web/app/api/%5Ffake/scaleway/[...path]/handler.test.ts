import { describe, expect, it } from "vitest";
import { emptyFakeState, type FakeState } from "@fx/scaleway";
import { MAX_BODY_BYTES, fakeScalewayHandler, type FakeRouteDeps } from "./handler";

const BASE = "https://staging.example/api/_fake/scaleway";
const AUTH = { "x-auth-token": "fxtest-token-0123456789" };
const ON = { FX_MACHINE_PROVIDER_FAKE: "1", FX_DEPLOY_KIND: "staging", VERCEL_ENV: "production" };
const store = (env: FakeRouteDeps["env"]): FakeRouteDeps & { calls: number } => {
  const state: FakeState = emptyFakeState();
  const deps = { env, calls: 0, run: async <T,>(fn: (s: FakeState) => T): Promise<T> => { deps.calls++; return fn(state); } };
  return deps;
};
const call = (deps: FakeRouteDeps, path: string, init: RequestInit = {}) => fakeScalewayHandler(new Request(`${BASE}${path}`, { headers: AUTH, ...init }), deps);

describe("/api/_fake/scaleway (D#587 S3a)", () => {
  it("answers 404 in production, with the switch on or off, and never touches the store", async () => {
    for (const env of [{ FX_DEPLOY_KIND: "production", FX_MACHINE_PROVIDER_FAKE: "1" }, { FX_MACHINE_PROVIDER_FAKE: "1" }, { FX_DEPLOY_KIND: "staging" }, { VERCEL_ENV: "production" }, {}]) {
      const deps = store(env);
      expect((await call(deps, "/baremetal/v1/zones/fr-par-2/offers")).status).toBe(404);
      expect(deps.calls).toBe(0);
    }
  });

  it("serves the hourly offers when allowed, and judges the key before the store is opened", async () => {
    const deps = store(ON);
    const res = await call(deps, "/baremetal/v1/zones/fr-par-2/offers?subscription_period=hourly");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { offers: unknown[] }).offers.length).toBeGreaterThan(0);
    const before = deps.calls;
    const real = "11111111-2222-4333-8444-555555555555"; // a UUID-shaped key is a real key's shape: the fake refuses it
    for (const headers of [{}, { "x-auth-token": "" }, { "x-auth-token": real }]) expect((await fakeScalewayHandler(new Request(`${BASE}/baremetal/v1/zones/fr-par-2/offers`, { headers }), deps)).status).toBe(401);
    expect(deps.calls).toBe(before);
  });

  it("refuses a body over 64 KiB with 413 before parsing it", async () => {
    const deps = store(ON);
    const declared = await call(deps, "/iam/v1alpha1/ssh-keys", { method: "POST", headers: { ...AUTH, "content-type": "application/json", "content-length": String(MAX_BODY_BYTES + 1) }, body: "{}" });
    expect(declared.status).toBe(413);
    expect(deps.calls).toBe(0);
    expect((await call(deps, "/iam/v1alpha1/ssh-keys", { method: "POST", body: "{}" })).status).toBe(400);
  });
});
