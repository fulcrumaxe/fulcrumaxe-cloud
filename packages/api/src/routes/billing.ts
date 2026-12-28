import { FORGE_CLOSED_CODE, FORGE_CLOSED_SENTENCE } from "@fx/db/src/forgeIntake.js";
import type { Pool } from "pg";
import { z } from "zod";
import { createCheckoutSession, defaultStripeClient, enginePlanOffered, getBillingPortalUrl, planPriceRefused, type PriceKey, setAccountBudgets, setEngineQuantity, type StripeLike } from "@fx/billing";
import { enginePricePerMonthUsd, getBudgets, getUsage, isPlanId } from "@fx/spend";
import { countLiveEngines } from "@fx/core/src/onboarding/liveEngines.js";
import { ENGINE_BILLING_MAX, readEngineBilling } from "@fx/core/src/onboarding/engineBilling.js";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import type { RouteContext, RouteEntry } from "../registry.js";
import { SESSION_LIMITS } from "../ratelimit/session.js";
import { ApiError } from "../errors.js";
import { platformOpsPool } from "../sse/pools.js";
import { readMachineSpend } from "../machines/spend.js";
import { surfaceGateDeps } from "../surfaceGate.js";
import { surfaceFlags } from "@fx/features/src/surfaceRead.js";

/** D#31 API-7e: `{ url }` and nothing else -- never a Stripe session id, customer id or key. */
export const billingLinkResponseSchema = z.object({ url: z.string().url() });
/** The checkout answer: `added: true` marks an item added to the existing subscription (the url is then this app's own success path, not a Stripe page); absent for a real Checkout link. `already_held: true`: a hosted plan add that found this exact plan already on the subscription, or an engine checkout that found at least that many engines held (nothing was written). */
export const checkoutSessionResponseSchema = z.object({ url: z.string().url(), added: z.literal(true).optional(), already_held: z.literal(true).optional() });

const portalSessionBodySchema = z.object({ return_path: z.string().optional(), flow: z.enum(["change_plan"]).optional() }).strict();
const checkoutSessionBodySchema = z.object({ plan: z.string(), success_path: z.string(), cancel_path: z.string(), quantity: z.number().int().optional() }).strict();
const engineQuantityBodySchema = z.object({ quantity: z.number().int() }).strict();

/** Test seam: the Stripe client and the platform_ops pool the billing service runs on. */
export const billingLinkDeps: { getStripe: () => StripeLike; getPlatformOpsPool: () => Pool } = {
  getStripe() {
    if (!process.env.STRIPE_SECRET_KEY) {
      throw new ApiError(503, "billing_not_configured", "billing is not configured");
    }
    return defaultStripeClient();
  },
  getPlatformOpsPool: platformOpsPool,
};

/**
 * Maps the billing service's closed `reason` list onto the API error table.
 * Every message is fixed text: nothing from Stripe (or the caller) is
 * forwarded, so no Stripe identifier can reach an error body.
 */
function billingLinkError(reason: string): ApiError {
  switch (reason) {
    case "no_stripe_customer":
      return new ApiError(409, "no_billing_account", "this account has no billing account yet");
    case "already_subscribed":
      return new ApiError(409, "already_subscribed", "this account already has this plan");
    case "no_subscription":
      return new ApiError(409, "no_subscription", "this account has no paying subscription yet; choose the Engine plan to start one");
    case "subscription_not_paying":
      return new ApiError(409, "subscription_not_paying", "the subscription is not being paid right now; settle the payment in the billing portal first");
    case "engine_quantity_in_use":
      return new ApiError(409, "engine_quantity_in_use", "more engines are running than that quantity; park or stop an engine first");
    case "payment_pending":
      return new ApiError(402, "payment_pending", "a change to this subscription is waiting for payment, or the provider could not collect it, so this change was not applied; update your payment method in the billing portal and try again once it settles");
    case "invalid_quantity":
      return new ApiError(422, "invalid_quantity", "the quantity must be a whole number from 1 to 100");
    case "invalid_return_url":
      return new ApiError(422, "invalid_return_url", "a return path was not accepted");
    case "plan_price_updating":
      return new ApiError(409, "plan_price_updating", "This plan's price is being updated; try again shortly.");
    case "invalid_plan":
      return new ApiError(422, "invalid_plan", "the plan is not available");
    case "hosted_plan_unavailable":
      // Not a provider outage: this deployment has no price for that hosted plan, so it is not sold here.
      return new ApiError(422, "hosted_plan_unavailable", "this plan is not available on this deployment");
    case "forge_closed":
      return new ApiError(409, FORGE_CLOSED_CODE, FORGE_CLOSED_SENTENCE);
    case "account_not_found":
      return new ApiError(404, "not_found", "not found");
    case "tax_unavailable":
      // Stripe could not calculate tax: no untaxed checkout is opened in its place.
      return new ApiError(503, "tax_unavailable", "tax could not be calculated for this purchase, so nothing was charged");
    default:
      // stripe_unavailable and anything unexpected: one body, no detail.
      return new ApiError(502, "internal_error", "the billing provider is unavailable");
  }
}

