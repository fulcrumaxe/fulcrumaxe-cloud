import type { PriceReader } from "@fx/billing";

/**
 * PH-4.10n: the plans whose Stripe price differs from the plan data, for the operator's detailed health call. Reads only prices (the restricted reconcile key
 * when set, else the account's own Stripe key) and caches the verdict for a few minutes, so a busy health probe costs nothing. A missing key or a failed look answers "nothing known"; a price the key may not read is named `unverified`: health must not fail because it could not look, and the billing routes judge for themselves.
 */
export async function readPlanPriceMismatch(env: Record<string, string | undefined>, reader?: PriceReader | null): Promise<{ mismatched: string[]; unverified: string[] }> {
  try {
    const billing = await import("@fx/billing");
    let source = reader ?? null;
    if (!source) {
      const key = env.STRIPE_RECONCILE_KEY || env.STRIPE_SECRET_KEY;
      if (!key) return { mismatched: [], unverified: [] };
      const client = billing.reconcileStripeClient(key);
      source = { retrieve: (id: string) => client.prices.retrieve(id) };
    }
    const checked = await billing.checkPlanPrices(source);
    return { mismatched: checked.mismatched, unverified: billing.planPricesUnverified() };
  } catch {
    // fx-swallow-ok: a failed look is "no mismatch known"; the health answer stays what it was
    return { mismatched: [], unverified: [] };
  }
}
