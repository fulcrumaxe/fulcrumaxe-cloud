import { z } from "zod";
import type { RouteContext, RouteEntry } from "../registry.js";
import { SESSION_LIMITS } from "../ratelimit/session.js";
import { ApiError } from "../errors.js";
import { createServer, getServer, listServers, quoteScalewayServer, quoteServer, type ServerCtx } from "../machines/servers.js";
import { getCatalog } from "../machines/catalog.js";
import { deleteManagedServer, markDeleteFailed, retryPublicAddress } from "../machines/lifecycle.js";
import { deleteOrphan, keepOrphan, rebootManagedServer } from "../machines/actions.js";
import { startProjectServerDelete } from "../machines/projectServer.js";
import { mapError } from "./machine-credential.js";
import { mapScalewayError } from "./machine-credential-scaleway.js";

/**
 * D#845 MC-4: quote and create a Hetzner Cloud server. All three routes are session-only (`principals` omitted: an API token gets 403) and owner or admin.
 * The quote and the create open the person's stored Hetzner token, so each is rate-limited as the credential route is.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MONEY = /^[0-9]{1,6}(\.[0-9]{1,6})?$/;
/** Scaleway money has up to 9 decimals (nanos); Hetzner's MONEY above is untouched. */
const SCALEWAY_MONEY = /^[0-9]{1,6}(\.[0-9]{1,9})?$/;
const TYPE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const LOCATION = /^[a-z0-9][a-z0-9._-]{0,15}$/;
/** Hetzner server names are host names. */
const NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

const priceSchema = z.strictObject({ currency: z.string().regex(/^[A-Z]{3}$/), hourly_gross: z.string().regex(MONEY), monthly_gross: z.string().regex(MONEY), ipv4_monthly_gross: z.string().regex(MONEY) });
const createBody = z.strictObject({
  server_type: z.string().regex(TYPE),
  location: z.string().regex(LOCATION),
  name: z.string().regex(NAME).optional(),
  ssh_key_id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  quoted: priceSchema,
  // D#6: the machines profile only, where the server gets Workspaces. The full product refuses it.
  // `network` absent means private only (Tailscale): a public address is never made without being asked for.
  workspaces: z.strictObject({ network: z.enum(["tunnel", "tailscale"]).optional(), tailscale_auth_key: z.string().min(1).max(220).optional(), owner_code_sha256: z.string().length(64), people: z.number().int().min(1).max(100) }).optional(),
});
/** Scaleway offer names are upper case (`EM-A115X-SSD`) and longer than Hetzner's. */
const SCALEWAY_TYPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;
const PROVIDER = z.enum(["hetzner_cloud", "scaleway_elastic_metal"]).optional();
const quoteQuery = z.strictObject({ server_type: z.string(), location: z.string().regex(LOCATION), provider: PROVIDER }).refine((q) => (q.provider === "scaleway_elastic_metal" ? SCALEWAY_TYPE : TYPE).test(q.server_type), { path: ["server_type"], message: "not a server type of this provider" });
const catalogQuery = z.strictObject({ location: z.string().regex(LOCATION).optional(), provider: PROVIDER });
const idParams = z.object({ id: z.string() });
const deleteQuery = z.strictObject({ remove_projects: z.enum(["true", "false"]).optional(), remove_anyway: z.enum(["true", "false"]).optional() });
export const addressRetryResultSchema = z.object({ id: z.string().uuid(), certificate: z.enum(["there", "ordered"]) });
export const rebootResultSchema =z.object({ id: z.string().uuid(), status: z.string(), rebooting: z.literal(true) });
export const keepResultSchema = z.object({ id: z.string().uuid(), status: z.literal("orphaned"), kept: z.literal(true), already_kept: z.boolean() });
const listQuery = z.strictObject({ repo_id: z.string().regex(UUID).optional() });
const deleteWithProjectBody = z.strictObject({ repo_id: z.string().regex(UUID), removal_pr: z.boolean() });
const deleteWithProjectResult = z.object({ id: z.string().uuid(), repo_id: z.string().uuid(), status: z.literal("deleting") });
export const deleteResultSchema = z.object({ id: z.string().uuid(), status: z.enum(["deleted", "removed"]), already_deleted: z.boolean() });

