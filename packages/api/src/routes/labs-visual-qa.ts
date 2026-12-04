import type { Pool } from "pg";
import { z } from "zod";
import { withTenant } from "@fx/db/src/withTenant.js";
import { redactDeep } from "@fulcrumaxe/runner-protocol/redact";
import { priceUsageMicroUsd } from "@fx/core/src/assistant/conversations.js";
import { isPriced } from "@fx/spend";
import { reportError } from "@fx/telemetry";
import { envKekSource, getStatus, NotFoundError as KeyNotFoundError, type KekSource } from "@fx/model-connection";
import { ModelCallError, VISION_MODEL, pricedModelOf, visionTurn, type ModelCallCtx } from "@fx/model-call";
import { ApiError } from "../errors.js";
import type { RouteEntry } from "../registry.js";
import { SESSION_LIMITS } from "../ratelimit/session.js";
import { platformOpsPool } from "../sse/pools.js";

/**
 * Visual QA live probe (labs). ONE real call to the AI Gateway on the account's own stored Model Key, to record what the gateway really answers
 * (HTTP status, provider metadata as received, usage counts, a refusal's own words). The key is opened server-side inside `@fx/model-call` and
 * never reaches this file, a response, a log or an error: nobody handles the value.
 *
 * Owner or admin, session only, behind the `labs` surface (off in production; the dispatcher's surface gate refuses it before this handler runs). Three calls an hour per account. The model must be priced, or nothing is sent.
 * There is no per-account spend ledger for a call that belongs to no interview or conversation, so the cost is metered in the audit row (token counts and
 * the price-table cost in micro-USD); the money itself is billed by the gateway to the account's own key.
 */
const NO_KEY_WORDS = "Connect an AI Gateway model key in the Model Key app to run the live probe.";
const WRONG_KIND_WORDS = "The connected model key cannot run this model. Replace it with an AI Gateway key in the Model Key app to run the live probe.";
const UNPRICED_WORDS = "The Visual QA model has no price yet, so no call was made.";
const PROBE_FAILED_WORDS = "The probe could not get an answer from the gateway just now. Try again later.";
const KEY_REJECTED_WORDS = "The gateway rejected the connected key.";
const CREDITS_WORDS = "The gateway says there is no credit left on the connected key.";
/** A 1x1 PNG: the smallest real image. */
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";
const MAX_REFUSAL_CHARS = 500;
const MAX_METADATA_CHARS = 20_000;

const responseSchema = z.object({
  status: z.number().int().describe("The HTTP status the gateway answered with."),
  provider_metadata: z
    .record(z.string(), z.unknown())
    .nullable()
    .describe("The provider-metadata object of the gateway's reply exactly as received, or null when it carried none (an oversized one is replaced by `{ truncated: true }`)."),
  usage: z.object({ input_tokens: z.number().int(), output_tokens: z.number().int() }).nullable().describe("Token counts the gateway reported, or null when it reported none."),
  refusal_message: z.string().optional().describe("For a refusal or an error answer: the gateway's own words, redacted and cut to 500 characters."),
});
type Result = z.infer<typeof responseSchema>;
type Usage = { inputTokens: number; outputTokens: number };

/** Test seam: the key-encryption source, the provider transport and the platform_ops pool. Production leaves all unset. */
export const labsVisualQaDeps: { kek?: KekSource; fetchImpl?: typeof fetch; platformOpsPool?: Pool } = {};

/** The gateway's words out of the redacted `http_error` message. */
const gatewayWords = (message: string): string => message.replace(/^model-call \([^)]*\): provider returned HTTP \d+: /, "");