/**
 * PH-4.10n: a plan whose Stripe price no longer equals the shown price is not sold, and its quantity is not changed, until the two agree again.
 * Existing subscriptions are untouched (this runs only where a new charge would start). A price that cannot be read refuses nothing HERE (a Checkout redirect shows Stripe's own price first); the in-app charges inside @fx/billing do refuse until the price is verified.
 */
async function refuseWhilePriceDiffers(stripe: StripeLike, key: string): Promise<void> {
  if (key !== "engine" && !isPlanId(key)) return;
  const retrieve = stripe.prices?.retrieve;
  const reader = retrieve ? { retrieve: (id: string) => retrieve.call(stripe.prices, id) } : null;
  if (await planPriceRefused(reader, key as PriceKey)) throw billingLinkError("plan_price_updating");
}

function billingCtx(ctx: RouteContext) {
  return {
    pool: billingLinkDeps.getPlatformOpsPool(),
    principal: { accountId: ctx.principal.accountId, userId: ctx.principal.userId },
  };
}

const linkRoute: Pick<RouteEntry, "method" | "minRole" | "idempotency" | "rateClass"> = {
  method: "POST",
  // principals omitted -> session-only: a token never opens a billing link.
  minRole: "owner",
  idempotency: "never",
  rateClass: "write",
};

const linkErrors = {
  "409": "`no_billing_account` (portal: the account has no Stripe customer yet), `already_subscribed` (checkout: the account already has this plan), `no_subscription`, `subscription_not_paying` (the stored standing is past due, unpaid, incomplete or paused, or its ids are missing) `engine_quantity_in_use` (engine quantity) or `plan_price_updating` (checkout and engine quantity: the plan's Stripe price differs from the shown price, so no new charge starts until they agree; existing subscriptions are untouched).",
  "402": "`payment_pending` (engine quantity, an item added to the subscription, or a checkout: an earlier change is still waiting for payment, or the charge for this change was not collected, so nothing changed).",
  "422": "`invalid_return_url` (a path that is not a plain absolute path on this app), `invalid_plan`, `hosted_plan_unavailable` (a hosted plan that has no price configured on this deployment) or `invalid_quantity`.",
  "502": "`internal_error`: the billing provider could not be reached. No detail is returned.",
  "503": "`billing_not_configured`: Stripe is not set up on this deployment, or `tax_unavailable`: Stripe could not calculate tax for the purchase, so nothing was charged.",
};

const budgetUsageSchema = z.object({
  spent_usd: z.number(),
  reserved_usd: z.number(),
  limit_usd: z.number(),
});

/** D#31 API-7a: the month so far per budget. `spent_usd` is settled only, `reserved_usd` is open reservations only. */
export const usageResponseSchema = z.object({
  period_start: z.string(),
  // D#893 PR-8b: the three budget lines and the compute notice are the hosted plans' own figures. An account without the hosted_plans surface gets none of them (the keys are absent, not zero); the two api-equivalent figures below stay.
  model: budgetUsageSchema.optional().describe("Absent for an account without the hosted_plans surface."),
  foreground_compute: budgetUsageSchema.optional().describe("Absent for an account without the hosted_plans surface."),
  background_compute: budgetUsageSchema.optional().describe("Absent for an account without the hosted_plans surface."),
  // D#6 R2b-5a: the API-equivalent of this month's runs on the person's own machine. Information; never part of any budget above.
  own_plan_api_equivalent_usd: z.number().describe("What this month's runs on the person's own machine would have cost at API prices. Information, never spend, and not part of any budget above. The same figure the stats endpoint calls runner_api_equivalent_usd (named differently there because the stats key guard refuses keys containing plan)."),
  engine_api_equivalent_usd: z.number().describe("What this month's usage of the person's own engine (the tokens it reported, priced by the cloud) would have cost at API prices. Information, never spend, and not part of any budget above."),
  // D#483 S5-k3: derived on every read, never stored; it pauses nothing.
  compute_notice: z
    .object({ code: z.enum(["compute_allowance_80"]), message: z.string() })
    .nullable()
    .optional()
    .describe("Set from 80% of a compute budget's cap until that budget reaches its cap, then null (the pause shows instead). A notice only: it never pauses work or denies a start. Computed from this month's usage on each read, so a higher cap or a new month removes it. Absent for an account without the hosted_plans surface."),
});

