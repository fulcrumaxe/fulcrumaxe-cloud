import type { Pool } from "pg";
import { envKekSource, getStatus, NotFoundError as KeyNotFoundError, type KekSource } from "@fx/model-connection";
import { ARTIFACT_MODEL, ModelCallError, artifactTurn, type ModelCallCtx } from "@fx/model-call";
import { reportError } from "@fx/telemetry";
import { ApiError } from "../errors.js";
import { platformOpsPool } from "../sse/pools.js";
import { DEFAULT_MODEL_LIMITS, MODEL_CALL_TIMEOUT_MS, type ModelLimits } from "./modelCaps.js";

/**
 * Artifact model call (D#934 AR-04): what the `model.call` bridge op does once the bridge has checked the install, scope, role and limits.
 * ONE gateway request on the account's own AI Gateway key (opened inside `@fx/model-call`, never here), through `artifactTurn`: the training opt-out is on the body
 * and asserted before it leaves, there is no retry and no other model. The key is never returned, logged or audited; the prompt and the reply are never logged or
 * audited either. Nothing but token counts is kept.
 */

/** Test seam: the key-encryption source, the provider transport and the platform_ops pool. Production leaves all unset. */
export const modelCallDeps: { kek?: KekSource; fetchImpl?: typeof fetch; platformOpsPool?: Pool } = {};

/** The closed set of states this op answers beyond the bridge's own; each has one fixed message that never carries provider text. */
const STATES = {
  no_model_key: [409, "this workspace has no AI Gateway model key connected"],
  wrong_key_kind: [409, "the connected model key is not an AI Gateway key"],
  unpriced_model: [409, "the model has no price yet, so no call was made"],
  input_too_large: [413, "the prompt is too large"],
  model_minute_limit: [429, "this app has reached its model calls for this minute"],
  model_daily_limit: [429, "this app has reached its model calls for today"],
  key_rejected: [409, "the gateway rejected the connected model key"],
  credits_exhausted: [402, "the gateway says there is no credit left on the connected key"],
  no_training_provider: [422, "no provider can serve this request without training on it, so it was not answered"],
  provider_error: [502, "the model could not answer just now"],
} as const;
export type ModelState = keyof typeof STATES;
export const modelRefusal = (code: ModelState): ApiError => new ApiError(STATES[code][0], code, STATES[code][1]);

const DEFAULT_SYSTEM = "You are a helpful assistant inside a small app. Answer briefly.";

export interface ModelCallArgs {
  prompt: string;
  system: string;
  maxTokens: number;
}

/** Checks the app's arguments before anything is charged. Nothing else is accepted; sizes are in UTF-8 bytes. */
export function parseModelArgs(args: Record<string, unknown>, limits: ModelLimits = DEFAULT_MODEL_LIMITS): ModelCallArgs {
  for (const k of Object.keys(args)) if (k !== "prompt" && k !== "system" && k !== "max_tokens") throw new ApiError(400, "invalid_request", "the request is not valid");
  const { prompt, system, max_tokens } = args;
  if (typeof prompt !== "string" || prompt.trim() === "") throw new ApiError(400, "invalid_request", "the request is not valid");
  if (system !== undefined && typeof system !== "string") throw new ApiError(400, "invalid_request", "the request is not valid");
  if (max_tokens !== undefined && (typeof max_tokens !== "number" || !Number.isInteger(max_tokens) || max_tokens < 1)) throw new ApiError(400, "invalid_request", "the request is not valid");
  // The cap is on what the app sent. The gateway refuses an empty message, so an app that sends no system text gets a fixed one-line default (not counted).
  if (Buffer.byteLength(prompt, "utf8") + Buffer.byteLength(system ?? "", "utf8") > limits.maxInputBytes) throw modelRefusal("input_too_large");
  const sys = system === undefined || system.trim() === "" ? DEFAULT_SYSTEM : system;
  return { prompt, system: sys, maxTokens: Math.min(max_tokens ?? limits.maxOutputTokens, limits.maxOutputTokens) };
}

/** Reads the provider shape without opening the key: no connection and a non-gateway key both send nothing. */
export async function requireGatewayKey(pool: Pool, accountId: string, userId: string): Promise<void> {
  const conn = await getStatus({
    pool,
    principal: { accountId, userId },
    platformOpsPool: modelCallDeps.platformOpsPool ?? platformOpsPool(),
    kek: modelCallDeps.kek ?? envKekSource(),
    httpClient: { validate: async () => ({ kind: "ok" as const }) },
  }).catch((err: unknown) => {
    if (err instanceof KeyNotFoundError) return null;
    throw err;
  });
  if (conn === null) throw modelRefusal("no_model_key");
  if (conn.provider !== "ai_gateway") throw modelRefusal("wrong_key_kind");
}

export type ModelCallOutcome =
  | { ok: true; text: string; usage: { inputTokens: number; outputTokens: number } | null }
  | { ok: false; sent: boolean; error: ApiError };

/** Makes the call. `sent` says whether a request may have reached the gateway (so it may have cost): a refusal before the call is not sent. */
export async function runModelCall(pool: Pool, accountId: string, userId: string, a: ModelCallArgs): Promise<ModelCallOutcome> {
  const mc: ModelCallCtx = {
    pool,
    platformOpsPool: modelCallDeps.platformOpsPool ?? platformOpsPool(),
    principal: { accountId, userId },
    kek: modelCallDeps.kek ?? envKekSource(),
    ...(modelCallDeps.fetchImpl ? { fetchImpl: modelCallDeps.fetchImpl } : {}),
  };
  try {
    const out = await artifactTurn(mc, { role: "app-model-call", system: a.system, user: a.prompt, maxOutputTokens: a.maxTokens, timeoutMs: MODEL_CALL_TIMEOUT_MS });
    return { ok: true, text: out.text, usage: out.usage };
  } catch (err) {
    if (err instanceof KeyNotFoundError) return { ok: false, sent: false, error: modelRefusal("no_model_key") };
    if (!(err instanceof ModelCallError)) throw err;
    switch (err.code) {
      case "unsupported_provider":
      case "subscription_credential":
        return { ok: false, sent: false, error: modelRefusal("wrong_key_kind") };
      case "unpriced_model":
        return { ok: false, sent: false, error: modelRefusal("unpriced_model") };
      case "forbidden":
        return { ok: false, sent: false, error: modelRefusal("provider_error") };
      case "no_training_provider":
        // Thrown with the gateway's HTTP status when the gateway answered it (a request went out), and without one by the guard that checks the body before it leaves (nothing was sent).
        return { ok: false, sent: err.status !== undefined, error: modelRefusal("no_training_provider") };
      case "key_rejected":
        return { ok: false, sent: true, error: modelRefusal("key_rejected") };
      case "credits_exhausted":
        return { ok: false, sent: true, error: modelRefusal("credits_exhausted") };
      default:
        // The code and status only: a provider's error text can echo the prompt.
        reportError(new Error(`app model call failed: ${err.code} ${err.status ?? ""}`.trim()), { stage: "app_bridge.model_call" });
        return { ok: false, sent: true, error: modelRefusal("provider_error") };
    }
  }
}

export { ARTIFACT_MODEL };
