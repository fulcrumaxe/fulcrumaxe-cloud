import type { Pool } from "pg";
import { reportError } from "@fx/telemetry";
import { AppBridgeStore, BRIDGE_CALLS_PER_DAY, type BridgeAudit, type BridgeInstall } from "@fx/db/src/appBridge.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { requireOperationSurface, requireSurface } from "../surfaceGate.js";
import { assertRouteAccess } from "../access.js";
import { ApiError, mapError, RateLimitedError } from "../errors.js";
import { MAX_REQUEST_BODY_BYTES } from "../handler.js";
import { withIdempotency } from "../idempotency.js";
import { principalIdOf, type Principal } from "../principal.js";
import { enforceBridgeRateLimits } from "../ratelimit/limits.js";
import { PgRateLimitStore, type RateLimitStore } from "../ratelimit/store.js";
import { NO_CONTENT, RawBody, ROLE_RANK, type RouteContext, type RouteEntry } from "../registry.js";
import { ROUTES } from "../routes/index.js";
import { APP_COMMAND_KINDS, opRow, type OpRow } from "./ops.js";
import { DEFAULT_MODEL_LIMITS, MODEL_CALL_OP } from "./modelCaps.js";
import { modelRefusal, parseModelArgs, requireGatewayKey, runModelCall } from "./model.js";
import { relayFetch } from "./relay.js";

/**
 * Forge workspace apps (FA-05a): one apps-bridge call, from the person's own session to an inner route.
 *
 * The order is fixed and every step has its own answer; the first failing step wins and nothing is cached between calls (a revoked scope, an uninstall or a status
 * change bites on the next call):
 *   1 rate buckets (the install's and the account's, charged first so refused calls count)  2 the op's surface and the inner route's surface  3 workspace status
 *   4 the install, in this account  5 the daily window  6 the window's bundle hash is the approved one  7 the op is in the table and is a dispatch  8 the app scope
 *   9 the person's role  10 dispatch.
 * Dispatch never calls the inner handler bare. It builds the route's own input from `args` and runs the inner route's schemas, the body cap, the surface gate, the
 * route access check and idempotency, then the handler, with the CALLING USER'S principal: re-resolved for this request, with the sign-in time removed (a "recent
 * sign-in" step-up check then fails closed) and `viaApp` set for attribution. No token principal is made up anywhere.
 */

export interface BridgeDeps {
  store: (pool: Pool) => RateLimitStore;
  /** Test seam: replaces the plan's per-minute figures. */
  limits?: { install: number; tenant: number };
  dailyCap: number;
  routes: () => readonly RouteEntry[];
}
export const bridgeDeps: BridgeDeps = { store: (pool) => new PgRateLimitStore(pool), dailyCap: BRIDGE_CALLS_PER_DAY, routes: () => ROUTES };

/** `accounts.status` as migration 0606 derives it. The first three may call; the next three may not (a platform hold and a partner suspension both derive to `paused`). */
const ALLOWED_STATUS: readonly string[] = ["active", "model_key_broken", "unsubscribed"];
const REFUSED_STATUS: readonly string[] = ["paused", "past_due", "cancelled"];
const REPO_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The closed set of refusals the bridge itself makes, each with one fixed message. Nothing from an inner error's text is added to them. */
const REFUSALS = {
  app_not_installed: [404, "this app is not installed"],
  version_not_approved: [409, "this app window is out of date; reload it"],
  op_not_allowed: [403, "this operation is not available to apps"],
  forbidden_role: [403, "your role does not allow this operation"],
  workspace_paused: [403, "this workspace is paused"],
  audit_unavailable: [503, "the call could not be recorded and was not made"],
  invalid_request: [400, "the request is not valid"],
} as const;
export const refuse = (code: keyof typeof REFUSALS): ApiError => new ApiError(REFUSALS[code][0], code, REFUSALS[code][1]);
/** `scope_not_approved:<scope>` carries the scope name in its code, as the Spec words it. */
const scopeRefusal = (scope: string): ApiError => new ApiError(403, `scope_not_approved:${scope}`, "this app has not been given that permission");

/**
 * A confirmed call (FA-06.2): only the confirm endpoint makes one, with the person's session, from the click handler of the shell's own card. `check` runs the per-call
 * checks before the card is drawn (a success leaves no row: the outcome row follows), `decline` records that the person said no, `send` runs the checks again, writes
 * the record first and then issues the command as the person with the install named as the requester.
 */
export interface ConfirmedCall {
  decision: "check" | "send" | "decline";
  repoId: string;
  kind: string;
  args: Record<string, unknown>;
}

