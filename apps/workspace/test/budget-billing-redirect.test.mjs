// apps/workspace/test/budget-billing-redirect.test.mjs
//
// PH-4.9 F4 (CWE-601): a billing redirect leaves only for Stripe's Checkout or portal host, or this app's own origin.
import { describe, expect, it, vi } from "vitest";

vi.mock("../shell/core/cloud-live.js", () => ({ on: () => () => {}, onRefresh: () => () => {} }));
globalThis.window = { FULC: { register: () => {} } };
const { isBillingRedirect, BILLING_REDIRECT_HOSTS } = await import("../apps/budget-billing/budget-billing-app.js");

const ORIGIN = "https://app.example.test";

describe("isBillingRedirect()", () => {
  it("names exactly the two Stripe hosts", () => {
    expect(BILLING_REDIRECT_HOSTS).toEqual(["checkout.stripe.com", "billing.stripe.com"]);
  });

  it.each([
    "https://checkout.stripe.com/c/pay/cs_test_123#frag",
    "https://billing.stripe.com/p/session/test_abc",
    "https://app.example.test/?billing=ok",
    "https://app.example.test",
  ])("follows %s", (url) => {
    expect(isBillingRedirect(url, ORIGIN)).toBe(true);
  });

  it.each([
    "https://evil.test/",
    "https://checkout.stripe.com.evil.test/",
    "https://evilcheckout.stripe.com/",
    "https://stripe.com/",
    "https://js.stripe.com/v3",
    "https://checkout.stripe.com@evil.test/",
    "https://user:pw@checkout.stripe.com/",
    "https://checkout.stripe.com:8443/",
    "http://checkout.stripe.com/",
    "http://app.example.test/",
    "javascript:alert(1)",
    "//checkout.stripe.com/",
    "/relative",
    "",
    "not a url",
  ])("refuses %s", (url) => {
    expect(isBillingRedirect(url, ORIGIN)).toBe(false);
  });

  it("refuses a non-string and an own-origin exception off https", () => {
    for (const v of [undefined, null, 42, {}, ["https://checkout.stripe.com/"]]) expect(isBillingRedirect(v, ORIGIN)).toBe(false);
    expect(isBillingRedirect("http://127.0.0.1:3000/ok", "http://127.0.0.1:3000")).toBe(false);
    expect(isBillingRedirect("https://app.example.test/", undefined)).toBe(false);
  });
});

describe("the redirect sites follow the check and navigate to the parsed link", () => {
  it("the onboarding plan purchase and the budget screen both use isBillingRedirect and assign the parsed href", async () => {
    const { readFileSync } = await import("node:fs");
    for (const f of ["onboarding/onboarding-app.js", "budget-billing/budget-billing-app.js"]) {
      const src = readFileSync(new URL("../apps/" + f, import.meta.url), "utf8");
      expect(src, f).toContain("isBillingRedirect(");
      expect(src, f).toMatch(/location\.assign\(new URL\(\w+(\.url)?\)\.href\)/);
      expect(src, f).not.toMatch(/location\.assign\((url|res\.url)\)/);
    }
  });
});
