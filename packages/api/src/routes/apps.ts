import { z } from "zod";
import type { PoolClient } from "pg";
import { AccountNotActiveError } from "@fx/core/src/tenancy/errors.js";
import { AppBridgeStore } from "@fx/db/src/appBridge.js";
import { AppCatalog, APP_SCOPES, appCatalogCode, installRecords, versionBackends } from "@fx/db/src/appCatalog.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { ApiError } from "../errors.js";
import type { RouteContext, RouteEntry } from "../registry.js";
import { DEFAULT_MODEL_LIMITS, MAX_MODEL_LIMITS } from "../appBridge/modelCaps.js";
import { SESSION_LIMITS } from "../ratelimit/session.js";
import { hiddenAppScopes } from "../appBridge/scopeSurfaces.js";

/**
 * D#473 FA-03c-1 and -2: the owner's HTTP layer over the app catalogue (migration 1164). Session only, owner or admin, and the account comes from the principal alone. The database does the
 * work and the checks (the hash is compared to the stored version's, scopes against its manifest, every call inside one transaction with its audit row); a refusal rolls the transaction back,
 * so a refused call changes nothing and writes no audit row.
 */

const UNKNOWN = "Unknown";
const DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** An install's own origin, `https://<installId>.<FX_USERCONTENT_DOMAIN>`; null while the setting is unset or malformed (the window then draws "not set up"). */
export function usercontentOriginFor(installId: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const domain = env.FX_USERCONTENT_DOMAIN?.trim().toLowerCase();
  return domain && DOMAIN.test(domain) ? `https://${installId}.${domain}` : null;
}
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const scopeName = z.enum(APP_SCOPES);

const idParams = z.object({ id: z.string() });
const installBody = z
  .object({
    bundleSha256: sha256,
    scopes: z.array(scopeName).max(APP_SCOPES.length).refine((a) => new Set(a).size === a.length, "scopes must be unique"),
  })
  .strict();

const rowSchema = z.object({
  appId: z.string(),
  appName: z.string(),
  version: z.string(),
  displayName: z.string(),
  status: z.enum(["pending", "approved"]),
  requestedScopes: z.array(z.string()),
  approvedScopes: z.array(z.string()),
  installed: z.boolean(),
  uploaderName: z.string(),
  bundleSha256: z.string(),
  /** The next three are set only on the installed row (they are the install record the app window host is built from); null elsewhere. */
  installId: z.string().nullable(),
  entry: z.string().nullable(),
  usercontentOrigin: z.string().nullable(),
  /** When the version was uploaded (ISO). With the name, version and uploader it tells two uploads of one name apart. */
  uploadedAt: z.string(),
  /** What the manifest says about the app's backend, for the consent screen: no backend means `declared` false and no hosts. */
  backend: z.object({
    declared: z.boolean(),
    egress: z.array(z.string()),
    egressFromSecret: z.array(z.string()),
    /** Hosts the catalogue adds for the connections, apart from `egress` (the author's own). */
    impliedEgress: z.array(z.string()),
    connections: z.array(z.object({ provider: z.string(), providerName: z.string(), client: z.string(), restricted: z.boolean(), scopes: z.array(z.object({ id: z.string(), label: z.string(), restricted: z.boolean() })) })),
  }),
});
const listResponse = z.object({ items: z.array(rowSchema) });
const auditSchema = z.object({
  id: z.string(),
  appId: z.string(),
  appName: z.string(),
  action: z.string(),
  actorName: z.string(),
  bundleSha256: z.string().optional(),
  detail: z.record(z.string(), z.unknown()),
  at: z.string(),
});
const auditResponse = z.object({ items: z.array(auditSchema) });
const auditQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }).strict();
const revokeBody = z.object({ scope: scopeName }).strict();
const installResponse = z.object({ installId: z.string() });
const doneResponse = z.object({ ok: z.literal(true) });
const limitsBody = z
  .object({
    dailyCalls: z.number().int().min(1).max(MAX_MODEL_LIMITS.dailyCalls),
    perMinute: z.number().int().min(1).max(MAX_MODEL_LIMITS.perMinute),
    maxOutputTokens: z.number().int().min(1).max(MAX_MODEL_LIMITS.maxOutputTokens),
    maxInputBytes: z.number().int().min(1).max(MAX_MODEL_LIMITS.maxInputBytes),
  })
  .strict();
