import { z } from "zod";
import { AppBridgeStore } from "@fx/db/src/appBridge.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { callBridge, callEngineCommand } from "../appBridge/bridge.js";
import { OP_NAME_RE } from "../appBridge/ops.js";
import type { RouteEntry } from "../registry.js";

const installParamsSchema = z.object({ id: z.string().uuid() });

/** What a window sends, and nothing else: the op, its arguments, the bundle hash the window was loaded with and (for a write) an idempotency key. */
const callBodySchema = z
  .object({
    op: z.string().min(3).max(64).regex(OP_NAME_RE),
    args: z.record(z.string(), z.unknown()).default({}),
    bundle_sha256: z.string().regex(/^[0-9a-f]{64}$/),
    idempotency_key: z.string().min(1).max(64).regex(/^[\x21-\x7e]+$/).optional(),
  })
  .strict();

/** The confirm endpoint's body: the person's decision on the shell's card, the repo and the command as the shell parsed them, and the window's bundle hash. */
const confirmBodySchema = z
  .object({
    decision: z.enum(["check", "send", "decline"]),
    repo_id: z.string().min(1).max(64),
    kind: z.string().min(1).max(40),
    args: z.record(z.string(), z.unknown()).default({}),
    bundle_sha256: z.string().regex(/^[0-9a-f]{64}$/),
    idempotency_key: z.string().min(1).max(64).regex(/^[\x21-\x7e]+$/).optional(),
  })
  .strict();

const callResponseSchema = z.object({ result: z.unknown().describe("The inner route's answer, as that route's own response.") });

const callsQuerySchema = z.object({ limit: z.string().optional() });
const callItemSchema = z.object({
  id: z.string(),
  user_id: z.string().uuid(),
  app_name: z.string().nullable(),
  install_id: z.string().uuid().nullable(),
  bundle_sha256: z.string().nullable(),
  op: z.string(),
  phase: z.enum(["dispatched", "final", "aggregate"]),
  outcome: z.enum(["started", "ok", "refused", "error", "rate_limited"]),
  error_code: z.string().nullable(),
  target_id: z
    .string()
    .nullable()
    .describe("For a write op, the inner route's id. For `model.call` it is not an id: it holds the call's token counts as `in:N out:M`, and is empty when none were reported. Never an argument, a prompt or a reply."),
  count: z.number().int(),
  at: z.string(),
});

