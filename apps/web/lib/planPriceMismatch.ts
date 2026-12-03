import type { PriceReader } from "@fx/billing";

/**
 * PH-4.10n: the plans whose Stripe price differs from the plan data, for the operator's detailed health call. Reads only prices (the restricted reconcile key
 * when set, else the account's own Stripe key) and caches the verdict for a few minutes, so a busy health probe costs nothing. A missing key or a failed look answers "nothing known"; a price the key may not read is named `unverified`: health must not fail because it could not look, and the billing routes judge for themselves.
 */
export async function readPlanPriceMismatch(env: Record<string, string | undefined>, reader?: PriceReader | null): Promise<{ mismatched: string[]; unverified: string[]; paymentLinks: string[]; paymentLinksUnverified: boolean }> {
  try {
    const billing = await import("@fx/billing");
    let source = reader ?? null;
    let linkSource: Parameters<typeof billing.checkPaymentLinks>[0] = null;
    if (!source) {
      const key = env.STRIPE_RECONCILE_KEY || env.STRIPE_SECRET_KEY;
      if (!key) return { mismatched: [], unverified: [], paymentLinks: [], paymentLinksUnverified: false };
      const client = billing.reconcileStripeClient(key);
      source = { retrieve: (id: string) => client.prices.retrieve(id) };
      linkSource = client;
    }
    const checked = await billing.checkPlanPrices(source);
    // PH-4.10q: the same look also names any Payment Link that sells one of our prices (every configured price, not only site-kit's).
    const links = await billing.checkPaymentLinks(linkSource);
    return { mismatched: checked.mismatched, unverified: billing.planPricesUnverified(), paymentLinks: links.linkIds, paymentLinksUnverified: links.unverified };
  } catch {
    // fx-swallow-ok: a failed price look is "no mismatch known"; the Payment Links guard fails closed (FU-444), so it is named unverified
    return { mismatched: [], unverified: [], paymentLinks: [], paymentLinksUnverified: true };
  }
}