/** `model_usd_month` of 0 means "not set" (the column default). */
export const budgetsResponseSchema = z.object({
  model_usd_month: z.number(),
  foreground_compute_usd_month: z.number(),
  background_compute_usd_month: z.number(),
  compute_cap_usd_month: z.number(),
  plan: z.string(),
  hosted_plan_paid: z.boolean().describe("Whether a hosted plan is paid for. False: `plan` is the entry tier the account gets once one is paid, and hosted runs are refused until then."),
});

/** The column is numeric(10, 2): a third decimal would be rounded silently, so refuse it instead. */
function isWholeCents(v: number): boolean {
  return Math.abs(v * 100 - Math.round(v * 100)) < 1e-6;
}

/**
 * D#31 API-7d: `model_usd_month` is the only settable budget (1.00 to 100000.00, at most 2 decimals).
 * Any other key is refused by the handler -- a `compute_*` key with `not_settable`, because compute
 * budgets are derived from the plan at Launch -- so unknown keys are let through parsing to be named there.
 */
const patchBudgetsBodySchema = z
  .object({
    model_usd_month: z
      .number()
      .min(1)
      .max(100000)
      .refine(isWholeCents, "model_usd_month takes at most 2 decimal places")
      // null clears the budget back to "not set" (stored as 0, the same as an account that never set one).
      .nullable()
      .optional(),
  })
  .catchall(z.unknown());

const readRoute: Pick<RouteEntry, "method" | "principals" | "minRole" | "scope" | "idempotency" | "rateClass"> = {
  method: "GET",
  principals: ["session", "token"],
  minRole: "member",
  scope: "read",
  idempotency: "never",
  rateClass: "read",
};

/** D#845 ON-22c: the Engine row of Budget & billing. One read of synced rows; the billing provider is never called. */
export const engineBillingResponseSchema = z.object({
  offered: z.boolean().describe("False when the plan data carries no Engine plan or no engine price is configured: the row is hidden."),
  price_usd_month: z.number().nullable().describe("The Engine plan's price per live engine a month, from the plan data; null when it is not offered."),
  paid_quantity: z.number().int().describe("Engines the subscription pays for, as last synced; 0 for an ended plan."),
  live_count: z.number().int().describe("Engines live now."),
  min_quantity: z.number().int().describe("The lowest total a change may ask for: the engines live now, and at least 1."),
  max_quantity: z.number().int(),
  state: z.enum(["none", "active", "past_due", "not_paying", "ended"]),
  ended_at: z.string().nullable().describe("When the subscription ended (the synced `subscription_ended_at`); null when it has not, or the grace period ran out first."),
  can_change: z.boolean().describe("True for the account owner on a session. The change routes stay owner-only whatever this says."),
  as_of: z.string().nullable().describe("When the subscription was last synced from the provider; null before the first sync."),
  over_paid: z.boolean().describe("FU-187: more engines are running than the subscription pays for. Shown to owners and admins only: always false for a member, who is told nothing they cannot act on."),
  over_paid_since: z.string().nullable().describe("When the billing sync first recorded that the paid engines fell below the engines running; null for a member, or when no such record exists."),
});

