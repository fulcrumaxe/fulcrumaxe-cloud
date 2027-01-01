# @fx/billing

Stripe-backed billing for the hosted plans: a Stripe webhook handler, an
account status/plan state machine, and the pause/resume/close and
billing-portal/checkout-session service functions a Budget & Billing UI
calls. `package.json`'s `description` field summarizes it as Stripe
test-mode billing for the hosted plans, and the code matches that.

Sources:
- `packages/billing/package.json`
- `packages/billing/src/index.ts`
- `packages/billing/src/types.ts`
- `packages/billing/src/accountStatus.ts`
- `packages/billing/src/accountLifecycle.ts`
- `packages/billing/src/authorize.ts`
- `packages/billing/src/env.ts`
- `packages/billing/src/pg.ts`
- `packages/billing/src/returnUrl.ts`
- `packages/billing/src/stripeClient.ts`
- `packages/billing/src/webhook.ts`
- `packages/billing/src/subscriptionSync.ts`
- `packages/billing/src/priceMap.ts`
- `packages/billing/src/engineItems.ts`
- `packages/billing/src/priceCheck.ts`
- `packages/billing/src/hostedCheckout.ts`
- `packages/billing/src/audit.ts`
- `packages/billing/src/portalConfig.ts`
- `packages/billing/src/accountSettings.ts`
- `packages/billing/src/statusReasons.ts`
- `packages/billing/src/sitekit/webhook.ts`
- `packages/billing/src/sitekit/checkout.ts`
- `packages/billing/src/sitekit/entitlements.ts`
- `packages/billing/test/publicSurface.test.ts`
- `packages/db/migrations/0001_core.sql`
- `packages/db/migrations/0606_derived_account_status.sql`
- `packages/db/migrations/1048_engine_quantity.sql`

## What it does

`accounts.status` is a derived column:
`packages/db/migrations/0606_derived_account_status.sql` adds a
`BEFORE INSERT OR UPDATE` trigger (`accounts_derive_status`) that
computes it from five independent marker
columns (`past_due_since`, `owner_paused_at`, `partner_suspended_at`,
`platform_hold_at`, `key_broken_at`) plus `stripe_customer_id`, and
rejects any direct write to `status` that disagrees with the derived
value. `@fx/billing` never writes `status` itself; it writes the marker
columns for the holder it represents -- the signed Stripe webhook handler
(reacting to `checkout.session.completed`, `invoice.paid` and
`invoice.payment_failed`) writes `stripe_customer_id`, `plan`,
`compute_cap_usd_month` and `past_due_since`, while `pauseAccount`/
`resumeAccount` write only `owner_paused_at`. Everything else the package
exposes -- closing an account, and creating a Checkout Session or a
billing-portal link -- either reads that state or asks Stripe to redirect
the customer through the same webhook again.

## Public surface

`package.json` points `"main"`/`"types"`/`"exports"` at `src/index.ts`.
Unlike a plain `export *` barrel, `index.ts` explicitly lists what it
re-exports; a package-level test (`test/publicSurface.test.ts`) asserts
several internal functions are *not* on this list.

