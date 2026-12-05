import { z } from "zod";
import { reportError } from "@fx/telemetry";
import { remove as removeModelKey, removeVercel } from "@fx/model-connection";
import { RateLimitedError, ReauthRequiredError } from "../errors.js";
import type { RouteContext, RouteEntry } from "../registry.js";
import { SESSION_LIMITS } from "../ratelimit/session.js";
import { EXPORT_MAX_SESSION_AGE_MS } from "../account/export.js";
import { auditDisconnectAll, listInstallationLinks, runDisconnectAll, type DisconnectPart } from "../account/disconnectAll.js";
import { accountDeps } from "./account.js";
import { serviceCtx as modelKeyCtx } from "./model-connection.js";
import { removeStoredHetznerCredential } from "./machine-credential.js";

/** One disconnect-all per account at a time. Entries expire, so a request that died cannot block the account for good. */
const IN_FLIGHT_TTL_MS = 5 * 60 * 1000;
const inFlight = new Map<string, number>();

/** Test seam: the clock the in-flight guard and the sign-in age read. */
export const accountDisconnectAllDeps = { now: (): number => Date.now() };

const partSchema = z.object({
  part: z.enum(["model_key", "vercel", "hetzner"]),
  label: z.string(),
  result: z.enum(["disconnected", "not_connected", "failed"]),
  message: z.string(),
  reason: z.enum(["credential_in_use"]).nullable(),
});
const installationSchema = z.object({
  name: z.string(),
  app_kind: z.enum(["team", "team_readonly", "site_kit"]),
  uninstall_url: z.string(),
});
export const disconnectAllResponseSchema = z.object({ parts: z.array(partSchema), installations: z.array(installationSchema) });

/** The three removals, each through the service the single removal uses. Shared with the deletion request (H6c), which runs the same set. */
export function disconnectParts(ctx: RouteContext): DisconnectPart[] {
  const { accountId, userId } = ctx.principal;
  return [
    { id: "model_key", label: "Model key", remove: () => removeModelKey(modelKeyCtx(ctx)) },
    { id: "vercel", label: "Vercel", remove: () => removeVercel({ pool: ctx.pool, principal: { accountId, userId } }) },
    // Refused while a server is being deleted (it needs the token for its last step), as the single removal is.
    { id: "hetzner", label: "Hetzner", remove: () => removeStoredHetznerCredential(ctx) },
  ];
}

/**
 * PH-3.13 H6b (D#454 item 6): `POST /api/v1/account/disconnect-all`. Owner or admin, session only (a token is 403 `session_required`),
 * signed in within the last 15 minutes (else 403 `reauth_required`, and nothing is removed). Removes the model key, the Vercel token and the
 * Hetzner token through the same services the single removals use, each on its own, and answers with each part's result. The account's GitHub
 * App installations are listed by name with GitHub's own page; nothing is removed on GitHub.
 */
export const accountDisconnectAllRoutes: RouteEntry[] = [
  {
    method: "POST",
    path: "/api/v1/account/disconnect-all",
    operationId: "disconnectAllAccount",
    sessionLimit: SESSION_LIMITS.accountDisconnectAll,
    summary: "Remove every stored provider key of the account",
    description:
      "Owner or admin, session only; a token is 403 `session_required`. The session must have signed in within the last 15 minutes, else 403 `reauth_required` and nothing is removed. " +
      "At most 3 an hour per account (429 `rate_limited`), and one at a time per account. Removes the model key, the Vercel token and the Hetzner token, each on its own: the answer is 200 with a result for every part " +
      "(`disconnected`, `not_connected` or `failed`), and a part that failed does not stop the others. Servers at Hetzner are left as they are. Nothing is removed on GitHub: `installations` lists the account's GitHub App installations by owner name and App kind, each with GitHub's own page to uninstall it there. " +
      "Writes one `account.disconnect_all` audit row holding only each part's result.",
    principals: ["session"],
    minRole: "admin",
    idempotency: "never",
    rateClass: "write",
    responseSchema: disconnectAllResponseSchema,
    async handler(ctx) {
      const { accountId, userId, sessionStartMs } = ctx.principal;
      const now = accountDisconnectAllDeps.now();
      if (sessionStartMs === undefined || now - sessionStartMs > EXPORT_MAX_SESSION_AGE_MS) throw new ReauthRequiredError("sign in again to disconnect everything");
      const started = inFlight.get(accountId);
      if (started !== undefined && now - started < IN_FLIGHT_TTL_MS) throw new RateLimitedError(60, "a disconnect is already running");
      inFlight.set(accountId, now);
      try {
        const parts = disconnectParts(ctx);
        const outcomes = await runDisconnectAll(parts);
        const installations = await listInstallationLinks(ctx.pool, accountId, userId);
        try {
          await auditDisconnectAll(accountDeps.getPlatformOpsPool(), accountId, userId, outcomes, installations.length);
        } catch (err) {
          // The keys are already gone and each removal wrote its own audit row; the person must still see what happened.
          reportError(err, { stage: "account_disconnect_all_audit", route: "/api/v1/account/disconnect-all" });
        }
        return { parts: outcomes, installations };
      } finally {
        inFlight.delete(accountId);
      }
    },
  },
];