export const serverQuoteSchema = priceSchema.extend({
  // A Scaleway price has up to 9 decimals; every Hetzner price fits this too, and the create body's `quoted` keeps the stricter MONEY.
  hourly_gross: z.string().regex(SCALEWAY_MONEY),
  monthly_gross: z.string().regex(SCALEWAY_MONEY),
  tier: z.enum(["standard", "kvm_unconfirmed"]),
  tier_notice: z.string(),
  billed_by: z.string(),
  server_type: z.string(),
  location: z.string(),
  available: z.boolean(),
  provider: z.literal("scaleway_elastic_metal").optional(),
  price_period: z.literal("hourly").optional(),
  price_basis: z.literal("unverified").optional(),
  price_note: z.string().optional(),
  setup_fee: z.string().regex(SCALEWAY_MONEY).optional(),
});
export const serverSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  kind: z.literal("hetzner_cloud"),
  status: z.string(),
  server_type: z.string().nullable(),
  location: z.string().nullable(),
  public_ipv4: z.string().nullable(),
  ssh_key_id: z.number().int().nullable(),
  failure_code: z.string().nullable(),
  price: priceSchema.nullable(),
  claude_signed_in: z.boolean().nullable(),
  gh_login: z.boolean(),
  engine_token_login: z.boolean(),
  gh_signed_in_login: z.string().nullable(),
  created_at: z.string(),
  runner_id: z.string().uuid().nullable(),
  status_at: z.string(),
  kept: z.boolean(),
  last_seen_at: z.string().nullable(),
  network: z.enum(["tunnel", "tailscale"]).optional(),
  address: z.string().optional(),
  hetzner_number: z.string().optional(),
  remove_offered: z.boolean().optional(),
  job: z.object({ direction: z.enum(["park", "unpark"]), step: z.string(), failed_step: z.string().nullable(), cancel_requested: z.boolean() }).nullable(),
  boot: z.object({ stage: z.string(), status: z.enum(["started", "failed"]), error_class: z.enum(["stage_failed"]).nullable(), at: z.string(), stalled: z.boolean() }).nullable(),
  placed_projects: z.array(z.object({ repo_id: z.string().uuid(), name: z.string() })).optional(),
  unsynced_memories: z.object({ count: z.number().int().nullable(), as_of: z.string().nullable() }).optional(),
});

const catalogPriceSchema = z.object({ location: z.string(), available: z.boolean(), hourly_gross: z.string(), monthly_gross: z.string(), ipv4_monthly_gross: z.string(), stock: z.enum(["low", "available"]).optional(), setup_fee: z.string().optional() });
export const catalogSchema = z.object({
  provider: z.enum(["hetzner_cloud", "scaleway_elastic_metal"]),
  price_basis: z.literal("unverified").optional(),
  currency: z.string(),
  location: z.string().nullable(),
  presets: z.object({ small: z.string().nullable(), medium: z.string().nullable() }),
  locations: z.array(z.object({ name: z.string(), description: z.string(), city: z.string(), country: z.string() })),
  server_types: z.array(z.object({
    name: z.string(), description: z.string(), cores: z.number(), memory_gb: z.number(), disk_gb: z.number(), architecture: z.string(), cpu_type: z.string(), locations: z.array(catalogPriceSchema),
  })),
  fetched_at: z.string(),
});
export const serverListSchema = z.object({ servers: z.array(serverSchema) });

/** D#6: a verification run reads the page, and what it reads reaches a model: a machine's public address is left out. */
const forViewer = <T extends { public_ipv4: string | null }>(ctx: RouteContext, server: T): T =>
  ctx.principal.kind === "session" && ctx.principal.verify ? { ...server, public_ipv4: null, address: undefined } : server;
const serverCtx = (ctx: RouteContext): ServerCtx => ({ pool: ctx.pool, principal: { accountId: ctx.principal.accountId, userId: ctx.principal.userId, role: ctx.principal.role } });
const CREATE_409 = "Error `server_creating`: another server is already being made for this account (any key); wait and try again.";
const EXTRA = {
  "409": "Error `price_changed`: the live price differs from `quoted` by any amount; nothing was created, and `data.live` holds the live price. Other 409s are `hetzner_*` codes (limit reached, size not available, name used) and `credential_invalid`.",
  "503": "Error `price_unavailable` or a `hetzner_*` code: Hetzner did not answer, and no price is shown. `not_configured` and `machine_kek_unset` mean Hetzner Cloud servers are off here.",
};

