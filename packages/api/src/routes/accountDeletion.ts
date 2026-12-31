import { z } from "zod";
import { cancelAccountDeletion, DELETION_GRACE_DAYS, requestAccountDeletion, type DeletionResult } from "@fx/billing";
import { ForbiddenError } from "@fx/core/src/tenancy/errors.js";
import { reportError } from "@fx/telemetry";
import { ApiError, ConfirmationMismatchError, DeletionBillingUnconfirmedError, DeletionChangedError, DeletionPendingError, NoDeletionPendingError, PublicServersExistError, ReauthRequiredError } from "../errors.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import type { RouteEntry } from "../registry.js";
import { SESSION_LIMITS } from "../ratelimit/session.js";
import { EXPORT_MAX_SESSION_AGE_MS } from "../account/export.js";
import { listInstallationLinks, runDisconnectAll } from "../account/disconnectAll.js";
import { accountDeps } from "./account.js";
import { billingLinkDeps } from "./billing.js";
import { disconnectParts } from "./accountDisconnectAll.js";

/** Test seam: the clock the sign-in age reads. */
export const accountDeletionDeps = { now: (): number => Date.now() };

const subscriptionSchema = z.enum(["none", "ends_with_period", "already_ending", "ended"]);
const requestBodySchema = z.object({ confirm: z.string().min(1).max(200) }).strict();
export const deleteAccountResponseSchema = z.object({
  /** When the account will be deleted (ISO 8601). */
  due_at: z.string(),
  subscription: subscriptionSchema,
  parts: z.array(z.object({ part: z.enum(["model_key", "vercel", "hetzner"]), label: z.string(), result: z.enum(["disconnected", "not_connected", "failed"]), message: z.string(), reason: z.enum(["credential_in_use"]).nullable() })),
  installations: z.array(z.object({ name: z.string(), app_kind: z.enum(["team", "team_readonly", "site_kit"]), uninstall_url: z.string() })),
});
export const cancelDeletionResponseSchema = z.object({
  /** `ended`: the paid period ran out during the window, so the person must subscribe again. */
  subscription: subscriptionSchema,
  /** True when an earlier pause by the owner remains, so the account is still paused after the cancel. */
  still_paused: z.boolean(),
});

/** Our words for each refusal; nothing from Stripe or the caller reaches an error body. */
function refusal(r: Extract<DeletionResult, { ok: false }>["reason"]): Error {
  switch (r) {
    case "deletion_pending":
      return new DeletionPendingError();
    case "public_servers_exist":
      return new PublicServersExistError();
    case "stripe_unconfirmed":
      return new DeletionBillingUnconfirmedError();
    case "deletion_changed":
      return new DeletionChangedError();
    case "no_deletion_pending":
      return new NoDeletionPendingError();
    case "confirmation_mismatch":
      return new ConfirmationMismatchError();
    case "not_owner":
      return new ForbiddenError("only an owner can do this");
    case "account_not_found":
      return new ApiError(404, "not_found", "not found");
    default:
      return new ApiError(502, "internal_error", "the billing provider is unavailable; nothing was changed, try again");
  }
}

/**
 * PH-3.13 H6c (D#454 item 6): delete request and cancel. A request starts a grace window of `DELETION_GRACE_DAYS` days (D#454 Q8
 * default); nothing is deleted in this change. During the window the account is paused, the provider keys are removed (the same removals as
 * disconnect-all, GitHub untouched) and the Stripe subscription ends with its paid period; the cancel undoes the pause, the stamps and that
 * Stripe setting. Members see the due date through `GET /api/v1/account` (`deletion_due_at`) and the window's banner. No email (Q11 default).
 */