const usageTokens = {
  input_tokens: z.string().describe("Whole tokens, as a decimal string."),
  output_tokens: z.string(),
  cache_read_tokens: z.string(),
  cache_write_tokens: z.string(),
};
const usd = z.number().nullable().describe("What these tokens would cost at API prices, from the cloud's own price table; null when none of them has a price. Never billed.");
/** D#845 MC-11b: the machine figures of Budget & billing, answered whole: the page prints them and does no arithmetic. */
export const machineSpendResponseSchema = z.object({
  period_start: z.string(),
  period_end: z.string(),
  as_of: z.string().describe("The moment these figures were read."),
  servers: z.object({
    note: z.string().describe("Says these are estimates and who bills them."),
    estimate_note: z.string().nullable().describe("Set when any listed server is an estimate (made before its hourly IPv4 price was recorded); says why."),
    totals: z.array(z.object({ currency: z.string(), amount: z.string() })).describe("Per currency, from the servers that have a stamped price."),
    unpriced_count: z.number().int().describe("Servers with no stamped price: listed, and left out of the totals."),
    servers: z.array(z.object({
      id: z.string().uuid(), name: z.string(), server_type: z.string().nullable(), location: z.string().nullable(), running: z.boolean(),
      hours: z.string().describe("Hours billed this month: running time rounded up to whole started hours."), currency: z.string(), cost: z.string().nullable().describe("min(hours x hourly, monthly) + min(hours x IPv4 hourly, IPv4 monthly), gross, four decimals; null with no stamped price."),
      estimate: z.boolean().describe("True when its IPv4 is counted at the full monthly price because no hourly IPv4 price was recorded for it."),
    })).nullable().describe("The per-server rows. Owners and admins only: a member gets null here and still gets the totals."),
  }),
  usage: z.object({
    note: z.string(),
    ...usageTokens,
    api_equivalent_usd: usd,
    priced: z.boolean().describe("False when some tokens are on a model with no price, so the dollars cover the priced part only."),
    machines: z.array(z.object({
      runner_id: z.string().uuid(), name: z.string().nullable(), ...usageTokens, api_equivalent_usd: usd, priced: z.boolean(),
      sign_in_kind: z.enum(["subscription", "api_key", "unknown"]).describe("How Claude is signed in on this machine now, derived from its registration and its latest hello; never stored."),
      paid_note: z.string().nullable().describe("Who pays for this machine's usage: a plan (shown at API prices for comparison) or the person's API key; null when the sign-in kind is unknown."),
      projects: z.array(z.object({ repo_id: z.string().uuid().nullable(), name: z.string().nullable().describe("owner/name; null for a project that was removed."), ...usageTokens, api_equivalent_usd: usd, priced: z.boolean() })),
    })),
  }),
});

