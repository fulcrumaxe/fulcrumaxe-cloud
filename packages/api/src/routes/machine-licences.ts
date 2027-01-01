/**
 * D#6 (M4): an account's machine licences, and buying one. Session only. The list is open to members; a purchase is owner or admin. The licence itself is made by the signed Stripe webhook, never by a
 * route here, so the page a buyer comes back to only reads the list. No price and no provider id leaves either route.
 */
import { z } from "zod";
import { createMachineLicenceCheckout, machineLicenceOffer } from "@fx/billing";
import { licencePlacesUsedSql } from "@fx/billing/machinePlaces";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { ApiError, DeletionPendingError } from "../errors.js";
import { signerSettings } from "../machines/licenceSigner.js";
import { licenceText } from "../machines/ownServer.js";
import type { RouteEntry } from "../registry.js";
import { SESSION_LIMITS } from "../ratelimit/session.js";
import { billingLinkDeps } from "./billing.js";

const checkoutBodySchema = z.object({ kind: z.enum(["personal", "business"]), success_path: z.string(), cancel_path: z.string() }).strict();
const checkoutResponseSchema = z.object({ url: z.string().url() });
const listResponseSchema = z.object({
  /** Which kinds can be bought on this deployment. With none, there is nothing to offer. */
  for_sale: z.object({ personal: z.boolean(), business: z.boolean() }),
  data: z.array(
    z.object({
      id: z.string().uuid(),
      kind: z.enum(["personal", "business"]),
      people: z.number().int(),
      servers: z.number().int(),
      servers_used: z.number().int(),
      granted_at: z.string(),
      expires_at: z.string().nullable(),
      /** Taken back: no new server is made under it. Servers that exist are not touched. */
      taken_back: z.boolean(),
      /** Servers the person set up themselves. `licensed` says a text was signed for it; `text` is that licence, to paste into the server, and only an owner gets it. Both are empty for a licence that was taken back or that has an end date. */
      installations: z.array(z.object({ installation: z.string().uuid(), text: z.string().nullable(), licensed: z.boolean(), added_at: z.string() })),
    }),
  ),
  /** Whether a licence text for a server of the person's own can be asked for here. */
  own_server: z.boolean(),
  /** Whether this person may ask for one: owners only. */
  own_server_ask: z.boolean(),
});

const idParams = z.object({ id: z.string() });
const installationBodySchema = z.object({ installation: z.string().uuid() }).strict();
const installationResponseSchema = z.object({ installation: z.string().uuid(), text: z.string() });
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface InstallationRow {
  licence_id: string;
  installation: string;
  signed_text: string | null;
  created_at: Date;
}

interface LicenceRow {
  id: string;
  kind: "personal" | "business";
  people: number;
  servers: number;
  used: number;
  granted_at: Date;
  expires_at: Date | null;
  taken_back: boolean;
  replaces_id: string | null;
}

const UNCERTAIN = "An earlier payment could not be checked, so no new checkout was started. It is noted in the account's audit log; try again later or ask support.";

/** Every message is fixed text: nothing from Stripe or the caller is forwarded. */
function checkoutError(reason: string): ApiError {
  switch (reason) {
    case "account_not_found":
      return new ApiError(404, "not_found", "not found");
    case "billing_not_configured":
      return new ApiError(503, "billing_not_configured", "billing is not configured");
    case "deletion_pending":
      return new DeletionPendingError();
    case "invalid_return_url":
      return new ApiError(422, "invalid_return_url", "a return path was not accepted");
    case "too_many_attempts":
      return new ApiError(429, "rate_limited", "Too many checkouts were started in the last hour. Try again later.");
    case "checkout_in_progress":
      return new ApiError(409, "checkout_in_progress", "A checkout is already being set up. Try again in a moment.");
    case "licence_free_place":
      return new ApiError(409, "licence_free_place", "This account already has a licence of this kind with a server left to make.");
    case "licence_bought":
      return new ApiError(409, "licence_bought", "Your earlier payment arrived and the account has its licence. Nothing was charged again.");
    case "payment_pending":
      return new ApiError(409, "payment_pending", "An earlier payment is still on its way. The licence appears when it arrives.");
    case "payment_uncertain":
      return new ApiError(409, "payment_uncertain", UNCERTAIN);
    case "payment_held":
      return new ApiError(409, "payment_held", "An earlier checkout of yours can't be read at Stripe, so we can't tell whether it was paid. It is recorded and needs support to clear it.");
    case "tax_unavailable":
      return new ApiError(503, "tax_unavailable", "tax could not be calculated for this purchase, so nothing was charged");
    default:
      return new ApiError(502, "internal_error", "the billing provider is unavailable");
  }
}