export const accountDeletionRoutes: RouteEntry[] = [
  {
    method: "POST",
    path: "/api/v1/account/delete",
    operationId: "requestAccountDeletion",
    sessionLimit: SESSION_LIMITS.accountDelete,
    summary: "Ask to delete the account (owner, session only)",
    description:
      `Owner only, session only (a token is 403 \`session_required\`). The session must have signed in within the last 15 minutes, else 403 \`reauth_required\`. Body \`{ confirm }\` must be the text ` +
      "`deletion_confirm_text` of `GET /api/v1/account` (422 `confirmation_mismatch` otherwise; nothing is changed). At most 5 an hour per account. " +
      `Starts a ${DELETION_GRACE_DAYS}-day window: the account is paused, the model key, Vercel token and Hetzner token are removed (a part that failed says so; use disconnect-all to retry it), ` +
      "the Stripe subscription is set to end with its paid period, and one `account.delete_requested` audit row is written. Nothing on GitHub is removed: `installations` lists them with GitHub's own page. " +
      "409 `public_servers_exist` while a server with a public address is not deleted (nothing is changed); 409 `deletion_pending` when a request is already open (nothing is changed);502 `internal_error` when billing refused the change (nothing is changed, try again); 502 `billing_unconfirmed` when billing did not answer: the deletion IS pending, and cancelling it undoes whatever billing applied.",
    extraResponses: { "409": "Error `deletion_pending` or `public_servers_exist`.", "422": "Error `confirmation_mismatch`.", "502": "Error `internal_error` (nothing changed) or `billing_unconfirmed` (the deletion is pending)." },
    principals: ["session"],
    minRole: "owner",
    idempotency: "never",
    rateClass: "write",
    bodySchema: requestBodySchema,
    responseSchema: deleteAccountResponseSchema,
    async handler(ctx, input) {
      const { accountId, userId, sessionStartMs } = ctx.principal;
      if (sessionStartMs === undefined || accountDeletionDeps.now() - sessionStartMs > EXPORT_MAX_SESSION_AGE_MS) throw new ReauthRequiredError("sign in again to delete the account");
      const body = input.body as z.infer<typeof requestBodySchema>;
      // D#6: the Hetzner token goes with the request, so a server with a public address could not be deleted afterwards and its names would stay.
      const publicServers = await withTenant(ctx.pool, accountId, userId, async (c) =>
        (await c.query("SELECT 1 FROM managed_servers WHERE account_id = $1 AND net_domain IS NOT NULL AND status <> 'deleted' LIMIT 1", [accountId])).rowCount);
      if (publicServers) throw new PublicServersExistError();
      const result = await requestAccountDeletion({ pool: accountDeps.getPlatformOpsPool(), principal: { accountId, userId } }, { accountId, confirm: body.confirm, stripe: billingLinkDeps.getStripe });
      if (!result.ok) throw refusal(result.reason);
      // The window is open. Removing the keys is the same set as disconnect-all; a failure here never undoes the request, and the person sees each part's result.
      const parts = await runDisconnectAll(disconnectParts(ctx));
      let installations: Awaited<ReturnType<typeof listInstallationLinks>> = [];
      try {
        installations = await listInstallationLinks(ctx.pool, accountId, userId);
      } catch (err) {
        reportError(err, { stage: "account_delete_installations", route: "/api/v1/account/delete" });
      }
      return { due_at: result.dueAt.toISOString(), subscription: result.subscription, parts, installations };
    },
  },
  {
    method: "POST",
    path: "/api/v1/account/delete/cancel",
    operationId: "cancelAccountDeletion",
    summary: "Cancel a deletion request (owner or admin, session only)",
    description:
      "Owner or admin, session only. Clears the window, lifts the pause the request made (a pause the owner chose earlier stays) and undoes the Stripe setting the request made, so the paid period continues. " +
      "`subscription: ended` means the paid period ran out during the window: the account is back, and the person must subscribe again. Keys removed by the request are not restored. " +
      "`still_paused: true` means an earlier pause by the owner remains. 409 `no_deletion_pending` when there is nothing to cancel, or `deletion_changed` when the request was replaced while this ran (nothing is cleared); 502 when the billing provider could not be reached (the window stays open; try again). Writes one `account.delete_cancelled` audit row.",
    extraResponses: { "409": "Error `no_deletion_pending` or `deletion_changed`." },
    principals: ["session"],
    minRole: "admin",
    idempotency: "never",
    rateClass: "write",
    responseSchema: cancelDeletionResponseSchema,
    async handler(ctx) {
      const { accountId, userId } = ctx.principal;
      const result = await cancelAccountDeletion({ pool: accountDeps.getPlatformOpsPool(), principal: { accountId, userId } }, { accountId, stripe: billingLinkDeps.getStripe });
      if (!result.ok) throw refusal(result.reason);
      return { subscription: result.subscription, still_paused: result.stillPaused === true };
    },
  },
];