export const billingRoutes: RouteEntry[] = [
  {
    method: "GET",
    // principals omitted -> session-only, like the Engine row beside it.
    minRole: "member",
    idempotency: "never",
    rateClass: "read",
    path: "/api/v1/billing/machines",
    operationId: "getMachineSpend",
    summary: "This month's machine figures: servers we rented and Claude usage on the account's machines",
    description:
      "Session only, any member. `servers` is min(billed hours x hourly, monthly) + min(billed hours x IPv4 hourly, IPv4 monthly) for each Hetzner Cloud server we created, with running time rounded up to whole started hours as Hetzner bills it, from the gross prices stamped when it was made, estimated from the list price (Hetzner bills the person directly); a server made before the hourly IPv4 price was recorded counts its IPv4 at the monthly price and is marked an estimate; totals are per currency and a server with no stamped price is listed and left out. The per-server rows (name, size, location) are for owners and admins only: a member gets `servers.servers` null and the totals. `usage` is the tokens the machines reported this UTC month, by machine and project, with what they would cost at API prices from the cloud's own price table (information, never billed). No provider call is made. The page prints these figures as they are.",
    responseSchema: machineSpendResponseSchema,
    async handler(ctx) {
      const { accountId, userId } = ctx.principal;
      // Server names, sizes and locations are owner/admin-only everywhere else (GET /machine-servers/{id}); a member sees the totals only.
      const includeServerRows = ctx.principal.kind === "session" && (ctx.principal.role === "owner" || ctx.principal.role === "admin");
      return withTenant(ctx.pool, accountId, userId, (client) => readMachineSpend(client, accountId, { includeServerRows }));
    },
  },
  {
    method: "GET",
    // principals omitted -> session-only: the owner flag belongs to a signed-in person.
    minRole: "member",
    idempotency: "never",
    rateClass: "read",
    path: "/api/v1/billing/engine",
    operationId: "getEngineBilling",
    summary: "The account's Engine plan: price, engines paid for and live, standing",
    description:
      "Session only, any member. Read from the account's synced billing rows and the engines live now: no billing-provider call is made. `state` is `none` (no engines paid for), `active`, `past_due` (inside the seven day grace), `not_paying` (unpaid, incomplete, paused, or its ids are missing) or `ended`. `min_quantity` is the engines live now (at least 1), `max_quantity` is 100. `over_paid` is true when more engines run than are paid for (owners and admins only; false for a member). `can_change` is true for the owner. A change shows here once the provider confirms it.",
    responseSchema: engineBillingResponseSchema,
    async handler(ctx) {
      const { accountId, userId } = ctx.principal;
      const view = await withTenant(ctx.pool, accountId, userId, (client) => readEngineBilling(client, accountId));
      if (!view) throw new ApiError(404, "not_found", "not found");
      const seesShortfall = ctx.principal.kind === "session" && (ctx.principal.role === "owner" || ctx.principal.role === "admin");
      const offered = enginePlanOffered();
      // The price is shown only when the plan is offered: a configured price with no engine price id would otherwise leak a number for a hidden row.
      const price = offered ? enginePricePerMonthUsd() : null;
      return {
        offered,
        price_usd_month: price,
        paid_quantity: view.paid_quantity,
        live_count: view.live_count,
        min_quantity: Math.max(view.live_count, 1),
        max_quantity: ENGINE_BILLING_MAX,
        state: view.state,
        ended_at: view.ended_at,
        can_change: ctx.principal.kind === "session" && ctx.principal.role === "owner",
        as_of: view.as_of,
        over_paid: seesShortfall && view.over_paid,
        over_paid_since: seesShortfall ? view.over_paid_since : null,
      };
    },
  },
  {
    ...readRoute,
    path: "/api/v1/usage",
    operationId: "getUsage",
    summary: "This month's spend per budget",
    responseSchema: usageResponseSchema,
    handler: async (ctx) => {
      const usage = await getUsage(ctx);
      // D#893 PR-8b (FU-462): this read stays open to every account because the engine's own figures live here, but an account without hosted plans must not see the hosted budget lines.
      const hosted = surfaceFlags(await surfaceGateDeps.read(ctx.pool, ctx.principal.accountId)).hosted_plans === true;
      if (hosted) return usage;
      return { period_start: usage.period_start, own_plan_api_equivalent_usd: usage.own_plan_api_equivalent_usd, engine_api_equivalent_usd: usage.engine_api_equivalent_usd };
    },
  },
  {
    ...readRoute,
    path: "/api/v1/budgets",
    operationId: "getBudgets",
    summary: "The account's monthly budgets",
    responseSchema: budgetsResponseSchema,
    handler: (ctx) => getBudgets(ctx),
  },
  {
    method: "PATCH",
    // principals omitted -> session-only.
    minRole: "admin",
    idempotency: "optional",
    rateClass: "write",
    path: "/api/v1/budgets",
    operationId: "updateBudgets",
    summary: "Set or remove the monthly model budget (owner or admin, session only)",
    description:
      "Body `{ model_usd_month }`: 1.00 to 100000.00, at most 2 decimals, or `null` to remove the budget and return to \"not set\" (the `GET /budgets` value is then 0, exactly as for an account that never set one). Compute budgets are set by the plan and cannot be changed: any `compute_*` key is a 422 with `not_settable`. Each accepted request writes one audit row, even when the value is unchanged. Returns the budgets in the `GET /budgets` shape.",
    extraResponses: { "422": "`validation_failed` with `details` naming each bad key; a `compute_*` key has code `not_settable`." },
    bodySchema: patchBudgetsBodySchema,
    responseSchema: budgetsResponseSchema,
    async handler(ctx, input) {
      const body = input.body as z.infer<typeof patchBudgetsBodySchema>;
      const details: { path: string; code: string }[] = [];
      for (const key of Object.keys(body)) {
        if (key === "model_usd_month") continue;
        details.push({ path: key, code: key.startsWith("compute_") ? "not_settable" : "unrecognized_keys" });
      }
      if (body.model_usd_month === undefined) details.push({ path: "model_usd_month", code: "invalid_type" });
      if (details.length > 0) throw new ApiError(422, "validation_failed", "request failed validation", details);

      const result = await setAccountBudgets(billingCtx(ctx), {
        accountId: ctx.principal.accountId,
        modelUsdMonth: body.model_usd_month ?? 0,
      });
      if (!result.ok) throw billingLinkError(result.reason);
      return getBudgets(ctx);
    },
  },
  {
    ...linkRoute,
    path: "/api/v1/billing/portal-session",
    sessionLimit: SESSION_LIMITS.stripe,
    operationId: "createPortalSession",
    summary: "A Stripe billing-portal link for the account",
    description:
      "Session only, owner only. `return_path` is a plain absolute path on this app (default `/billing`), never a URL. `flow: \"change_plan\"` opens the portal on the plan-change screen for the account's own subscription (the ordinary portal when the account has none, or when the portal is not set up to allow plan changes). Returns only the portal `url`.",
    extraResponses: linkErrors,
    bodySchema: portalSessionBodySchema,
    responseSchema: billingLinkResponseSchema,
    async handler(ctx, input) {
      const body = input.body as z.infer<typeof portalSessionBodySchema>;
      const stripe = billingLinkDeps.getStripe();
      const result = await getBillingPortalUrl(billingCtx(ctx), {
        accountId: ctx.principal.accountId,
        returnUrl: body.return_path ?? "/billing",
        ...(body.flow === "change_plan" ? { flow: "subscription_update" as const } : {}),
        stripe,
      });
      if (!result.ok) throw billingLinkError(result.reason);
      return { url: result.url };
    },
  },
  {
    ...linkRoute,
    path: "/api/v1/billing/checkout-session",
    sessionLimit: SESSION_LIMITS.stripe,
    operationId: "createCheckoutSession",
    summary: "A Stripe Checkout link to subscribe to a plan",
    description:
      "Session only, owner only. Plans are sold only through Checkout Sessions this route creates; it never accepts or returns a Payment Link. `success_path` and `cancel_path` are plain absolute paths on this app. `plan` is a hosted plan or `engine` (with `quantity`, 1 to 100). An account that already has a paying subscription never gets a second one: the plan or the engines join it as an item and the answer is the success path. An engine checkout on a subscription that already holds engines sets the total to the larger of what it holds and `quantity`, and writes nothing when nothing is raised. Returns the `url`, and `added: true` when the plan or engines joined or were raised on the existing subscription, or `already_held: true` when a hosted plan, or at least the engines asked for, were already on it and nothing was written (the `url` is then the success path, not a Checkout page).",
    extraResponses: linkErrors,
    bodySchema: checkoutSessionBodySchema,
    responseSchema: checkoutSessionResponseSchema,
    async handler(ctx, input) {
      const body = input.body as z.infer<typeof checkoutSessionBodySchema>;
      const stripe = billingLinkDeps.getStripe();
      await refuseWhilePriceDiffers(stripe, body.plan);
      const result = await createCheckoutSession(billingCtx(ctx), {
        accountId: ctx.principal.accountId,
        plan: body.plan,
        ...(body.quantity !== undefined ? { quantity: body.quantity } : {}),
        successPath: body.success_path,
        cancelPath: body.cancel_path,
        stripe,
      });
      if (!result.ok) throw billingLinkError(result.reason);
      return { url: result.url, ...(result.itemAdded ? { added: true as const } : {}), ...(result.alreadyHeld ? { already_held: true as const } : {}) };
    },
  },
  {
    ...linkRoute,
    path: "/api/v1/billing/engine-quantity",
    sessionLimit: SESSION_LIMITS.stripe,
    operationId: "setEngineQuantity",
    summary: "Set how many engines the subscription pays for",
    description:
      "Session only, owner only. `quantity` is the new total, 1 to 100. A total below the number of engines running now is refused with 409 `engine_quantity_in_use` (park or stop an engine first); a lowering is allowed while the engine price on file differs from the shown price, a raise is not (409 `plan_price_updating`); an account with no paying subscription gets 409 `no_subscription` and buys its first engines through the checkout route with `plan: \"engine\"`. The change is billed by the provider's own proration and shows in the account once the provider confirms it.",
    extraResponses: linkErrors,
    bodySchema: engineQuantityBodySchema,
    responseSchema: z.object({ quantity: z.number().int() }),
    async handler(ctx, input) {
      const body = input.body as z.infer<typeof engineQuantityBodySchema>;
      const stripe = billingLinkDeps.getStripe();
      // A lowering can only reduce what is charged, so a price mismatch never blocks it; a raise still waits for the price to agree (and @fx/billing checks the item's own price again).
      const { accountId, userId } = ctx.principal;
      const current = await withTenant(ctx.pool, accountId, userId, (client) => readEngineBilling(client, accountId));
      const lowering = current !== null && current.paid_quantity > 0 && body.quantity < current.paid_quantity;
      if (!lowering) await refuseWhilePriceDiffers(stripe, "engine");
      const result = await setEngineQuantity(billingCtx(ctx), {
        accountId: ctx.principal.accountId,
        quantity: body.quantity,
        stripe,
        liveEngines: () => countLiveEngines({ pool: ctx.pool, principal: { accountId: ctx.principal.accountId, userId: ctx.principal.userId } }),
      });
      if (!result.ok) throw billingLinkError(result.reason);
      return { quantity: body.quantity };
    },
  },
];