- `types.ts`: `BillingPrincipal`, `BillingCtx`
- `accountStatus.ts`: `AccountStatus`, `AccountPlan` (re-exported `PlanId` from `@fx/spend`), `StatusEvent`, `isLegalPlan(value)`, `nextAccountStatus(current, event)`, `IllegalStatusTransitionError`, `ReadAccountStatusInput`, `readAccountStatus(ctx, input)`
- `accountLifecycle.ts`: `LifecycleResult`, `PauseAccountInput`, `pauseAccount(ctx, input)`, `ResumeAccountInput`, `resumeAccount(ctx, input)`, `CloseAccountInput`, `closeAccount(ctx, input)`, `BillingPortalResult`, `GetBillingPortalUrlInput`, `getBillingPortalUrl(ctx, input)`, `CheckoutSessionResult`, `CreateCheckoutSessionInput`, `createCheckoutSession(ctx, input)`
- `accountDeletion.ts` (H6c, #1590): `ACCOUNT_CONFIRM_NAME_SQL`, `DELETION_GRACE_DAYS` (14), `DeletionResult`, `requestAccountDeletion(ctx, input)` and `cancelAccountDeletion(ctx, input)`. A request stamps the window (migration 1176), pauses the account and sets the Stripe subscription to end with its paid period; the cancel undoes exactly those three things. Nothing is deleted. While a request is open `resumeAccount` refuses with `deletion_pending`, and the account audit gains `account.delete_requested` and `account.delete_cancelled`.
- `statusReasons.ts`: `StatusReason`, `StatusReasonCode`, `StatusReasonAction`, `AccountBillingFacts`, `accountStatusReasons(facts)`, `AccountBillingSummary`, `ReadAccountBillingSummaryInput`, `readAccountBillingSummary(ctx, input)`
- `stripeClient.ts`: `StripeLike`, `STRIPE_UNAVAILABLE_RESULT`, `STRIPE_API_VERSION`, `NO_REFUNDS_STATEMENT`, `noRefundsCheckoutLine(termsUrl, privacyUrl?)`, `termsUrlFromEnv()`, `privacyUrlFromEnv()`, `defaultStripeClient()`
- `webhook.ts`: `StripeWebhookDeps`, `WebhookResponse`, `handleStripeWebhookRequest(rawBody, signatureHeader, deps)`
- `returnUrl.ts`: `buildValidatedReturnUrl(path, appOrigin)`
- `env.ts`: `requireEnv(name)`, `stripeSecretKeyFromEnv()`, `stripeWebhookSecretFromEnv()`, `appOriginFromEnv()`, `stripePriceIdFromEnv(plan)`
- `pg.ts`: `createPool(connectionString)`, `withPlatformOps(pool, fn)`
- `accountSettings.ts`: `AccountSettingResult`, `SetAccountBudgetsInput`, `setAccountBudgets(ctx, input)`, `SetSharePublicFiguresInput`, `setSharePublicFigures(ctx, input)`
- `statusReasons.ts` also exports `AccountBillingBoundaries`; `env.ts` also exports `assertStripePriceIdsConfigured(env?, options?)`, `PriceIdBootOptions`, `hostedPlanPriceConfigured(plan, env?)`, `HostedPlanUnavailableError`, `assertEnginePriceIdConfigured`, `stripeEnginePriceIdFromEnv`, `stripeEnginePriceIdsFromEnv`, `assertSitekitPriceIdsConfigured`, `stripeKeyIsLive`, `stripeReconcileKeyFromEnv`, `stripeSitekitPriceIdFromEnv`, `sitekitBundleCouponFromEnv`
- `engineItems.ts` (#1166, #1168): `setEngineQuantity(ctx, input)`, `enginePlanOffered()`, `MAX_ENGINE_QUANTITY` (100), and, since #1201, `raiseEngineToAtLeast`, `engineStanding`, `HELD_STATUSES`, `ENGINE_ACCOUNT_SQL` and `logEngineRefusal`; `portalConfig.ts` stays internal. `enginePricePerMonthUsd` is re-exported read-only from `@fx/spend` beside `listPlans`.
- `priceCheck.ts`: `checkPlanPrices`, `planPriceRefused`, `planPricesUnverified`, `PLAN_PRICE_MISMATCH`, `checkPaymentLinks`, `PAYMENT_LINK_SELLS_PLAN` and the `PriceKey`, `PriceReader`, `PlanPriceCheck` types (`audit.ts` and `hostedCheckout.ts` stay internal)
- `priceMap.ts`: the `PriceMap` type; `subscriptionSync.ts`: `NO_REFUNDS_POLICY_VERSION`; and `listPlans`/`Plan`, re-exported read-only from `@fx/spend`
- `sitekit/`: `isSetupPaid`, `isSyncEntitled`, `createSitekitCheckout`, `cancelSitekitSync`, `readSitekitBilling`, `SITEKIT_EXPECTED_SPEND`, `listSites`, `checkNoPaymentLinks`, `SITEKIT_PLANS`, `SITEKIT_PRICES_PROVISIONAL`
- `package.json` also exposes the subpath `@fx/billing/subscriptionSync`

Deliberately **not** re-exported from `index.ts`, even though each is a
real, importable export of its own file: `accountLifecycle.ts`'s
`resolveAccountByCustomerId` and `applyCheckoutCompletedInTx` (client-based
writers with no authorization check of their own -- callable by anything
holding a `platform_ops` pool), and `accountStatus.ts`'s
`readAccountStatusInTx` (the same internal, unauthorized-read pattern).
`test/publicSurface.test.ts` asserts the barrel omits all of them.

## How it works

**State machine.** `accountStatus.ts`'s `AccountStatus` has six values:
`unsubscribed`, `active`, `past_due`, `paused`, `model_key_broken`,
`cancelled`. `nextAccountStatus(current, event)` is a pure function from
`(AccountStatus, StatusEvent)` to the next `AccountStatus`, or `null` for
an illegal transition (`event` is only ever `'pause'` or `'resume'` --
`checkout_completed`/`invoice_paid`/`invoice_payment_failed` are
unconditionally legal and gate nothing, so they aren't `StatusEvent`
members) -- callers must treat `null` as a refusal, never fall back to
leaving the status unchanged. Pause is legal from `past_due` as well as
`active` (only `model_key_broken` refuses it), so an owner can always
stop runs even mid grace-period; a payment failure never clears
`owner_paused_at`, so it can't silently re-enable a paused account.
Resume only clears `owner_paused_at` -- it does not force `active` -- so
resuming an account that is genuinely still `past_due` underneath lands
back on `past_due`, not `active`.
`readAccountStatusInTx` optionally takes a row lock (`FOR UPDATE`) for
every caller that reads a status in order to decide and then write a
transition, so two transitions racing on the same account serialize
instead of one silently overwriting the other's effect.

`compute_account_status`
(`packages/db/migrations/0606_derived_account_status.sql`) is the actual
derivation the `accounts_derive_status` trigger runs on every insert/update, in priority
order: `platform_hold_at` > `partner_suspended_at` > `owner_paused_at` >
`key_broken_at` > `past_due_since` (within a 7-day grace window: `past_due`;
past it: `cancelled`) > no `stripe_customer_id`: `unsubscribed` >
otherwise `active`. Application code sets only the marker column for its
own holder; the trigger computes `status` and rejects (Postgres error
code `42501`) any write that names `status` explicitly with a value that
disagrees with that computation.

**Webhook.** `webhook.ts`'s `handleStripeWebhookRequest` refuses an empty
webhook secret (`500`) and a missing signature header (`400`), and verifies
the Stripe signature before touching the database at all (`400
invalid_signature`; the SDK's error is never forwarded). A site-kit event is
recorded first by its own handler (see Site-kit billing below); every other
event goes to `syncSubscriptionEvent` (`packages/billing/src/subscriptionSync.ts`).
That sync handles seven event types (`checkout.session.completed`,
`checkout.session.async_payment_succeeded`,
`checkout.session.async_payment_failed`, `invoice.paid`,
`invoice.payment_failed`, `customer.subscription.updated`,
`customer.subscription.deleted`) and acknowledges any other with `200`. A
delayed-notification method (SEPA, ACH, Bacs) completes the session unpaid;
the later `async_payment_succeeded` is handled as the same paid session, and
`async_payment_failed` changes nothing. The
event body is only a trigger: it answers `200` and does nothing for an event
whose `livemode` differs from the configured key's. Otherwise it fetches the
subscription from Stripe (one `retrieve` per event, outside any database
transaction; `503 stripe_unavailable` on failure) and takes the account
(from `client_reference_id` for a paid checkout session, whose customer must
match the fetched subscription's, or from the fetched subscription's customer
id), the plan and the standing from that fetched subscription, never from
the event payload. An invoice's subscription id is read from `parent.subscription_details.subscription` first, as newer Stripe API versions send it, and from the top-level `subscription` field the pinned version uses as the fallback (`invoiceSubscriptionIdOf` in `packages/billing/src/subscriptionSync.ts`, #1210). The plan comes from the subscription's price id through a
price map built from the `STRIPE_PRICE_ID_*` settings
(`packages/billing/src/priceMap.ts`); a price id listed under two plans is a
configuration error that answers `500 price_map_invalid`, and an unlisted
price is logged as `billing_unknown_price`. The write runs in one
`platform_ops` transaction that takes a transaction-scoped advisory lock keyed
on the Stripe event id, checks `stripe_webhook_events`, applies the
subscription, and only then records the event as processed, so a refusal or a
stale fetch leaves the event free to be retried. A write that carries an engine quantity first takes the account-wide engine count lock (`lockEngineQuantity` from `@fx/core`, the same lock every engine placement and start takes), before the account row lock, so the two sides never wait on each other in a cycle. After the commit, when the
write moved the account's subscription to active or trialing from another
state, the optional `onSubscriptionActivated` hook is called once; a replayed
event never calls it and a throw from it never fails the webhook.
In the same way the optional `onEngineCoverageChanged` hook is called once after the commit when the write ended the subscription or left it in a standing that does not pay (canceled, unpaid, paused, incomplete; a past due write does not count, because its grace runs 7 days). Production marks the reconcile tick, and the job `engine_session_stops` then stops the engine sessions the plan covered; a missed call is picked up by the next tick's own list, and a throw never fails the webhook (#1243).

**Only our own sessions bind an account.** A paid checkout session links an
account to a Stripe customer only when it carries the marker our server puts
in its metadata (`fx_purpose` and `fx_account`, built by
`hostedCheckoutMetadata` in `packages/billing/src/hostedCheckout.ts`), names
the same account in `client_reference_id`, and did not come from a Payment
Link. Any other session answers `200` with `reason:
checkout_session_not_ours`, changes no account, and writes one
`checkout_session_not_ours` audit row on the account it named (once per
session, marked by a `stripe_webhook_events` row; a site-kit session is
skipped because its own handler owns it). A Payment Link accepts any
`client_reference_id` in its URL, which is why the marker is needed.

**Idempotency.** The Stripe-event dedupe ledger is `stripe_webhook_events`
(`packages/db/migrations/0606_derived_account_status.sql`), a dedicated
`platform_ops`-only table (one row per processed Stripe event id) that
replaced the earlier `packages/billing/src/idempotency.ts`, now archived
at `archive/billing-idempotency-2026-09-18/` -- that module reused the
`audit_log` table for the same purpose. `webhook.ts` closes the
check-then-insert race inline with the same transaction-scoped Postgres
advisory-lock-keyed-on-the-event-id pattern the old module used, mirroring
`@fx/spend`'s per-budget locking pattern in `reserve.ts`.

**Double checkout.** A second live subscription next to the one on file is flagged in the audit log (`duplicate_subscription`, both ids and customers) and cancelled; the charge is left to ops, never refunded automatically. The once-only marker is a `stripe_webhook_events` row whose id is `duplicate_subscription:<account>:<subscription>`, not an `evt_` id. Any live subscription of the account's own customer (or of a customer no other live account holds, on a checkout) that is not the one on file is cancelled this way, including one made by hand in the Stripe dashboard.

**Checkout and portal.** `createCheckoutSession` never writes `accounts`
itself; it only creates a Stripe Checkout Session and returns its URL. The
only path that ever writes paid state is the webhook reacting to Stripe's
own `checkout.session.completed` once payment has actually happened.
A hosted or engine session is short-lived (30 minutes,
`HOSTED_CHECKOUT_LIFETIME_SECONDS`) and is created under a per-account
advisory lock. A second request waits, re-reads the account (a session paid
meanwhile answers `already_subscribed`), expires the account's earlier open
sessions that carry our marker, and only then creates its own, so two payable
sessions never exist for one account. If the open sessions cannot be listed or
expired, no new session is opened. `client_reference_id` is always set
server-side to the authorized account
id, and the Stripe price id is looked up server-side from
`stripePriceIdFromEnv`, keyed by a plan id already checked with
`isLegalPlan` -- neither is ever taken from caller input.
`applyCheckoutCompletedInTx` additionally refuses to relink an account
that already has a *different* `stripe_customer_id`, and serializes
concurrent claims of the same Stripe customer id with the same
advisory-lock pattern `webhook.ts` uses for event ids, then re-checks for
a conflicting live account under that lock.
`accounts_stripe_customer_id_live_uniq`
(`packages/db/migrations/0606_derived_account_status.sql`) is now also a
unique index on `stripe_customer_id` among live (non-deleted) accounts,
backstopping that application-level check at the database level.

**Per-engine billing (#1166).** This belongs to a stopped product line; the code is still in place. An account has one Stripe subscription. It may hold at most two items: one hosted plan and one engine item whose quantity is the number of engines the account pays for (`STRIPE_PRICE_ID_ENGINE`; unset, the plan is not offered and `enginePlanOffered()` is false, as it is when the plan data has no engine price). `createCheckoutSession` takes `plan: "engine"` with a `quantity` (1 to 100, default 1). For an account that already has a paying subscription it adds the plan as an item to that subscription instead of opening a second Checkout, and answers with the success URL and `itemAdded`. An engine checkout on a subscription that already holds the engine item is not refused: it adjusts the total to the larger of what is held and what was asked for, answering `alreadyHeld` when nothing needed writing (#1201, `raiseEngineToAtLeast`). `already_subscribed` then means the account holds a hosted plan (changing hosted plans is the portal's job) or the hosted plan asked for. A subscription that is not paying, or whose stored Stripe ids are missing, is `subscription_not_paying` for both checkout and quantity changes (`engineStanding` in `packages/billing/src/engineItems.ts`, #1201); each such refusal logs one line with the closed code and no id or amount. `setEngineQuantity` changes the total: below the engines running now it answers `engine_quantity_in_use`, with no paying subscription `no_subscription`. Every change takes a per-subscription advisory lock and works from the subscription fetched from Stripe. A raise is invoiced first and applies only once paid (`pending_if_incomplete`); if the card is declined the answer is `payment_pending` and nothing changes. While an earlier raise still waits for payment (Stripe holds it as `pending_update`), every further engine change, a lowering included, and every added item is refused with `payment_pending` and no write, because a later update with an items list would void the pending one and its invoice (#1205, #1206). A lowering is a credit with Stripe's default proration. Each write is read back from Stripe before the call says ok, and a write that ended in an error such as a timeout is answered from what Stripe holds, not from the error (#1211). A confirmed read is mirrored into the account at once through the reconciler's own apply step, with its stale-fetch guard, after the subscription lock is released, so a webhook that never arrives cannot hide a paid change (#1211, #1215); that mirror is best effort and never changes the answer. Apart from that mirror these calls write nothing to `accounts`, and the signed webhook's sync mirrors the summed engine quantity into `accounts.engine_quantity`, sets `hosted_plan_paid` from whether a recognised hosted item is present (a subscription with only engine items is not an unknown price and leaves `plan` and the cap alone), and flags `engine_quantity_below_live_at` with one `engine_quantity_below_live` audit row when the paid quantity is under the engines live now. A hosted plan's entitlement (hosted runs, limits, discounts) needs `hosted_plan_paid` as well as a paying standing, and `hosted_plan_paid` is true only for a recognised hosted item on a subscription that is `active`, `trialing` or `past_due` (the grace window still applies to `past_due`); a paused or incomplete subscription is no entitlement.

**Money-move audit.** Each money move a member starts writes one account audit row after Stripe has answered, in a transaction of its own: `billing.engine_quantity_requested` (via `api` or `checkout`, with `from`, `to` and the result `applied`, `held_for_payment` or `refused`), `billing.plan_item_requested`, `billing.checkout_session_created` (the session id only, never its URL) and `billing.portal_opened`. These actions are allow-listed in `audit_write_account_action` by migration 1149. A failed audit write is reported and never undoes or changes the answer. The webhook also writes one `subscription_applied` row whenever an apply changes the status, plan, engine quantity or paid flag, with each changed field as `{from, to}`; a replay that lands on the same state writes nothing (`recordSubscriptionTransition`, `subscriptionSync.ts`). A subscription whose automatic tax Stripe switched off because the address is unusable (`requires_location_inputs`) tells the account's owners and admins in the Inbox once per episode (`billing_tax_location_notice_post`, migration 1168); tax coming back on closes the episode so a later loss tells again, and an ended subscription is never told (`packages/billing/src/subscriptionSync.ts`, #1563).

**Engines over paid.** When the synced engine quantity first falls below the engines running (a change made in Stripe outside the app), the webhook's apply writes the `engine_quantity_below_live` audit row, sets `engine_quantity_below_live_at` and, in the same transaction, calls `billing_engines_over_paid_notice_post` (migration 1155, #1481), which puts one Inbox notice of kind `billing.engines_over_paid` in front of the account's owners and admins. It posts only on that first sighting, so a replay of the same shortfall says nothing and a shortfall that cleared and came back says it again. The notice carries no text or counts. The per-engine read (`GET /api/v1/billing/engine`) also answers `over_paid` and `over_paid_since` to owners and admins, and always `false` and null to a member; `over_paid` is worked out on every read from the paid and running counts, so it clears the moment an engine stops or one is added. The billing page shows it as a line above the engine figures: how many engines are paid for and how many run, and, for an admin, to ask an owner (#1478).

**Plan price check.** The price a customer is shown comes from the plan
data; the price Stripe charges comes from a separately configured price id.
`priceCheck.ts` reads the first configured price of each plan (and of the
engine item) and compares amount, currency and interval with the plan data: it
must be a plain licensed, per-unit, monthly USD price whose amount equals the
shown one. A plan whose price differs is refused for new checkouts and
quantity changes with `plan_price_updating` until they match again;
existing subscriptions are untouched. The verdict is cached for five minutes
and kept when a read fails. Charges made in the app, where no Stripe page
shows the price first (an engine raise, a hosted plan joining an existing
subscription), are also refused while the price has not been read in this
process. A lowering is a credit and stays allowed: the quantity route skips the price check when the new total is below what the account pays for now, so a price mismatch never stops an owner from paying for fewer engines, while a raise still waits for the prices to agree (#1478). The same file checks that
no Stripe Payment Link sells any configured price (`checkPaymentLinks`); the
health read reports both findings (`plan_price_mismatch`,
`payment_link_sells_plan`).

**Billing portal (#1166).** Every portal session names one configuration this package creates and pins (`portalConfig.ts`), or the one `STRIPE_PORTAL_CONFIGURATION_ID` names. It offers the payment method, invoices and cancellation at period end, and no item change: the portal would apply a price change at once with no payment taken. A pinned configuration that is inactive or allows item changes is refused, and with none usable no portal opens.

**Return URLs.** `returnUrl.ts`'s `buildValidatedReturnUrl` accepts only a
bare absolute path (must start with a single `/`, never `//`, and carry no
scheme of its own), resolves it against a server-configured HTTPS app
origin, and rejects the result unless it still resolves to that same
origin -- every Stripe redirect target this package builds (billing-portal
return URL, checkout success/cancel URLs) goes through this function
rather than accepting a caller-supplied URL directly.

**Checkout consent, duplicates and close.** `createCheckoutSession` asks Stripe
for a required Terms checkbox and the plain no-refunds line
(`noRefundsCheckoutLine`; the Terms link is `BILLING_TERMS_URL`, else
`{APP_ORIGIN}/terms`, the page `apps/web` serves, and the Privacy link is
`{APP_ORIGIN}/privacy`; `NO_REFUNDS_POLICY_VERSION` was bumped for the added link). It returns
`already_subscribed`, with no Stripe call, when the stored subscription
standing is `active`, `trialing`, `past_due`, `unpaid`, `incomplete` or
`paused`. A hosted plan (Starter, Team or Scale) whose `STRIPE_PRICE_ID_*` is not configured is not for sale: after those account-state answers and before any Stripe call, `createCheckoutSession` returns `hosted_plan_unavailable` (#1518; `stripePriceIdFromEnv` throws `HostedPlanUnavailableError` for the same case). The boot check `assertStripePriceIdsConfigured` takes `{ hostedPlansRequired: false }` from a caller whose deploy has hosted plans off by default, and then lets an unset or blank id through; an id that is set but not shaped like `price_...` still refuses to boot. `closeAccount(ctx, {accountId, stripe})` cancels a live stored
subscription once, between two transactions and before `deleted_at` is set;
a Stripe failure leaves the account open (`stripe_unavailable`). The sync
lets a checkout replace the subscription on file only when that one has
ended and the new one has not.

**Authorization.** `authorize.ts`'s `authorizeAccountWrite` (checked in
its own transaction, for `getBillingPortalUrl`/`createCheckoutSession`)
and `authorizeAccountWriteInTx` (checked with a `SELECT ... FOR SHARE` row
lock inside the same transaction as the write itself, for
`pauseAccount`/`resumeAccount`/`closeAccount`) both deep-import
`@fx/core`'s `getMemberRole`/`requireOwnerOrAdmin`. A caller with no
membership on the account at all is reported the same
`account_not_found` outcome a genuinely missing account gets, never a
distinguishable forbidden response; a real member below owner/admin
throws.

**Env access.** `env.ts` is the sole entry point for pulling
`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `APP_ORIGIN` and the
per-plan Stripe price id out of `process.env`; the rest of this package's
modules take those values as constructor or function parameters rather
than reaching into the environment on their own.

**No shared pool helper.** `pg.ts`, like `@fx/spend`'s, reimplements a
minimal `createPool`/`withPlatformOps` rather than importing `@fx/db`'s,
for the same "no `main`/`exports`" reason described in
[`db.md`](./db.md).

## Data it touches

See [`../data-model.md`](../data-model.md) for the full table list. This
package writes `accounts` (`plan`, `compute_cap_usd_month`,
`stripe_customer_id`, `engine_quantity`, `hosted_plan_paid`, `engine_quantity_below_live_at`, `past_due_since`, `owner_paused_at`, `deleted_at` --
never `status` itself, which `accounts_derive_status` computes) and
`stripe_webhook_events` (the dedupe ledger), and account audit rows through `audit_write_account_action` and `audit_write_system`; it reads `account_members`
(for authorization) and the plan data (`listPlans()` / `planFor()` from `@fx/spend`, read from
`FX_PLAN_DATA`; not a table) for plan packaging data.

## Security notes

See [`../security.md`](../security.md) for the tenant-isolation model this
package builds on; billing's own writes run under `platform_ops` rather
than through RLS-scoped `app_user` connections, since `app_user` holds no
INSERT/UPDATE grant on `accounts` at all. Beyond the state-machine,
idempotency, authorization and return-URL points described above,
`stripeClient.ts`'s `STRIPE_UNAVAILABLE_RESULT` is a fixed, generic result
every Stripe SDK error is converted to before it can reach a caller --
Stripe's own thrown errors can embed request details that must never
surface in a response.

**Status reasons and dates.** `accountStatusReasons` (`packages/billing/src/statusReasons.ts`) turns the account's marker columns into the sentences and actions the Budget & Billing screen shows. The grace period (7 days after the first failed payment) and the retention period (30 days after the subscription ended, or after grace ran out) are counted in the database's own calendar days: `readAccountBillingSummary` reads the boundary dates and the grace-expired test from the same query as the facts (`AccountBillingBoundaries`), and without them the function counts UTC calendar days.

**Account settings.** `setAccountBudgets` sets the account's monthly model budget in USD, and `setSharePublicFigures` the public-figures sharing switch (`packages/billing/src/accountSettings.ts`). Each runs in one `platform_ops` transaction: authorize the caller, read the current value under a row lock, write, then record an audit row through `audit_write_account_action`, which takes the write back with it if it fails. Only the model budget is settable; the compute budgets come from the plan.

**Closing an account** also revokes the wake allow records of the account's runners after the commit (`revokeRunnerWake` from `@fx/core`), so the runner wake check, which answers from the cache and never the database, stops answering for a closed account.

**Site-kit billing** (`packages/billing/src/sitekit/`). Two site-kit products are sold per site: `setup` (a one-time Checkout payment) and `sync` (a subscription); the amounts live in Stripe prices named by `STRIPE_PRICE_ID_SITEKIT_*`. A Checkout Session is created only on our server for one site of the caller's own account, and its id is stored before the URL is returned, because the webhook finds the site through that row, never through metadata. `handleSitekitEvent` records a site-kit event (a completed session in `sitekit_checkout_sessions`, or a subscription or invoice event whose fetched subscription sells a site-kit price) and never writes `accounts`, so a site-kit-only account does not look active for the hosted product. `isSetupPaid` and `isSyncEntitled` (`sitekit/entitlements.ts`) are the only two payment reads that publish and sync make. While `SITEKIT_PRICES_PROVISIONAL` is true, creating a session with a live Stripe key is refused.

**Machine licences** (`packages/billing/src/machines/`). A licence for new machine servers is bought once: `createMachineLicenceCheckout` makes a Checkout Session for an owner or admin and stores it in `machine_checkouts` before the URL is returned. The licence is made by the webhook, or by the regular check or a later press that finds an earlier session paid, under one lock per payment, so a payment and its refund told in either order never leave a licence that is held. A full refund or a dispute stops new servers, never a running one; an inquiry, where no money is taken, changes nothing. A session that expired or whose bank payment failed is marked and not asked about again. An account has one checkout request at a time and twenty an hour. A won dispute changes nothing by itself: a person gives the licence again with the operator script, which the database refuses while a dispute of that purchase is open. The settings and webhook events are in [operations](../operations.md#settings-an-operator-sets).

## Tests

`packages/billing/test/` covers the account-status state machine,
account-lifecycle service functions (with a fake `StripeLike`, never a
real network call), the webhook handler, `returnUrl.ts`'s validation, and
the public-surface omission list described above. `pnpm test` runs plain
`vitest run`; `test/globalSetup.ts` provisions a shared ephemeral Postgres
cluster the same way the other database-backed packages in this run do.

## Known gaps

- The site-kit prices are provisional (`SITEKIT_PRICES_PROVISIONAL` in
  `packages/billing/src/sitekit/plans.ts` is `true`), so a site-kit Checkout
  Session is refused with a live Stripe key.