export interface BridgeCall {
  installId: string;
  op: string;
  args: Record<string, unknown>;
  bundleSha256: string;
  idempotencyKey?: string;
  /** Set only by {@link callEngineCommand}. The relay endpoint never sets it, so a relayed `engine.command` (an app's own message) is `op_not_allowed`. */
  confirm?: ConfirmedCall;
}

/** The inner route's concrete path (for the idempotency binding), with the query string the call carries. */
function concretePath(entry: RouteEntry, params: Record<string, string>, query: Record<string, unknown> | undefined): string {
  const path = entry.path.replace(/\{(\w+)\}/g, (_m, name: string) => encodeURIComponent(params[name] ?? ""));
  const qs = query === undefined ? "" : new URLSearchParams(Object.entries(query).map(([k, v]): [string, string] => [k, String(v)])).toString();
  return qs ? `${path}?${qs}` : path;
}

async function dispatch(ctx: RouteContext, entry: RouteEntry, row: OpRow, call: BridgeCall, principal: Principal): Promise<unknown> {
  const params: Record<string, string> = {};
  const input: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(call.args)) {
    if (row.params.includes(key)) {
      if (typeof value !== "string") throw refuse("invalid_request");
      params[key] = value;
    } else if (row.inputKeys.includes(key)) input[key] = value;
    else throw refuse("invalid_request"); // an argument the route does not take
  }
  if (row.params.some((p) => params[p] === undefined)) throw refuse("invalid_request");
  const parsedParams = (entry.paramsSchema ? entry.paramsSchema.parse(params) : params) as Record<string, string>;
  const query = row.input === "query" && entry.querySchema ? (entry.querySchema.parse(input) as Record<string, unknown>) : undefined;
  const rawBody = row.input === "body" ? JSON.stringify(input) : "";
  if (Buffer.byteLength(rawBody, "utf8") > MAX_REQUEST_BODY_BYTES) throw refuse("invalid_request");
  const body = row.input === "body" && entry.bodySchema ? entry.bodySchema.parse(input) : undefined;
  await requireOperationSurface(ctx.pool, principal.accountId, entry.operationId);
  assertRouteAccess(principal, entry);
  const done = await withIdempotency(
    ctx.pool,
    {
      accountId: principal.accountId,
      principalId: principalIdOf(principal),
      method: entry.method,
      path: concretePath(entry, parsedParams, query),
      mode: entry.idempotency,
      headerKey: call.idempotencyKey ?? null,
      rawBody,
    },
    async () => {
      const out = await entry.handler(
        { pool: ctx.pool, principal, idempotencyKey: call.idempotencyKey ?? null, markReplayed: () => undefined, signal: ctx.signal, wantsStream: false },
        { params: parsedParams, query, body },
      );
      if (out instanceof RawBody) throw new Error(`${entry.operationId} answered a stream to the bridge`);
      return { status: 200, body: out === NO_CONTENT ? null : out };
    },
  );
  return done.body;
}

/** One audit row in its own transaction, so it stands whatever the call does next. */
function record(pool: Pool, principal: Principal, row: BridgeAudit): Promise<void> {
  return withTenant(pool, principal.accountId, principal.userId, (client) => new AppBridgeStore(client).audit(row));
}