export const machineServerRoutes: RouteEntry[] = [
  {
    method: "GET",
    path: "/api/v1/machine-servers",
    operationId: "listHetznerServers",
    summary: "The Hetzner Cloud servers of this account that have not been deleted, newest first",
    description:
      "Session only, owner or admin. Each entry has the same fields as one server (`runner_id`, `status_at`, `kept`, `last_seen_at`, and `placed_projects`, the projects placed on its runner, and `unsynced_memories`, how many memory files its runner says are not saved yet and when it said so (both null when it never said), which only an owner or admin is sent). Reads the account's own rows only; it does not open the token and does not call Hetzner. " +
      "With `repo_id`, only the server (not being deleted) whose runner holds that repo's placement: none, or one.",
    idempotency: "never",
    rateClass: "read",
    minRole: "admin",
    querySchema: listQuery,
    responseSchema: serverListSchema,
    async handler(ctx, input) {
      const q = (input.query ?? {}) as z.infer<typeof listQuery>;
      return { servers: (await listServers(serverCtx(ctx), q.repo_id?.toLowerCase())).map((server) => forViewer(ctx, server)) };
    },
  },
  {
    method: "GET",
    path: "/api/v1/machine-servers/catalog",
    operationId: "getHetznerCatalog",
    summary: "The live Hetzner locations and server types, with per-location availability and price, and the Small and Medium sizes for a location",
    description:
      "Session only, owner or admin. Read from Hetzner and cached for at most five minutes per account. With `location`, `presets` names the cheapest available x86 shared type with at least 4 vCPU and 8 GB (`small`) and at least 8 vCPU and 16 GB (`medium`) there, or null; " +
      "without it, both are null. With no token connected the answer is 404 `not_connected`.",
    minRole: "admin",
    idempotency: "never",
    rateClass: "read",
    sessionLimit: SESSION_LIMITS.machineServerQuote,
    querySchema: catalogQuery,
    responseSchema: catalogSchema,
    extraResponses: EXTRA,
    async handler(ctx, input) {
      const q = input.query as z.infer<typeof catalogQuery>;
      try {
        return await getCatalog(serverCtx(ctx), { ...(q.location === undefined ? {} : { location: q.location }), ...(q.provider === undefined ? {} : { provider: q.provider }) });
      } catch (err) {
        throw q.provider === "scaleway_elastic_metal" ? mapScalewayError(err) : mapError(err);
      }
    },
  },
  {
    method: "GET",
    path: "/api/v1/machine-servers/quote",
    operationId: "quoteHetznerServer",
    summary: "The live price of a Hetzner Cloud server (hourly, monthly and IPv4, gross), with the standard-tier statement that comes before it",
    description: "Session only, owner or admin. Read from Hetzner on every call; there is no cached or guessed price, and with Hetzner down the answer is 503 with none.",
    minRole: "admin",
    idempotency: "never",
    rateClass: "read",
    sessionLimit: SESSION_LIMITS.machineServerQuote,
    querySchema: quoteQuery,
    responseSchema: serverQuoteSchema,
    extraResponses: EXTRA,
    async handler(ctx, input) {
      const q = input.query as z.infer<typeof quoteQuery>;
      try {
        const input = { serverType: q.server_type, location: q.location };
        return q.provider === "scaleway_elastic_metal" ? await quoteScalewayServer(serverCtx(ctx), input) : await quoteServer(serverCtx(ctx), input);
      } catch (err) {
        throw q.provider === "scaleway_elastic_metal" ? mapScalewayError(err) : mapError(err);
      }
    },
  },
  {
    method: "POST",
    path: "/api/v1/machine-servers",
    operationId: "createHetznerServer",
    summary: "Create a Hetzner Cloud server with the stored token, at the price the person was shown",
    description:
      "Session only, owner or admin. Needs an `Idempotency-Key`: the same key answers the server the first request made and creates nothing more (the answer carries `Idempotent-Replayed: true`). " +
      "`quoted` must equal the live price; any difference is 409 `price_changed` and nothing is created. `ssh_key_id` is required and must be one of the account's own SSH keys at Hetzner (422 `ssh_key_not_found`, nothing created); port 22 is open on the server's firewall. A failure part way undoes what was made (firewall, token, server) and leaves the row `failed`.",
    minRole: "admin",
    idempotency: "required",
    rateClass: "write",
    sessionLimit: SESSION_LIMITS.machineServerCreate,
    bodySchema: createBody,
    responseSchema: serverSchema,
    successStatus: 201,
    extraResponses: { ...EXTRA, "409": `${EXTRA["409"]} ${CREATE_409}`, "503": EXTRA["503"] + " On create only: `server_outcome_unknown` means the create was sent and nobody can say whether the server was made; check the Servers list, and delete any server you did not expect. `create_lock_lost` means the connection that guards creates was lost before anything was sent: nothing was made, and it is safe to try again. The same key answers `server_outcome_unknown` again for as long as the row is `cleanup_failed`." },
    async handler(ctx, input) {
      const b = input.body as z.infer<typeof createBody>;
      if (!ctx.idempotencyKey) throw new ApiError(400, "idempotency_key_required", "an Idempotency-Key is required");
      try {
        const out = await createServer(serverCtx(ctx), {
          idempotencyKey: ctx.idempotencyKey, serverType: b.server_type, location: b.location, quoted: b.quoted,
          sshKeyId: b.ssh_key_id, ...(b.name === undefined ? {} : { name: b.name }),
          ...(b.workspaces === undefined ? {} : { workspaces: { network: b.workspaces.network ?? "tailscale", ...(b.workspaces.tailscale_auth_key === undefined ? {} : { tailscaleAuthKey: b.workspaces.tailscale_auth_key }), ownerCodeSha256: b.workspaces.owner_code_sha256, people: b.workspaces.people } }),
        });
        if (out.reused) ctx.markReplayed?.();
        return out.server;
      } catch (err) {
        throw mapError(err);
      }
    },
  },
  {
    method: "GET",
    path: "/api/v1/machine-servers/{id}",
    operationId: "getHetznerServer",
    summary: "One Hetzner Cloud server of this account",
    description: "Session only, owner or admin. A malformed id is 400 `invalid_request`; an id that is not this account's is 404.",
    minRole: "admin",
    idempotency: "never",
    rateClass: "read",
    paramsSchema: idParams,
    responseSchema: serverSchema,
    async handler(ctx, input) {
      const id = (input.params as { id: string }).id;
      if (!UUID.test(id)) throw new ApiError(400, "invalid_request", "the server id is not valid");
      const server = await getServer(serverCtx(ctx), id.toLowerCase());
      if (!server) throw new ApiError(404, "not_found", "no such server");
      return forViewer(ctx, server);
    },
  },
  {
    method: "DELETE",
    path: "/api/v1/machine-servers/{id}",
    operationId: "deleteHetznerServer",
    summary: "Delete a Hetzner Cloud server of this account: its runner and token are revoked, the server and then its firewall are deleted at Hetzner",
    description:
      "Session only, owner or admin. Safe to repeat: a repeat finishes what an earlier call left, and a server already deleted answers `already_deleted: true` without calling Hetzner. " +
      "Refused with 409 `projects_placed` while projects are placed on the server's runner, unless `remove_projects=true`, which first removes them (their cloud parts only: the server's disk takes the sandbox and snapshots with it). " +
      "A server or firewall Hetzner no longer has counts as deleted. " +
      "`remove_anyway=true` (machines profile only, else 422) is for a server we cannot reach: it deletes as usual where Hetzner can be asked, and where it cannot (dead, removed or other-project token, Hetzner not answering after the usual retries), or where Hetzner has refused the delete for 24 hours, it removes our public names, retires the row and answers `removed`: the server may still exist at Hetzner. Any other refusal (busy, rate limit, delete protection, a Read only token) keeps the row. " +
      "A malformed id is 400 `invalid_request`; an id that is not this account's is 404.",
    minRole: "admin",
    idempotency: "never",
    rateClass: "write",
    sessionLimit: SESSION_LIMITS.machineServerDelete,
    paramsSchema: idParams,
    querySchema: deleteQuery,
    responseSchema: deleteResultSchema,
    extraResponses: {
      "409": "Error `server_creating` (the create is still running; try again), `server_deleting` (a delete of this server is already running, or the server changed meanwhile; try again later), `projects_placed`, `credential_changed` (no Hetzner token is connected), `server_not_in_token_project` (the connected token's Hetzner project does not hold this server) or a `hetzner_*` code. Nothing past the failed step was done; repeat the call to finish.",
      "503": "Error `leases_not_failed`: the runner was revoked but its runs could not be failed yet; repeat the call. Or a `hetzner_*` code.",
    },
    async handler(ctx, input) {
      const id = (input.params as { id: string }).id;
      const q = input.query as z.infer<typeof deleteQuery>;
      // The delete marks the row `deleting` before its later steps, and nothing else would write `failed` for a synchronous delete, so the token's removal would stay refused. Only the mark this
      // request made is failed (by its own `status_at`): a row that a run or another request owns, or one this request refused before marking, is left alone.
      let markedAt: string | undefined;
      try {
        return await deleteManagedServer(serverCtx(ctx), id.toLowerCase(), { removeProjects: q.remove_projects === "true", removeAnyway: q.remove_anyway === "true", onMarked: (at) => { markedAt = at; } });
      } catch (err) {
        const mapped = mapError(err);
        if (markedAt !== undefined) await markDeleteFailed(serverCtx(ctx), id.toLowerCase(), mapped instanceof ApiError ? mapped.code : "delete_failed", markedAt);
        throw mapped;
      }
    },
  },
  {
    method: "POST",
    path: "/api/v1/machine-servers/{id}/reboot",
    operationId: "rebootHetznerServer",
    summary: "Ask Hetzner to reboot a Hetzner Cloud server of this account",
    description:
      "Session only, owner or admin. Sends Hetzner's `reboot` action for a server that is registering, waiting for its Claude sign-in or ready; any other state is 409 `server_not_rebootable`. " +
      "A server Hetzner no longer has is 409 `server_gone`. A malformed id is 400 `invalid_request`; an id that is not this account's, or a server that is not one of its managed servers (`server_not_managed`), is 404.",
    minRole: "admin",
    idempotency: "never",
    rateClass: "write",
    sessionLimit: SESSION_LIMITS.machineServerReboot,
    paramsSchema: idParams,
    responseSchema: rebootResultSchema,
    extraResponses: { "409": "Error `server_not_rebootable`, `server_gone`, `credential_invalid` or a `hetzner_*` code (such as `hetzner_locked`: Hetzner is busy with the server)." },
    async handler(ctx, input) {
      try {
        return await rebootManagedServer(serverCtx(ctx), (input.params as { id: string }).id.toLowerCase());
      } catch (err) {
        throw mapError(err);
      }
    },
  },
  {
    method: "POST",
    path: "/api/v1/machine-servers/{id}/address-retry",
    operationId: "retryServerPublicAddress",
    summary: "Ask again for the certificate of a server that waits for its public address (no new server)",
    description:
      "Session only, owner or admin, machines profile. Only for a server whose setup is waiting for its public address. An active certificate answers `there` and nothing is ordered; otherwise any " +
      "certificate of this server's is removed and a new one ordered (`ordered`), at most once in 30 minutes. A malformed id is 400 `invalid_request`; an id that is not this account's is 404.",
    minRole: "admin",
    idempotency: "never",
    rateClass: "write",
    sessionLimit: SESSION_LIMITS.machineServerAddressRetry,
    paramsSchema: idParams,
    responseSchema: addressRetryResultSchema,
    extraResponses: { "409": "Error `address_not_waiting`, `address_retry_soon` or `public_address_elsewhere`.", "503": "Error `public_address_failed` or `tunnel_not_set`." },
    async handler(ctx, input) {
      try {
        return await retryPublicAddress(serverCtx(ctx), (input.params as { id: string }).id.toLowerCase());
      } catch (err) {
        throw mapError(err);
      }
    },
  },
  {
    method: "POST",
    path: "/api/v1/machine-servers/{id}/keep",
    operationId: "keepOrphanedServer",
    summary: "Keep an orphaned server: the person knows about it and wants it left alone (nothing changes at Hetzner)",
    description:
      "Session only, owner or admin. Only for an orphan (a server with our labels that has no create here): anything else is 409 `not_an_orphan`. Writes one audit row the first time; " +
      "a repeat answers `already_kept: true` and writes nothing. A malformed id is 400 `invalid_request`; an id that is not this account's is 404.",
    minRole: "admin",
    idempotency: "never",
    rateClass: "write",
    sessionLimit: SESSION_LIMITS.machineServerKeep,
    paramsSchema: idParams,
    responseSchema: keepResultSchema,
    extraResponses: { "409": "Error `not_an_orphan`." },
    async handler(ctx, input) {
      try {
        return await keepOrphan(serverCtx(ctx), (input.params as { id: string }).id.toLowerCase());
      } catch (err) {
        throw mapError(err);
      }
    },
  },
  {
    method: "POST",
    path: "/api/v1/machine-servers/{id}/delete-orphan",
    operationId: "deleteOrphanedServer",
    summary: "Delete an orphaned server at Hetzner: the server, then its labelled firewall (a server or firewall Hetzner no longer has counts as deleted)",
    description:
      "Session only, owner or admin. Only for an orphan: any other server is 409 `not_an_orphan` (the ordinary delete is for those). Safe to repeat: a repeat finishes what an earlier call left, " +
      "and an orphan already deleted answers `already_deleted: true` without calling Hetzner. A malformed id is 400 `invalid_request`; an id that is not this account's is 404.",
    minRole: "admin",
    idempotency: "never",
    rateClass: "write",
    sessionLimit: SESSION_LIMITS.machineServerDelete,
    paramsSchema: idParams,
    responseSchema: deleteResultSchema,
    extraResponses: {
      "409": "Error `not_an_orphan`, `credential_changed` (the token that found the orphan is no longer the connected one), `credential_invalid` or a `hetzner_*` code. Repeat the call to finish.",
    },
    async handler(ctx, input) {
      try {
        return await deleteOrphan(serverCtx(ctx), (input.params as { id: string }).id.toLowerCase());
      } catch (err) {
        throw mapError(err);
      }
    },
  },
  {
    method: "POST",
    path: "/api/v1/machine-servers/{id}/delete-with-project",
    operationId: "deleteHetznerServerWithProject",
    summary: "Remove a project from fulcrumaxe and delete the Hetzner Cloud server it is placed on, in one queued run",
    description:
      "Session only, owner or admin. Checks and starts, then answers 202: one queued run removes the project's cloud parts (the machine's own parts are skipped: deleting the server deletes its disk, with the sandbox and snapshots), " +
      "opens the removal PR when `removal_pr` is true, and then deletes the server as `DELETE /api/v1/machine-servers/{id}` does. The server reads `deleting` once the run reaches the delete; deleting it again finishes what a failed run left. " +
      "A malformed id is 400 `invalid_request`; a server that is not this account's is 404.",
    minRole: "admin",
    idempotency: "never",
    rateClass: "write",
    sessionLimit: SESSION_LIMITS.machineServerDelete,
    successStatus: 202,
    paramsSchema: idParams,
    bodySchema: deleteWithProjectBody,
    responseSchema: deleteWithProjectResult,
    extraResponses: {
      "409": "Error `project_not_on_server` (that project is not placed on this server), `server_deleting` (a delete is already running), `credential_changed` (no Hetzner token is connected), `server_not_in_token_project` (the connected token's Hetzner project does not hold this server) or `setup_running` (an install of the project is running). Nothing was done.",
      "503": "Error `not_configured`: the queued run cannot be started here. Nothing was done.",
    },
    async handler(ctx, input) {
      const id = (input.params as { id: string }).id;
      if (!UUID.test(id)) throw new ApiError(400, "invalid_request", "the server id is not valid");
      const b = input.body as z.infer<typeof deleteWithProjectBody>;
      await startProjectServerDelete(serverCtx(ctx), { serverId: id.toLowerCase(), repoId: b.repo_id.toLowerCase(), removalPr: b.removal_pr });
      return { id: id.toLowerCase(), repo_id: b.repo_id.toLowerCase(), status: "deleting" as const };
    },
  },
];