/** D#473 FA-05a: the apps bridge's server side. A session only: an app never holds a credential, and a token is refused (`session_required`). */
export const appBridgeRoutes: RouteEntry[] = [
  {
    method: "POST",
    path: "/api/v1/app-installs/{id}/calls",
    operationId: "callAppBridge",
    summary: "Make one workspace call on behalf of an installed app",
    description:
      "Session only. Runs the named operation as the calling person, after checking the install, its approved version and permissions, the workspace status, the person's role and the call limits. " +
      "Errors come from a closed set: `app_not_installed`, `version_not_approved`, `op_not_allowed`, `scope_not_approved:<scope>`, `forbidden_role`, `workspace_paused`, `rate_limited`, `audit_unavailable`, `surface_off`, `invalid_request`. " +
      "The `model.call` op (scope `model:call`) answers with the model's text and token counts, and adds `model_minute_limit` and `model_daily_limit` (429, no call made), `input_too_large` (413), " +
      "`no_model_key`, `wrong_key_kind`, `unpriced_model` and `key_rejected` (409), `credits_exhausted` (402), `no_training_provider` (422) and `provider_error` (502).",
    extraResponses: {
      "403": "Errors `op_not_allowed`, `scope_not_approved:<scope>`, `forbidden_role` or `workspace_paused`.",
      "404": "Error `app_not_installed`.",
      "409": "Error `version_not_approved`.",
      "503": "Error `audit_unavailable`: the call could not be recorded, so it was not made.",
    },
    principals: ["session"],
    minRole: "member",
    idempotency: "never",
    rateClass: "write",
    // A coarse cap per account in front of the bridge's own, finer limits (the plan's per-minute figures per install and per account, and the daily window).
    sessionLimit: { name: "app-bridge", account: [{ limit: 600, seconds: 60 }] },
    paramsSchema: installParamsSchema,
    bodySchema: callBodySchema,
    responseSchema: callResponseSchema,
    async handler(ctx, input) {
      const body = input.body as z.infer<typeof callBodySchema>;
      const result = await callBridge(ctx, {
        installId: input.params.id!,
        op: body.op,
        args: body.args,
        bundleSha256: body.bundle_sha256,
        idempotencyKey: body.idempotency_key,
      });
      return { result };
    },
  },
  {
    method: "POST",
    path: "/api/v1/app-installs/{id}/engine-command",
    operationId: "confirmAppEngineCommand",
    summary: "Record and carry out one engine command the person confirmed on an app's card",
    description:
      "Session only (a token is 403 `session_required`; an app holds no credential and never calls this). The shell calls it from the click handler of its own confirmation card. " +
      "`decision` is `check` (before the card: the install, version, scope, role, workspace status and call limits are checked, nothing is recorded on success), `send` (the checks again, a record first, " +
      "then the command is issued as the person, with the install named in the app's call record) or `decline` (a record that the person said no). Approval sentences (`answer_ask`) are 403 `op_not_allowed`. " +
      "Errors come from the same closed set as the bridge's call endpoint, plus the command route's own (`operate_off`, `engine_not_connected`, `halted`, `too_many_pending`).",
    extraResponses: {
      "403": "Errors `op_not_allowed`, `scope_not_approved:<scope>`, `forbidden_role` or `workspace_paused`.",
      "404": "Error `app_not_installed`.",
      "409": "Error `version_not_approved`, or the command route's own refusal.",
      "503": "Error `audit_unavailable`: the call could not be recorded, so it was not made.",
    },
    principals: ["session"],
    minRole: "member",
    idempotency: "never",
    rateClass: "write",
    sessionLimit: { name: "app-bridge", account: [{ limit: 600, seconds: 60 }] },
    paramsSchema: installParamsSchema,
    bodySchema: confirmBodySchema,
    responseSchema: callResponseSchema,
    async handler(ctx, input) {
      const body = input.body as z.infer<typeof confirmBodySchema>;
      const result = await callEngineCommand(ctx, {
        installId: input.params.id!,
        bundleSha256: body.bundle_sha256,
        idempotencyKey: body.idempotency_key,
        confirm: { decision: body.decision, repoId: body.repo_id, kind: body.kind, args: body.args },
      });
      return { result };
    },
  },
  {
    method: "GET",
    path: "/api/v1/app-bridge-calls",
    operationId: "listAppBridgeCalls",
    summary: "The newest apps-bridge call records of the account",
    description: "Owner and admin only, session only. Rows hold the operation, the outcome and a closed error code; never an argument, a result or a body. `target_id` is an id for a write op and the token counts (`in:N out:M`) for `model.call`.",
    principals: ["session"],
    minRole: "admin",
    idempotency: "never",
    rateClass: "read",
    querySchema: callsQuerySchema,
    responseSchema: z.object({ data: z.array(callItemSchema) }),
    async handler(ctx, input) {
      const raw = Number((input.query as z.infer<typeof callsQuerySchema> | undefined)?.limit ?? 50);
      const limit = Number.isInteger(raw) ? Math.min(Math.max(raw, 1), 200) : 50;
      const rows = await withTenant(ctx.pool, ctx.principal.accountId, ctx.principal.userId, (c) => new AppBridgeStore(c).list(limit));
      return {
        data: rows.map((r) => ({
          id: r.id, user_id: r.userId, app_name: r.appName, install_id: r.installId, bundle_sha256: r.bundleSha256, op: r.op, phase: r.phase,
          outcome: r.outcome, error_code: r.errorCode, target_id: r.targetId, count: r.count, at: r.at.toISOString(),
        })),
      };
    },
  },
];