const limitsResponse = z.object({ limits: limitsBody, isDefault: z.boolean(), defaults: limitsBody, ceilings: limitsBody });

/** Every named refusal the migration raises, with its status. A code missing here is a 500, and the test fails when the migration gains one the table lacks. */
export const APP_REFUSALS: Readonly<Record<string, { status: number; message: string }>> = {
  app_not_found: { status: 404, message: "no such app" },
  already_installed: { status: 409, message: "the app is already installed" },
  app_not_installed: { status: 409, message: "the app is not installed" },
  no_pending_version: { status: 409, message: "there is no version waiting for approval" },
  scope_not_approved: { status: 409, message: "that scope is not approved" },
  version_mismatch: { status: 409, message: "that is not the version waiting to be installed" },
  scope_not_requested: { status: 422, message: "the app never asked for one of those scopes" },
  app_limit_reached: { status: 409, message: "the account has reached its app limit" },
  empty_bundle: { status: 422, message: "the version has no files" },
  invalid_manifest: { status: 422, message: "the manifest is not valid" },
  invalid_files: { status: 422, message: "the version's file list is not valid" },
};

/** Database refusals become their named code; anything else passes through untouched and the dispatcher answers 500 `internal_error` with no database text. */
export function mapAppError(err: unknown): unknown {
  if (err instanceof ApiError || err instanceof AccountNotActiveError) return err;
  const code = appCatalogCode(err);
  const refusal = code !== null && Object.hasOwn(APP_REFUSALS, code) ? APP_REFUSALS[code] : undefined;
  return code !== null && refusal ? new ApiError(refusal.status, code, refusal.message) : err;
}

/**
 * Staff takedown (FA-18) has no column yet. Install and approve ask this one function; FA-18 fills it. Until then nothing is taken down.
 */
export const appRouteDeps = {
  isTakenDown: async (_client: PoolClient, _appId: string): Promise<boolean> => false,
};

function appId(raw: string): string {
  if (!z.string().uuid().safeParse(raw).success) throw new ApiError(400, "invalid_request", "invalid app id");
  return raw;
}

/** The account's own row only; a paused or cancelled account may not start anything new (it can always get out). */
async function requireActive(client: PoolClient, accountId: string): Promise<void> {
  const row = (await client.query<{ status: string }>("SELECT status FROM accounts WHERE id = $1", [accountId])).rows[0];
  if (row?.status === "paused" || row?.status === "cancelled") throw new AccountNotActiveError(`account ${accountId} is not active`);
}

/** A scope whose feature is off is not offered (FA-06.4 b), so a call that names one is refused as a scope the app never asked for, with nothing written. */
async function refuseHiddenScopes(ctx: RouteContext, scopes: readonly string[]): Promise<void> {
  if (scopes.length === 0) return;
  const hidden = await hiddenAppScopes(ctx.pool, ctx.principal.accountId);
  if (scopes.some((s) => hidden.has(s))) throw mapAppError(new Error("scope_not_requested"));
}

const inTenant = <T>(ctx: RouteContext, f: (cat: AppCatalog, client: PoolClient) => Promise<T>): Promise<T> =>
  withTenant(ctx.pool, ctx.principal.accountId, ctx.principal.userId, async (client) => {
    try {
      return await f(new AppCatalog(client), client);
    } catch (err) {
      throw mapAppError(err);
    }
  });

/** Names of the people behind uploads and audit rows. A missing or unnamed user is "Unknown", never a blank. */
async function userNames(client: PoolClient, ids: (string | null)[]): Promise<Map<string, string>> {
  const want = [...new Set(ids.filter((i): i is string => i !== null))];
  if (want.length === 0) return new Map();
  const { rows } = await client.query<{ id: string; name: string | null }>("SELECT id, name FROM users WHERE id = ANY($1::uuid[])", [want]);
  return new Map(rows.filter((r) => r.name && r.name.trim() !== "").map((r) => [r.id, r.name as string]));
}

const COMMON = { minRole: "admin", idempotency: "never", rateClass: "write", sessionLimit: SESSION_LIMITS.appOwner, paramsSchema: idParams } as const;
const OWNER_NOTE =
  "Session only, owner or admin; the account is the caller's own. App names are user text: show them escaped. 404 `surface_off` when apps are off for the account; 404 `app_not_found` for an app that is not this account's.";

