import { z } from "zod";
import { createScalewayCredentialProbe } from "@fx/scaleway";
import { MachineOpsError, connectScalewayCredential, machineKekSource, removeScalewayCredential, type KekSource, type MachineOpsErrorCode, type ScalewayKeyProbe } from "@fx/model-connection";
import type { RouteEntry } from "../registry.js";
import { SESSION_LIMITS } from "../ratelimit/session.js";
import { ApiError } from "../errors.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { refuseWhileDeleting } from "../machines/projectServer.js";
import { scalewayFakeOptions } from "../machines/scalewayFake.js";

/**
 * D#587 S3a: `GET|POST|DELETE /api/v1/machine-credentials/scaleway`, the same flow as the Hetzner credential routes with two fields: the secret key and the project id.
 * The key enters this file once, in the POST body, and goes straight to the service; every response is the DTO below (a four-character tail and the project id, never the key)
 * and every error is fixed Scaleway copy with a code from the closed list. Session-only and owner or admin, like Hetzner's. Neither Scaleway's own words nor the key are ever echoed.
 */
const postBodySchema = z.object({ secret_key: z.string(), project_id: z.string() });
export const scalewayCredentialResponseSchema = z.object({
  id: z.string(),
  status: z.enum(["ok", "invalid"]),
  token_hint: z.string(),
  project_id: z.string(),
  unlabelled_server_count: z.number().int().nonnegative(),
  created_at: z.string(),
});
export const scalewayCredentialStatusSchema = z.object({
  status: z.enum(["connected", "invalid", "none"]),
  token_hint: z.string().nullable(),
  project_id: z.string().nullable(),
  /** Counted once, when the key is connected; a read never calls Scaleway, so it is null here. */
  unlabelled_server_count: z.number().int().nonnegative().nullable(),
});

/** Test seam and production wiring, as `machineCredentialDeps` is for Hetzner. */
export const scalewayCredentialDeps: { getProbe: () => ScalewayKeyProbe | null; getKek: () => KekSource } = {
  getProbe: () => createScalewayCredentialProbe(scalewayFakeOptions()),
  getKek: () => machineKekSource(),
};

/** The probe's four verdicts and every other service refusal, as the copy a person reads. The wording never repeats what was typed or anything Scaleway said. */
export const SCALEWAY_CREDENTIAL_ANSWER: Partial<Record<MachineOpsErrorCode, { status: number; message: string; onField?: string }>> = {
  machine_kek_unset: { status: 503, message: "Scaleway Elastic Metal servers are not available right now" },
  not_configured: { status: 503, message: "Scaleway Elastic Metal servers are not available right now" },
  invalid_token_format: { status: 422, message: "The secret key or the project ID is not in a form Scaleway issues", onField: "secret_key" },
  token_invalid: { status: 422, message: "Scaleway did not accept that key for that project. Check the secret key and the project ID", onField: "secret_key" },
  token_read_only: { status: 422, message: "The key can't manage SSH keys. Add the SSH key permission to its policy", onField: "secret_key" },
  provider_unreachable: { status: 503, message: "Scaleway could not be reached to check the key. Try again in a minute" },
  already_connected: { status: 409, message: "A Scaleway key is already connected; remove it first" },
  not_connected: { status: 404, message: "No Scaleway key is connected" },
  credential_invalid: { status: 409, message: "Scaleway no longer accepts the stored key; remove it and add a new one" },
  unseal_failed: { status: 500, message: "The stored key could not be opened" },
};
export function mapScalewayError(err: unknown): unknown {
  if (!(err instanceof MachineOpsError)) return err;
  const a = SCALEWAY_CREDENTIAL_ANSWER[err.code] ?? { status: 500, message: "Something went wrong" };
  return new ApiError(a.status, err.code, a.message, a.onField ? [{ path: a.onField, code: err.code }] : undefined);
}

const toDto = <T extends { created_at: Date }>(v: T) => ({ ...v, created_at: v.created_at.toISOString() });
type RouteCtx = { pool: Parameters<typeof removeScalewayCredential>[0]["pool"]; principal: { accountId: string; userId: string } };
const serviceCtx = (ctx: RouteCtx) => ({ pool: ctx.pool, principal: { accountId: ctx.principal.accountId, userId: ctx.principal.userId }, kek: scalewayCredentialDeps.getKek() });

export const machineCredentialScalewayRoutes: RouteEntry[] = [
  {
    method: "GET",
    path: "/api/v1/machine-credentials/scaleway",
    operationId: "getScalewayCredential",
    summary: "Whether a Scaleway key is connected: its status, its last four characters and the project, never the key",
    description: "Session only, owner or admin. Never 404: with no key the answer is 200 `status: none`. Reads the account's own row only; it does not open the key and does not call Scaleway.",
    minRole: "admin",
    idempotency: "never",
    rateClass: "read",
    responseSchema: scalewayCredentialStatusSchema,
    async handler(ctx) {
      const { accountId, userId } = ctx.principal;
      const row = await withTenant(ctx.pool, accountId, userId, async (c) =>
        (await c.query<{ status: "ok" | "invalid"; token_hint: string; provider_scope: string | null }>(
          `SELECT status, token_hint, provider_scope FROM machine_provider_credentials WHERE account_id = $1 AND provider = 'scaleway_elastic_metal' AND removed_at IS NULL`,
          [accountId],
        )).rows[0],
      );
      if (!row) return { status: "none" as const, token_hint: null, project_id: null, unlabelled_server_count: null };
      return { status: row.status === "ok" ? ("connected" as const) : ("invalid" as const), token_hint: row.token_hint, project_id: row.provider_scope, unlabelled_server_count: null };
    },
  },
  {
    method: "POST",
    path: "/api/v1/machine-credentials/scaleway",
    operationId: "connectScalewayCredential",
    sessionLimit: SESSION_LIMITS.machineCredentialPut,
    summary: "Connect Scaleway Elastic Metal with a secret key and project ID (checked for read and for SSH-key write; the key is sealed and never returned)",
    minRole: "admin",
    idempotency: "never", // a route carrying a secret rejects Idempotency-Key.
    rateClass: "write",
    bodySchema: postBodySchema,
    responseSchema: scalewayCredentialResponseSchema,
    successStatus: 201,
    async handler(ctx, input) {
      const body = input.body as z.infer<typeof postBodySchema>;
      try {
        const probe = scalewayCredentialDeps.getProbe();
        if (probe === null) throw new MachineOpsError("not_configured");
        return toDto(await connectScalewayCredential({ ...serviceCtx(ctx), probe }, { secretKey: body.secret_key, projectId: body.project_id }));
      } catch (err) {
        throw mapScalewayError(err);
      }
    },
  },
  {
    method: "DELETE",
    path: "/api/v1/machine-credentials/scaleway",
    operationId: "removeScalewayCredential",
    summary: "Remove the stored Scaleway key (its servers stay)",
    description: "Refused with 409 `credential_in_use` while a server of the account is being deleted: wait for the delete to finish, then remove the key.",
    minRole: "admin",
    idempotency: "never",
    rateClass: "write",
    responseSchema: z.null(),
    successStatus: 204,
    async handler(ctx) {
      try {
        await refuseWhileDeleting(ctx, "scaleway_elastic_metal");
        await removeScalewayCredential(serviceCtx(ctx));
        return null;
      } catch (err) {
        throw mapScalewayError(err);
      }
    },
  },
];