/** Runs one bridge call. Returns the inner route's answer; every refusal is thrown as an `ApiError` with a code from the closed set. */
export async function callBridge(ctx: RouteContext, call: BridgeCall): Promise<unknown> {
  const { pool, principal } = ctx;
  const row = opRow(call.op);
  const base = { userId: principal.userId, op: call.op, bundleSha256: call.bundleSha256 };
  let install: BridgeInstall | null = null;
  let target: string | null = null;
  let wrote = false;
  let finalDone = false;

  // The final row follows every call. Before a write ran, a failure to record it refuses the call; after, the effect stands and the failure is reported.
  const final = async (outcome: "ok" | "refused" | "error", code: string | null): Promise<void> => {
    try {
      await record(pool, principal, { ...base, installId: install === null ? null : call.installId, phase: "final", outcome, errorCode: code, targetId: target });
    } catch (err) {
      reportError(err, { stage: "app_bridge.audit" });
      if (!wrote) throw refuse("audit_unavailable");
    }
  };

  try {
    // 1. Charged first, so a call refused further down counts too. A refused call writes one aggregate row per install and minute, never one per call.
    const store = bridgeDeps.store(pool);
    const wait = await enforceBridgeRateLimits(store, pool, { accountId: principal.accountId, installId: call.installId }, bridgeDeps.limits);
    if (wait !== null) throw new RateLimitedError(wait);
    // 2. The surfaces: the op's own and the inner route's. With one off, no install is read.
    if (row !== undefined) {
      await requireSurface(pool, principal.accountId, row.surface);
      const innerRoute = row.operationId ?? row.route;
      if (innerRoute !== undefined) await requireOperationSurface(pool, principal.accountId, innerRoute);
    }
    // 3. Workspace status, read on every call. A status the table does not know is an error, never "allowed".
    const status = await withTenant(pool, principal.accountId, async (c) => (await c.query<{ status: string }>(`SELECT status FROM accounts WHERE id = $1`, [principal.accountId])).rows[0]?.status);
    if (status !== undefined && REFUSED_STATUS.includes(status)) throw refuse("workspace_paused");
    if (status === undefined || !ALLOWED_STATUS.includes(status)) throw new Error(`app bridge: unexpected account status ${String(status)}`);
    // 4. The install, in this session's account only. Another account's install answers exactly as a made-up id does.
    install = await withTenant(pool, principal.accountId, principal.userId, (c) => new AppBridgeStore(c).resolve(call.installId, bridgeDeps.dailyCap));
    if (install === null) throw refuse("app_not_installed");
    // 5. The daily window: this install's calls in the last 24 hours.
    if (install.callsToday >= bridgeDeps.dailyCap) throw new RateLimitedError(3600);
    // 6. The window's own bundle hash against the approved one: a stale window gets nothing until it reloads.
    if (call.bundleSha256 !== install.bundleSha256) throw refuse("version_not_approved");
    // 7. The op, dispatched on its one class. A `confirm` op is refused unless it arrives on the confirm endpoint (the shell's card, the person's click) and names a kind an app may ask for;
    // a dispatch op needs an inner route; a model or relay op has none and passes (the relay op, `backend.fetch`, asks below for a member).
    if (row === undefined) throw refuse("op_not_allowed");
    if (row.cls === "confirm") {
      if (call.confirm === undefined || row.route === undefined || !APP_COMMAND_KINDS.includes(call.confirm.kind)) throw refuse("op_not_allowed");
    } else if (row.cls === "dispatch" && row.operationId === undefined) throw refuse("op_not_allowed");
    // 8. The permission the owner approved, then 9. the role of the person using the app.
    if (!install.approvedScopes.includes(row.scope)) throw scopeRefusal(row.scope);
    if (row.cls === "model") {
      if (ROLE_RANK[principal.role] < ROLE_RANK.member) throw refuse("forbidden_role");
      // 10m. The model call. The app's limits first (the owner's, or the built-in defaults), then the arguments (nothing is charged for a malformed one), then the per-minute bucket,
      // then the key kind, then the atomic daily reservation; only then the one request. Both counts are keyed on the APP, so a reinstall (a new install id) does not reset them.
      const appId = install.appId;
      const limits = (await withTenant(pool, principal.accountId, (c) => new AppBridgeStore(c).getModelLimits(appId))) ?? DEFAULT_MODEL_LIMITS;
      const margs = parseModelArgs(call.args, limits);
      const minute = await withTenant(pool, principal.accountId, (c) => store.checkAndIncrement(`session:${principal.accountId}:app-model-${appId.toLowerCase()}:w60`, limits.perMinute, c, 60));
      if (!minute.allowed) throw modelRefusal("model_minute_limit");
      await requireGatewayKey(pool, principal.accountId, principal.userId);
      // The slot is reserved BEFORE the request, atomically with the count (one advisory-locked function, committed before the call), so concurrent calls cannot pass the cap together.
      // If the reservation cannot be written nothing is sent; at the cap the answer is the named limit and nothing is sent.
      let reserved: string | null;
      try {
        reserved = await withTenant(pool, principal.accountId, principal.userId, (c) => new AppBridgeStore(c).reserveModelCall(principal.userId, call.installId, call.bundleSha256, MODEL_CALL_OP, limits.dailyCalls));
      } catch (err) {
        reportError(err, { stage: "app_bridge.audit" });
        throw refuse("audit_unavailable");
      }
      if (reserved === null) throw modelRefusal("model_daily_limit");
      const out = await runModelCall(pool, principal.accountId, principal.userId, margs);
      // Token counts only: never the prompt, the reply or the key.
      if (out.ok && out.usage) target = `in:${out.usage.inputTokens} out:${out.usage.outputTokens}`;
      if (out.ok || out.sent) wrote = true; // a request may have gone out: the effect stands, so a failed record is reported, not turned into a refusal
      finalDone = true;
      await final(out.ok ? "ok" : out.sent ? "error" : "refused", out.ok ? null : out.error.code);
      if (!out.ok) throw out.error;
      return { text: out.text, usage: out.usage === null ? null : { input_tokens: out.usage.inputTokens, output_tokens: out.usage.outputTokens } };
    }
    const entry = row.cls === "relay" ? undefined : bridgeDeps.routes().find((r) => r.operationId === (row.cls === "confirm" ? row.route : row.operationId));
    if ((row.cls === "dispatch" || row.cls === "confirm") && entry === undefined) throw refuse("op_not_allowed");
    if (ROLE_RANK[principal.role] < ROLE_RANK[entry?.minRole ?? "member"]) throw refuse("forbidden_role");
    // 10. Dispatch as the person, with no recent-sign-in time, and written to the record first when it writes.
    const inner: Principal = { ...principal, viaApp: { installId: call.installId, appId: install.appId } };
    delete inner.sessionStartMs;
    if (row.cls === "confirm" && call.confirm !== undefined) {
      const c = call.confirm;
      if (entry === undefined) throw refuse("op_not_allowed");
      // What the route would take, checked here too, so a card is never drawn for a command the route would refuse and a decline names a real repo.
      const idOk = entry.paramsSchema ? entry.paramsSchema.safeParse({ id: c.repoId }) : { success: true as const, data: { id: c.repoId } };
      if (!REPO_UUID.test(c.repoId) || !idOk.success || !entry.bodySchema || !entry.bodySchema.safeParse({ kind: c.kind, args: c.args }).success) throw refuse("invalid_request");
      target = c.repoId.slice(0, 64);
      if (c.decision === "check") return { state: "allowed" };
      if (c.decision === "decline") {
        await final("refused", "declined");
        return { state: "declined" };
      }
      try {
        await record(pool, principal, { ...base, installId: call.installId, phase: "dispatched", outcome: "started", targetId: target });
      } catch (err) {
        reportError(err, { stage: "app_bridge.audit" });
        throw refuse("audit_unavailable");
      }
      wrote = true;
      const sendRow: OpRow = { ...row, cls: "dispatch", operationId: row.route, params: ["id"], input: "body", inputKeys: ["kind", "args"] };
      const out = (await dispatch(ctx, entry, sendRow, { ...call, args: { id: c.repoId, kind: c.kind, args: c.args } }, inner)) as { command_id?: unknown } | null;
      if (out !== null && typeof out === "object" && typeof out.command_id === "string") target = out.command_id.slice(0, 64); // the final row names the command it issued
      await final("ok", null);
      return { state: "sent" };
    }
    if (row.writes) {
      // The record holds an id only once the inner route's own params schema has accepted it; anything else leaves it empty (dispatch refuses the call below).
      const named: Record<string, string> = {};
      for (const k of row.params) if (typeof call.args[k] === "string") named[k] = call.args[k] as string;
      const okParams = entry === undefined ? { success: false as const } : entry.paramsSchema ? entry.paramsSchema.safeParse(named) : { success: true as const, data: named };
      const id: unknown = okParams.success ? (okParams.data as Record<string, unknown>).id : undefined;
      target = typeof id === "string" ? id.slice(0, 64) : null;
      try {
        await record(pool, principal, { ...base, installId: call.installId, phase: "dispatched", outcome: "started", targetId: target });
      } catch (err) {
        reportError(err, { stage: "app_bridge.audit" });
        throw refuse("audit_unavailable");
      }
      wrote = true;
    }
    if (row.cls === "relay") {
      const out = await relayFetch(pool, { installId: call.installId, appId: install.appId, userId: principal.userId, accountId: principal.accountId, args: call.args });
      await final("ok", null);
      return out;
    }
    if (entry === undefined) throw refuse("op_not_allowed");
    const result = await dispatch(ctx, entry, row, call, inner);
    await final("ok", null);
    return result;
  } catch (err) {
    if (err instanceof RateLimitedError) {
      // Aggregated and best effort: the refusal itself is the answer, and nothing ran.
      // The install id goes in as named: the database keeps it only when it is this account's own install, and writes no app and no install otherwise.
      await record(pool, principal, { ...base, installId: call.installId, op: "bridge.rate_limited", phase: "aggregate", outcome: "rate_limited", errorCode: "rate_limited" }).catch((e: unknown) =>
        reportError(e, { stage: "app_bridge.audit" }),
      );
      throw err;
    }
    if (err instanceof ApiError && err.code === "audit_unavailable") throw err;
    if (finalDone) throw err;
    const { status, body } = mapError(err, "-");
    await final(status >= 500 ? "error" : "refused", body.error.code);
    throw err;
  }
}

/**
 * The confirm endpoint's call (D#473 FA-06.2): `engine.command`, only for a session, only from the shell's own card. It is `callBridge` with the confirmed decision set, so
 * every per-call check and the audit record are the bridge's own.
 */
export function callEngineCommand(ctx: RouteContext, call: { installId: string; bundleSha256: string; idempotencyKey?: string; confirm: ConfirmedCall }): Promise<unknown> {
  return callBridge(ctx, { installId: call.installId, op: "engine.command", args: {}, bundleSha256: call.bundleSha256, idempotencyKey: call.idempotencyKey, confirm: call.confirm });
}