export const machineLicenceRoutes: RouteEntry[] = [
  {
    method: "GET",
    path: "/api/v1/machine-licences",
    operationId: "listMachineLicences",
    summary: "The account's licences for machine servers, and which can be bought",
    description: "Session only. Newest first. `servers_used` counts the servers that take a place of the licence.",
    principals: ["session"],
    minRole: "member",
    idempotency: "never",
    rateClass: "read",
    responseSchema: listResponseSchema,
    async handler(ctx) {
      const ownServer = signerSettings() !== null;
      // The text is the licence itself: owners only. Everyone else learns that the server is licensed.
      const mayRead = ctx.principal.kind === "session" && ctx.principal.role === "owner";
      const { rows, installed } = await withTenant(ctx.pool, ctx.principal.accountId, ctx.principal.userId, async (client) => ({
        rows: (await client.query<LicenceRow>(
          `SELECT l.id, l.kind, l.people_included AS people, l.servers_included AS servers, ${licencePlacesUsedSql("l")} AS used, l.granted_at, l.expires_at, l.revoked_at IS NOT NULL AS taken_back, l.replaces_id
             FROM machine_licences l WHERE l.account_id = $1 ORDER BY l.granted_at DESC, l.id LIMIT 100`,
          [ctx.principal.accountId],
        )).rows,
        installed: ownServer ? (await client.query<InstallationRow>(
          "SELECT licence_id, installation, signed_text, created_at FROM machine_licence_installations WHERE account_id = $1 ORDER BY created_at, installation LIMIT 500",
          [ctx.principal.accountId],
        )).rows : [],
      }));
      return {
        for_sale: { personal: machineLicenceOffer("personal") !== null, business: machineLicenceOffer("business") !== null },
        own_server: ownServer,
        own_server_ask: ownServer && mayRead,
        data: rows.map((r) => {
          // A text carries no end date, so none is shown under a licence that has one, whether that day has come or not.
          const ended = r.taken_back || r.expires_at !== null;
          return {
            id: r.id, kind: r.kind, people: r.people, servers: r.servers, servers_used: r.used,
            granted_at: r.granted_at.toISOString(), expires_at: r.expires_at?.toISOString() ?? null, taken_back: r.taken_back,
            installations: installed.filter((i) => i.licence_id === r.id || i.licence_id === r.replaces_id)
              .map((i) => ({ installation: i.installation, text: ended || !mayRead ? null : i.signed_text, licensed: !ended && i.signed_text !== null, added_at: i.created_at.toISOString() })),
          };
        }),
      };
    },
  },
  {
    method: "POST",
    path: "/api/v1/machine-licences/{id}/installations",
    operationId: "createMachineLicenceInstallation",
    summary: "The licence text for a Workspaces server of your own",
    description: "Session only, owner. `installation` is the number that server shows. It takes one of the licence's server places, and the same number asked again answers the same text without taking another. The place is kept also when no text could be made.",
    // principals omitted -> session-only: a token never takes a place of a licence.
    minRole: "owner",
    idempotency: "never",
    rateClass: "write",
    paramsSchema: idParams,
    bodySchema: installationBodySchema,
    responseSchema: installationResponseSchema,
    extraResponses: {
      "404": "`not_found`: no such licence of this account, or this deployment makes no licence texts.",
      "409": "`licence_servers` (every server place is taken), `licence_taken_back`, `licence_ended`, `licence_ends` (it has an end date, which a licence text cannot carry), `licence_too_large`, `installations_full` (final: set up on too many servers; support frees one), `licence_text_changed` (the licence service signed something else for this server before), `server_creating` or `deletion_pending`.",
      "429": "`licence_service_busy`: the licence service signs no more for now. The place is kept.",
      "502": "`licence_service_refused`: the licence service would not sign. The place is kept.",
      "503": "`licence_service_unavailable`: the licence service did not answer. The place is kept; ask again with the same number. `licence_service_setup`: this deployment's secret or address for the service is wrong; try later.",
    },
    async handler(ctx, input) {
      const settings = signerSettings();
      const id = input.params.id!;
      if (!settings || !UUID_RE.test(id)) throw new ApiError(404, "not_found", "not found");
      const installation = (input.body as z.infer<typeof installationBodySchema>).installation.toLowerCase();
      const who = { accountId: ctx.principal.accountId, userId: ctx.principal.userId };
      return { installation, text: await licenceText(ctx.pool, who, settings, id.toLowerCase(), installation) };
    },
  },
  {
    method: "POST",
    path: "/api/v1/machine-licences/checkout",
    operationId: "createMachineLicenceCheckout",
    summary: "A Stripe Checkout link to buy a licence",
    description: "Session only, owner or admin. Returns only the checkout `url`. `success_path` and `cancel_path` are plain absolute paths on this app.",
    // principals omitted -> session-only: a token never opens a billing link.
    minRole: "admin",
    idempotency: "never",
    rateClass: "write",
    sessionLimit: SESSION_LIMITS.stripe,
    bodySchema: checkoutBodySchema,
    responseSchema: checkoutResponseSchema,
    extraResponses: {
      "409": "`licence_free_place` (a licence of this kind still has a server left), `licence_bought` (an earlier payment has arrived), `payment_pending`, `payment_uncertain` (an earlier payment could not be checked), `payment_held` (an earlier checkout can't be read and only the operator can clear it), `deletion_pending` (the account is waiting to be deleted) or `checkout_in_progress`.",
      "422": "`invalid_return_url` (a path that is not a plain absolute path on this app).",
      "502": "`internal_error`: the billing provider could not be reached. No detail is returned.",
      "503": "`billing_not_configured`: licences are not for sale on this deployment, or `tax_unavailable`.",
    },
    async handler(ctx, input) {
      const body = input.body as z.infer<typeof checkoutBodySchema>;
      // Asked first: without settings there is no Stripe client to make.
      if (!machineLicenceOffer(body.kind)) throw checkoutError("billing_not_configured");
      const result = await createMachineLicenceCheckout(
        { pool: billingLinkDeps.getPlatformOpsPool(), principal: { accountId: ctx.principal.accountId, userId: ctx.principal.userId } },
        { kind: body.kind, successPath: body.success_path, cancelPath: body.cancel_path, stripe: billingLinkDeps.getStripe(), appPool: ctx.pool },
      );
      if (!result.ok) throw checkoutError(result.reason);
      return { url: result.url };
    },
  },
];