export const labsVisualQaRoutes: RouteEntry[] = [
  {
    method: "POST",
    path: "/api/v1/labs/visual-qa/probe",
    operationId: "runVisualQaProbe",
    summary: "Run the Visual QA live probe",
    description:
      "Session only, owner or admin, and only while the `labs` surface is on for the account (404 `surface_off` otherwise, from the dispatcher's surface gate). Makes exactly one call to the AI Gateway with the account's own stored Model Key, read server-side: " +
      "a 1x1 PNG and a one-line question to the Visual QA model, asking that the prompt is not trained on (`disallowPromptTraining`, never `zeroDataRetention`). " +
      "Returns the HTTP status, the provider metadata as received, the usage counts and, for a refusal, the gateway's own message. A refusal is an answer (200), not an error. " +
      "409 `needs_gateway_key`: no key is connected, or it is not an AI Gateway key (nothing is sent). 409 `unpriced_model`: the model has no price (nothing is sent). 429: three probes an hour per account. " +
      "502 `probe_failed`: the gateway could not be reached. The key is never returned, logged or audited; every call is audited with its status and token counts.",
    minRole: "admin",
    idempotency: "never",
    rateClass: "write",
    sessionLimit: SESSION_LIMITS.visualQaProbe,
    extraResponses: {
      "404": "`surface_off`: the labs surface is not on for this account.",
      "409": "`needs_gateway_key` or `unpriced_model`.",
      "429": "Three probes an hour per account.",
      "502": "`probe_failed`.",
    },
    responseSchema,
    async handler(ctx) {
      const { accountId, userId } = ctx.principal;
      const kek = labsVisualQaDeps.kek ?? envKekSource();
      const pops = labsVisualQaDeps.platformOpsPool ?? platformOpsPool();
      // The provider shape is read first (no key is opened): no connection, or one that cannot serve this model, sends nothing.
      const conn = await getStatus({ pool: ctx.pool, principal: { accountId, userId }, platformOpsPool: pops, kek, httpClient: { validate: async () => ({ kind: "ok" as const }) } }).catch((err) => {
        if (err instanceof KeyNotFoundError) return null;
        throw err;
      });
      if (conn === null) throw new ApiError(409, "needs_gateway_key", NO_KEY_WORDS);
      if (conn.provider !== "ai_gateway") throw new ApiError(409, "needs_gateway_key", WRONG_KIND_WORDS);
      const priced = pricedModelOf(conn.provider, VISION_MODEL);
      if (priced === null || !isPriced("claude-code", priced)) throw new ApiError(409, "unpriced_model", UNPRICED_WORDS);

      const mc: ModelCallCtx = { pool: ctx.pool, platformOpsPool: pops, principal: { accountId, userId }, kek, ...(labsVisualQaDeps.fetchImpl ? { fetchImpl: labsVisualQaDeps.fetchImpl } : {}) };
      // Worst case of this request (the input is a fixed tiny prompt and one 1x1 image, the output is capped), booked when the gateway reports no usage.
      const worst: Usage = { inputTokens: 4000, outputTokens: 200 };
      const audit = (status: number | null, usage: Usage | null): Promise<unknown> => {
        const billed = usage ?? (status === 200 ? worst : null);
        return withTenant(ctx.pool, accountId, userId, (c) =>
          c.query("SELECT audit_write($1, $2::jsonb)", [
            "labs.visual_qa_probe",
            JSON.stringify({
              model: VISION_MODEL,
              status,
              input_tokens: usage?.inputTokens ?? null,
              output_tokens: usage?.outputTokens ?? null,
              cost_micro_usd: billed === null ? null : (priceUsageMicroUsd(priced, billed) ?? null),
              cost_is_worst_case: usage === null && billed !== null,
            }),
          ]),
        );
      };
      const answered = async (r: Result, usage: Usage | null): Promise<Result> => {
        await audit(r.status, usage);
        return r;
      };

      try {
        const out = await visionTurn(mc, {
          role: "visual_qa_probe",
          system: "You are a probe. Answer in one short sentence.",
          messages: [{ role: "user", content: [{ type: "text", text: "Describe this image in one short sentence." }, { type: "image", mediaType: "image/png", base64: PNG_1X1 }] }],
          tools: [],
          maxOutputTokens: 200,
          timeoutMs: 30_000,
        });
        // Backstop: the key is already redacted out of the reply inside model-call; anything credential-shaped is removed here too before it reaches a browser.
        const safe = out.routing === null ? null : redactDeep(out.routing, []);
        const meta = safe !== null && JSON.stringify(safe).length > MAX_METADATA_CHARS ? { truncated: true } : safe;
        return await answered({ status: 200, provider_metadata: meta, usage: out.usage ? { input_tokens: out.usage.inputTokens, output_tokens: out.usage.outputTokens } : null }, out.usage);
      } catch (err) {
        if (err instanceof KeyNotFoundError) throw new ApiError(409, "needs_gateway_key", NO_KEY_WORDS);
        if (!(err instanceof ModelCallError)) throw err;
        const answer = (status: number, words: string): Promise<Result> =>
          answered({ status, provider_metadata: null, usage: null, refusal_message: words.slice(0, MAX_REFUSAL_CHARS) }, null);
        switch (err.code) {
          case "no_training_provider":
            return await answer(err.status ?? 400, err.detail ?? err.message);
          case "http_error":
            return await answer(err.status ?? 500, gatewayWords(err.message));
          case "key_rejected":
            return await answer(err.status ?? 401, KEY_REJECTED_WORDS);
          case "credits_exhausted":
            return await answer(err.status ?? 402, CREDITS_WORDS);
          case "unsupported_provider":
            throw new ApiError(409, "needs_gateway_key", WRONG_KIND_WORDS);
          case "unpriced_model":
            throw new ApiError(409, "unpriced_model", UNPRICED_WORDS);
          default:
            reportError(err, { stage: "labs.visual_qa_probe" });
            await audit(null, null);
            throw new ApiError(502, "probe_failed", PROBE_FAILED_WORDS, undefined, { reason: err.code });
        }
      }
    },
  },
];