export const appRoutes: RouteEntry[] = [
  {
    method: "GET",
    path: "/api/v1/apps",
    operationId: "listApps",
    summary: "List the account's apps, one row per app and version",
    description: `${OWNER_NOTE} Each row has the app name, the version, its status (\`pending\` or \`approved\`), the scopes it asks for, the scopes approved, whether that version is the installed one, and who uploaded it ("Unknown" when no one is recorded). \`displayName\` is the name with the version, for pickers. Each row carries its version's \`bundleSha256\`. The installed row also carries the install record the app window is built from: \`installId\`, the manifest \`entry\` path and \`usercontentOrigin\` (null while apps are not set up on the deployment); those three are null on every other row. A scope whose ops all sit on a feature that is off for the account (the pipeline scopes with the pipeline off) is left out of \`requestedScopes\` and \`approvedScopes\`; nothing already approved is removed, it only stops being offered. Every row also carries \`uploadedAt\` and a \`backend\` summary (whether the version's manifest declares a backend, the hosts it may reach, and the names of the secrets whose own host is also allowed).`,
    minRole: "admin",
    idempotency: "never",
    responseSchema: listResponse,
    async handler(ctx) {
      return inTenant(ctx, async (cat, client) => {
        const rows = await cat.list();
        const names = await userNames(client, rows.map((r) => r.createdBy));
        const installs = await installRecords(client);
        const backends = await versionBackends(client);
        const hidden = await hiddenAppScopes(ctx.pool, ctx.principal.accountId);
        return {
          items: rows.map((r) => {
            const rec = r.installed ? installs.get(r.appId) : undefined;
            return {
            appId: r.appId,
            appName: r.name,
            version: r.version,
            displayName: `${r.name} ${r.version}`,
            status: r.status,
            requestedScopes: r.requestedScopes.filter((s) => !hidden.has(s)),
            approvedScopes: r.approvedScopes.filter((s) => !hidden.has(s)),
            installed: r.installed,
            uploaderName: (r.createdBy && names.get(r.createdBy)) || UNKNOWN,
            bundleSha256: r.bundleSha256,
            installId: rec?.installId ?? null,
            entry: rec?.entry ?? null,
            usercontentOrigin: rec ? usercontentOriginFor(rec.installId) : null,
            uploadedAt: r.createdAt.toISOString(),
            backend: backends.get(r.versionId) ?? { declared: false, egress: [], egressFromSecret: [], impliedEgress: [], connections: [] },
            };
          }),
        };
      });
    },
  },
  {
    method: "GET",
    path: "/api/v1/apps/audit",
    operationId: "listAppAudit",
    summary: "The account's app audit trail, newest first (a deleted app keeps its name)",
    description: `${OWNER_NOTE} \`limit\` is 1 to 200 (default 50). Each row names the actor ("Unknown" when no one is recorded).`,
    minRole: "admin",
    idempotency: "never",
    querySchema: auditQuery,
    responseSchema: auditResponse,
    async handler(ctx, input) {
      const { limit } = input.query as z.infer<typeof auditQuery>;
      return inTenant(ctx, async (cat, client) => {
        const rows = await cat.auditList(limit);
        const names = await userNames(client, rows.map((r) => r.actor));
        return {
          items: rows.map((r) => ({
            id: r.id,
            appId: r.appId,
            appName: r.appName,
            action: r.action,
            actorName: (r.actor && names.get(r.actor)) || UNKNOWN,
            ...(r.bundleSha256 ? { bundleSha256: r.bundleSha256 } : {}),
            detail: r.detail ?? {},
            at: r.at.toISOString(),
          })),
        };
      });
    },
  },
  {
    ...COMMON,
    method: "POST",
    path: "/api/v1/apps/{id}/install",
    operationId: "installApp",
    summary: "Install an app's pending version with the scopes the owner allows",
    description:
      `${OWNER_NOTE} The hash is compared with the stored version's on the server. A subset of the requested scopes may be sent; the rest are not granted. Refused with nothing written: 409 \`already_installed\`, \`version_mismatch\`, \`app_taken_down\`, 422 \`scope_not_requested\` (also for a scope whose feature is off), ` +
      "and the account's normal not-active answer for a paused or cancelled account.",
    bodySchema: installBody,
    responseSchema: installResponse,
    successStatus: 201,
    extraResponses: { "409": "Error `already_installed`, `version_mismatch`, `app_taken_down` or `account_not_active`.", "422": "Error `scope_not_requested`." },
    async handler(ctx, input) {
      const id = appId((input.params as { id: string }).id);
      const body = input.body as z.infer<typeof installBody>;
      return inTenant(ctx, async (cat, client) => {
        await requireActive(client, ctx.principal.accountId);
        if (await appRouteDeps.isTakenDown(client, id)) throw new ApiError(409, "app_taken_down", "staff have taken this app down");
        await refuseHiddenScopes(ctx, body.scopes);
        return { installId: await cat.install(id, ctx.principal.userId, body.bundleSha256, body.scopes) };
      });
    },
  },
  {
    ...COMMON,
    method: "POST",
    path: "/api/v1/apps/{id}/versions/approve",
    operationId: "approveAppVersion",
    summary: "Approve the version waiting for approval; the scopes sent are the full set the owner now allows",
    description:
      `${OWNER_NOTE} The hash is compared with the waiting version's on the server. The approved scopes become exactly the list sent: a scope the update added is granted only if it is in the list, and one left out is removed (the audit row records \`added\` and \`removed\`). ` +
      "Refused with nothing written: 409 `app_not_installed`, `no_pending_version`, `version_mismatch`, `app_taken_down`, `account_not_active`, 422 `scope_not_requested`.",
    bodySchema: installBody,
    responseSchema: doneResponse,
    extraResponses: { "409": "Error `app_not_installed`, `no_pending_version`, `version_mismatch`, `app_taken_down` or `account_not_active`.", "422": "Error `scope_not_requested`." },
    async handler(ctx, input) {
      const id = appId((input.params as { id: string }).id);
      const body = input.body as z.infer<typeof installBody>;
      return inTenant(ctx, async (cat, client) => {
        await requireActive(client, ctx.principal.accountId);
        if (await appRouteDeps.isTakenDown(client, id)) throw new ApiError(409, "app_taken_down", "staff have taken this app down");
        const mine = (await cat.list()).filter((r) => r.appId === id);
        if (mine.some((r) => r.installed) && !mine.some((r) => r.status === "pending")) throw new ApiError(409, "no_pending_version", APP_REFUSALS["no_pending_version"]!.message);
        await refuseHiddenScopes(ctx, body.scopes);
        // A scope hidden only because its feature is off stays approved: the list sent never carries it, and turning the feature back on must not have lost the owner's yes.
        const hidden = await hiddenAppScopes(ctx.pool, ctx.principal.accountId);
        const asked = new Set(mine.filter((r) => r.status === "pending").flatMap((r) => r.requestedScopes));
        const keep = mine.filter((r) => r.installed).flatMap((r) => r.approvedScopes).filter((s) => hidden.has(s) && asked.has(s));
        await cat.approve(id, ctx.principal.userId, body.bundleSha256, [...body.scopes, ...keep]);
        return { ok: true as const };
      });
    },
  },
  {
    ...COMMON,
    method: "POST",
    path: "/api/v1/apps/{id}/versions/reject",
    operationId: "rejectAppVersion",
    summary: "Reject the version waiting for approval; the approved version is untouched",
    description: `${OWNER_NOTE} Drops the waiting version and its unreferenced files. 409 \`no_pending_version\` when nothing is waiting.`,
    responseSchema: doneResponse,
    extraResponses: { "409": "Error `no_pending_version`." },
    async handler(ctx, input) {
      const id = appId((input.params as { id: string }).id);
      return inTenant(ctx, async (cat) => {
        await cat.reject(id, ctx.principal.userId);
        return { ok: true as const };
      });
    },
  },
  {
    ...COMMON,
    method: "POST",
    path: "/api/v1/apps/{id}/scopes/revoke",
    operationId: "revokeAppScope",
    summary: "Revoke one approved scope; the app stays installed, even with no scopes left",
    description: `${OWNER_NOTE} Takes effect on the next bridge call that needs the scope. Never blocked by a paused or cancelled account. 409 \`app_not_installed\` when the app is not installed, \`scope_not_approved\` when the scope is not approved.`,
    bodySchema: revokeBody,
    responseSchema: doneResponse,
    extraResponses: { "409": "Error `app_not_installed` or `scope_not_approved`." },
    async handler(ctx, input) {
      const id = appId((input.params as { id: string }).id);
      const body = input.body as z.infer<typeof revokeBody>;
      return inTenant(ctx, async (cat) => {
        const mine = (await cat.list()).filter((r) => r.appId === id);
        if (mine.length > 0 && !mine.some((r) => r.installed)) throw new ApiError(409, "app_not_installed", APP_REFUSALS["app_not_installed"]!.message);
        await cat.revokeScope(id, ctx.principal.userId, body.scope);
        return { ok: true as const };
      });
    },
  },
  {
    ...COMMON,
    method: "POST",
    path: "/api/v1/apps/{id}/uninstall",
    operationId: "uninstallApp",
    summary: "Uninstall an app: the install and its approved scopes go together; the app and its versions stay",
    description: `${OWNER_NOTE} Takes effect on the next bridge call. Never blocked by a paused or cancelled account. 409 \`app_not_installed\` when it is not installed.`,
    responseSchema: doneResponse,
    extraResponses: { "409": "Error `app_not_installed`." },
    async handler(ctx, input) {
      const id = appId((input.params as { id: string }).id);
      return inTenant(ctx, async (cat) => {
        await cat.uninstall(id, ctx.principal.userId);
        return { ok: true as const };
      });
    },
  },
  {
    ...COMMON,
    method: "DELETE",
    path: "/api/v1/apps/{id}",
    operationId: "deleteApp",
    summary: "Delete an app, its versions and its unreferenced files; the audit rows stay with the app's name",
    description: `${OWNER_NOTE} Never blocked by a paused or cancelled account. Every later call on the id is 404 \`app_not_found\`.`,
    responseSchema: doneResponse,
    async handler(ctx, input) {
      const id = appId((input.params as { id: string }).id);
      return inTenant(ctx, async (cat) => {
        await cat.remove(id, ctx.principal.userId);
        return { ok: true as const };
      });
    },
  },
  {
    ...COMMON,
    method: "GET",
    path: "/api/v1/apps/{id}/model-limits",
    operationId: "getAppModelLimits",
    summary: "The limits on the app's model calls: the owner's setting, or the defaults when none is set",
    description: `${OWNER_NOTE} Calls a day and calls a minute are counted per app, so a reinstall keeps them; the two size limits are per call. \`isDefault\` is true when the owner has set nothing. \`defaults\` and \`ceilings\` are the built-in figures and the highest the owner can set.`,
    responseSchema: limitsResponse,
    async handler(ctx, input) {
      const id = appId((input.params as { id: string }).id);
      return inTenant(ctx, async (cat, client) => {
        if (!(await cat.list()).some((r) => r.appId === id)) throw new ApiError(404, "app_not_found", APP_REFUSALS["app_not_found"]!.message);
        const set = await new AppBridgeStore(client).getModelLimits(id);
        return { limits: set ?? { ...DEFAULT_MODEL_LIMITS }, isDefault: set === null, defaults: { ...DEFAULT_MODEL_LIMITS }, ceilings: { ...MAX_MODEL_LIMITS } };
      });
    },
  },
  {
    ...COMMON,
    minRole: "owner",
    method: "PUT",
    path: "/api/v1/apps/{id}/model-limits",
    operationId: "setAppModelLimits",
    summary: "Set the limits on the app's model calls (owner only; never above the ceilings)",
    description: `${OWNER_NOTE} Only the account's owner can change these; an admin gets 403. A figure above its ceiling is refused with 422. Takes effect on the next model call, and a model call made after a limit is reached is never sent.`,
    bodySchema: limitsBody,
    responseSchema: doneResponse,
    async handler(ctx, input) {
      const id = appId((input.params as { id: string }).id);
      const body = input.body as z.infer<typeof limitsBody>;
      return inTenant(ctx, async (cat, client) => {
        if (!(await cat.list()).some((r) => r.appId === id)) throw new ApiError(404, "app_not_found", APP_REFUSALS["app_not_found"]!.message);
        await new AppBridgeStore(client).setModelLimits(ctx.principal.accountId, id, ctx.principal.userId, body);
        return { ok: true as const };
      });
    },
  },
];
