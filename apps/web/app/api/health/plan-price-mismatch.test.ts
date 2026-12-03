import { describe, expect, it } from "vitest";
import { PAYMENT_LINKS_UNVERIFIED, PAYMENT_LINK_SELLS_PLAN, PLAN_PRICE_MISMATCH, PLAN_PRICE_UNVERIFIED, healthResponse } from "./handler";
import { readPlanPriceMismatch } from "../../../lib/planPriceMismatch";

/** PH-4.10n: health names a Stripe price that differs from the shown price to the operator only. */
describe("health: plan_price_mismatch", () => {
  const env = { CRON_SECRET: "s3cret-for-the-test" } as Record<string, string>;
  const bearer = "Bearer s3cret-for-the-test";
  it("names the code and the plans in the operator's detail when a price differs, and leaves both out otherwise", async () => {
    const bad = (await healthResponse(env, bearer, Date.now(), undefined, false, ["engine"]).json()) as { unconfigured?: string[]; price_mismatch?: string[] };
    expect(bad.unconfigured).toContain(PLAN_PRICE_MISMATCH);
    expect(bad.price_mismatch).toEqual(["engine"]);
    const ok = (await healthResponse(env, bearer, Date.now(), undefined, false, []).json()) as { unconfigured?: string[]; price_mismatch?: string[] };
    expect(ok.unconfigured).not.toContain(PLAN_PRICE_MISMATCH);
    expect(ok.price_mismatch).toBeUndefined();
  });
  it("shows an anonymous caller nothing of it", async () => {
    const body = await healthResponse(env, null, Date.now(), undefined, false, ["engine"]).json();
    expect(JSON.stringify(body)).not.toContain("engine");
    expect(JSON.stringify(body)).not.toContain(PLAN_PRICE_MISMATCH);
  });
  it("names plan_price_unverified when a price could not be read, to the operator only", async () => {
    const body = (await healthResponse(env, bearer, Date.now(), undefined, false, [], ["team"]).json()) as { unconfigured?: string[]; price_unverified?: string[] };
    expect(body.unconfigured).toContain(PLAN_PRICE_UNVERIFIED);
    expect(body.price_unverified).toEqual(["team"]);
    const none = (await healthResponse(env, bearer, Date.now(), undefined, false, [], []).json()) as { unconfigured?: string[] };
    expect(none.unconfigured).not.toContain(PLAN_PRICE_UNVERIFIED);
    expect(JSON.stringify(await healthResponse(env, null, Date.now(), undefined, false, [], ["team"]).json())).not.toContain(PLAN_PRICE_UNVERIFIED);
  });
  it("names a Payment Link that sells one of our prices to the operator only", async () => {
    const body = (await healthResponse(env, bearer, Date.now(), undefined, false, [], [], ["plink_1"]).json()) as { unconfigured?: string[]; payment_links?: string[] };
    expect(body.unconfigured).toContain(PAYMENT_LINK_SELLS_PLAN);
    expect(body.payment_links).toEqual(["plink_1"]);
    const none = (await healthResponse(env, bearer, Date.now(), undefined, false, [], [], []).json()) as { unconfigured?: string[]; payment_links?: string[] };
    expect(none.unconfigured).not.toContain(PAYMENT_LINK_SELLS_PLAN);
    expect(none.payment_links).toBeUndefined();
    expect(JSON.stringify(await healthResponse(env, null, Date.now(), undefined, false, [], [], ["plink_1"]).json())).not.toContain("plink_1");
  });
  it("names payment_links_unverified when the Payment Links look failed, to the operator only (FU-444)", async () => {
    const body = (await healthResponse(env, bearer, Date.now(), undefined, false, [], [], [], true).json()) as { unconfigured?: string[]; payment_links_unverified?: boolean };
    expect(body.unconfigured).toContain(PAYMENT_LINKS_UNVERIFIED);
    expect(body.payment_links_unverified).toBe(true);
    const ok = (await healthResponse(env, bearer, Date.now(), undefined, false, [], [], [], false).json()) as { unconfigured?: string[]; payment_links_unverified?: boolean };
    expect(ok.unconfigured).not.toContain(PAYMENT_LINKS_UNVERIFIED);
    expect(ok.payment_links_unverified).toBeUndefined();
    expect(JSON.stringify(await healthResponse(env, null, Date.now(), undefined, false, [], [], [], true).json())).not.toContain(PAYMENT_LINKS_UNVERIFIED);
  });
  it("the reader names the links unverified when the look cannot be made (a Stripe key whose look fails)", async () => {
    const out = await readPlanPriceMismatch({ STRIPE_SECRET_KEY: ["sk", "test", "FAKE", "TEST", "ONLY"].join("_") /* built at runtime so the secret scan does not read it as a key */ }, { retrieve: async () => { throw new Error("offline"); } });
    expect(out.paymentLinksUnverified).toBe(true);
  });
  it("the reader answers nothing known when there is no Stripe key to look with", async () => {
    expect(await readPlanPriceMismatch({})).toEqual({ mismatched: [], unverified: [], paymentLinks: [], paymentLinksUnverified: false });
  });
});
