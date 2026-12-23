import { randomInt } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { withTenant } from "@fx/db/src/withTenant.js";
import { priceUsageMicroUsd, worstCaseMicroUsd } from "@fx/core/src/assistant/conversations.js";
import { isPriced } from "@fx/spend";
import { reportError } from "@fx/telemetry";
import { envKekSource, getStatus, NotFoundError as KeyNotFoundError, type KekSource } from "@fx/model-connection";
import {
  ModelCallError, WALLPAPER_IMAGE_MODEL, WALLPAPER_MAX_TOKENS, WALLPAPER_PROMPT_MAX_TOKENS, WALLPAPER_PROMPT_MODEL, WALLPAPER_PROMPT_PROVIDER, WALLPAPER_PROMPT_SYSTEM_PROMPT, WALLPAPER_PROMPT_TIMEOUT_MS,
  WALLPAPER_PROVIDER, WALLPAPER_SYSTEM_PROMPT, WALLPAPER_TIMEOUT_MS, WRONG_PROVIDER, ZDR_NOT_CONFIRMED, WALLPAPER_EXISTING_MAX, pricedModelOf, validateWallpaperDataUrl, wallpaperPromptTurn, wallpaperPromptMaxUserBytes, wallpaperTurn,
  type ModelCallCtx,
} from "@fx/model-call";
import { ApiError, RateLimitedError } from "../errors.js";
import { RawBody, type RouteEntry } from "../registry.js";
import { SESSION_LIMITS } from "../ratelimit/session.js";
import { platformOpsPool } from "../sse/pools.js";

/**
 * Desktop wallpapers (D#955 PR1): one generate call on the account's OWN AI Gateway key, a private per-account library (Postgres bytea behind row security), and the routes
 * to list, fetch and delete. The key is opened server-side inside `@fx/model-call` and never reaches this file. The prompt is data: a user message after a fixed system
 * message, never logged, never in an error or an audit row, stored only in the owner's row. Every refusal below is fixed text.
 *
 * The attempt row is the audit record of a call (outcome, token counts, estimated micro-USD, model, provider pinned) and carries the guards; migration 1200.
 */
export const WALLPAPER_LIBRARY_LIMIT = 10;
const DAILY_LIMIT = 30;
/** Estimated spend per account per rolling day, in micro-USD ($2.00). */
const DAILY_SPEND_CAP_MICRO_USD = 2_000_000;
/** An attempt with no end that began within this long ago is the one in-flight generation; an older one is a crashed request and frees itself. */
const IN_FLIGHT_SECONDS = 150;
const LABEL_CHARS = 60;
const IMAGE_CHUNK_BYTES = 64 * 1024;

const WORDS = {
  noKey: "Connect an AI Gateway key in the Model Key app to generate wallpapers.",
  keyRejected: "The gateway rejected your key or your key cannot use the wallpaper model. Check it in the Model Key app.",
  credits: "Your AI Gateway key has no credit left.",
  zdr: "No provider can serve this with zero data retention right now, so nothing was sent. Try again later.",
  zdrUnconfirmed: "The image was made but not kept, because zero data retention could not be confirmed for it. Your gateway key was charged for this attempt. Try again later.",
  timeout: "That took too long, so it was stopped. Nothing was saved. Try again.",
  refused: "The image model declined this description. Try a different one.",
  invalidImage: "The image model returned something that is not a usable picture. Nothing was saved.",
  storage: "The wallpaper was made but could not be saved. Your gateway key was charged for this attempt. Try again.",
  busy: "A wallpaper is already being made. Wait for it to finish.",
  full: "You have 10 saved wallpapers. Delete one to make room.",
  unpriced: "Wallpaper generation is not available yet.",
  failed: "The gateway could not make a wallpaper just now. Try again later.",
  gatewayBusy: "The gateway is busy and asked us to slow down. Wait a few minutes and try again.",
  gatewayError: "The gateway or the image provider had an error. Try again in a few minutes.",
  gatewayRejected: "The gateway did not accept the wallpaper request. Nothing was saved. Try again later.",
  unreachable: "Could not reach the gateway. Try again.",
  badReply: "The gateway answered with something we could not read. Nothing was saved.",
  promptStep: "Could not come up with an idea just now. Type your own, or try again.",
  prompt: "Describe the wallpaper in 1 to 500 characters.",
  oneOf: "Send either a description or surprise: true, not both and not neither.",
  notFound: "Wallpaper not found.",
} as const;
/** The failure class a gateway answer falls in, as the code and fixed sentence the user sees. Decided by the ModelCallError code and HTTP status only, never by provider text. */
function gatewayFailure(code: string, status: number | undefined): [string, string] {
  if (code === "fetch_failed") return ["wallpaper_unreachable", WORDS.unreachable];
  if (code === "empty_reply" || code === "stream_error") return ["wallpaper_bad_reply", WORDS.badReply];
  if (code === "http_error" && status !== undefined) {
    if (status === 429) return ["wallpaper_gateway_busy", WORDS.gatewayBusy];
    if (status >= 500) return ["wallpaper_gateway_error", WORDS.gatewayError];
    if (status >= 400) return ["wallpaper_gateway_rejected", WORDS.gatewayRejected];
  }
  return ["wallpaper_failed", WORDS.failed];
}
const limitWords = (seconds: number): string => `You have reached the wallpaper limit for now. Try again in ${Math.max(1, Math.ceil(seconds / 60))} minutes.`;

type Outcome = "ok" | "timeout" | "storage_failed" | "refused" | "invalid_image" | "zdr_unavailable" | "key_rejected" | "credits_exhausted" | "failed";
type Usage = { inputTokens: number; outputTokens: number };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Test seam: the key-encryption source, the provider transport and the platform_ops pool. Production leaves all unset. */
export const wallpaperDeps: {
  kek?: KekSource;
  fetchImpl?: typeof fetch;
  platformOpsPool?: Pool;
  /** A shorter gateway timeout, for a test of the timeout path. */
  timeoutMs?: number;
  /** A shorter timeout for the "Surprise me" prompt step. */
  promptTimeoutMs?: number;
} = {};

/** The cleaning step of `normalizeWallpaperPrompt`, without the length check. */
const prompt0 = (raw: string): string =>
  raw
    .normalize("NFC")
    .replace(/[\t\n\r]+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
    .trim();
/** A typed prompt as it is stored and sent: NFC, control characters removed (tabs and line breaks become one space), trimmed, 1 to 500 characters; else null. */
export function normalizeWallpaperPrompt(raw: string): string | null {
  const s = prompt0(raw);
  const n = Array.from(s).length;
  return n >= 1 && n <= 500 ? s : null;
}
/** One of the prompt writer's ideas, chosen by the server: uniform over the ones that pass the check a typed prompt gets; null when none does. `pick` is a test seam. */
export function pickWallpaperIdea(ideas: readonly string[], pick: (n: number) => number = randomInt): string | null {
  const usable = ideas.map(normalizeWallpaperPrompt).filter((s): s is string => s !== null);
  return usable.length === 0 ? null : usable[pick(usable.length)]!;
}
/** The prompt cut to 60 characters with an ellipsis (a whole code point is never split). */
export function wallpaperLabel(prompt: string): string {
  const chars = Array.from(prompt);
  return chars.length <= LABEL_CHARS ? prompt : `${chars.slice(0, LABEL_CHARS - 1).join("")}…`;
}

/** A typed `prompt` or `surprise: true`. The handler refuses both and neither with 422 `invalid_request`; `surprise: false` and any other value is a schema failure. */
const generateBody = z.strictObject({ prompt: z.string().optional(), surprise: z.literal(true).optional() });
const wallpaperSchema = z.object({
  id: z.string().uuid(),
  prompt: z.string(),
  prompt_source: z.enum(["typed", "surprise"]),
  width: z.number().int(),
  height: z.number().int(),
  bytes: z.number().int().describe("The size of the stored image in bytes. The image itself is never in this response: fetch it from the image route."),
  created_at: z.string(),
});
const listSchema = z.object({
  wallpapers: z.array(z.object({ id: z.string().uuid(), label: z.string(), prompt_source: z.enum(["typed", "surprise"]), width: z.number().int(), height: z.number().int(), created_at: z.string() })),
  limit: z.number().int(),
});
const deleteSchema = z.object({ id: z.string().uuid(), deleted: z.literal(true) });
const idParams = z.object({ id: z.string() });

const notFound = (): ApiError => new ApiError(404, "not_found", WORDS.notFound);

/** The bytes of one stored image in slices, so the response is a stream and not one buffer handed to the platform. */
async function* slices(bytes: Buffer): AsyncGenerator<Uint8Array> {
  for (let off = 0; off < bytes.length; off += IMAGE_CHUNK_BYTES) yield bytes.subarray(off, off + IMAGE_CHUNK_BYTES);
}

export const wallpaperRoutes: RouteEntry[] = [
  {
    method: "POST",
    path: "/api/v1/account/wallpapers/generate",
    operationId: "generateWallpaper",
    summary: "Generate a desktop wallpaper from a description, or from a Surprise",
    description:
      "Session only, member or above. Send exactly one of `prompt` (a description) or `surprise: true` (a prompt-writing model, also on the account's own key, pinned to its one provider with the same retention and no-training requirements, writes the description first; " +
      "the response carries the prompt that was used and `prompt_source`); both or neither is 422 `invalid_request`. Makes one call to the image model on the AI Gateway with the account's OWN stored Model Key (never a platform key), pinned to one provider with zero data retention and no prompt training required on the request; " +
      "the call fails closed and never falls back to a provider without them. The prompt is 1 to 500 characters (else 422 `invalid_prompt`). The image is checked (PNG, JPEG or WebP, 256 to 4096 px a side, at most 8 MiB, not animated) and saved to the account's private library of at most 10; " +
      "the response describes it and never carries image bytes (fetch them from the image route). One generation at a time per account; 10 an hour, 30 a day and about $2 a day of estimated model spend. " +
      "409: `needs_gateway_key`, `key_rejected`, `credits_exhausted`, `wallpaper_busy`, `wallpaper_library_full`, `unpriced_model` (for a Surprise, also when the prompt writer has no non-zero ceiling price; typed prompts are unaffected). 422: `invalid_prompt`, `wallpaper_refused`. 429 with `Retry-After`. " +
      "502: `zdr_unavailable`, `wallpaper_zdr_unconfirmed`, `wallpaper_image_invalid`, `prompt_step_failed` (Surprise only: nothing was sent to the image model), `wallpaper_gateway_busy`, `wallpaper_gateway_error`, `wallpaper_gateway_rejected`, `wallpaper_unreachable`, `wallpaper_bad_reply`, `wallpaper_failed`. 504: `wallpaper_timeout`. 500: `wallpaper_storage_failed`. Every message is fixed text; no provider text, key or prompt is ever returned or logged. " +
      "Served by its own route file for a time limit of at least 100 seconds.",
    minRole: "member",
    idempotency: "never",
    rateClass: "write",
    sessionLimit: SESSION_LIMITS.wallpaperGenerate,
    bodySchema: generateBody,
    responseSchema: wallpaperSchema,
    successStatus: 201,
    extraResponses: {
      "409": "`needs_gateway_key`, `key_rejected`, `credits_exhausted`, `wallpaper_busy`, `wallpaper_library_full` or `unpriced_model`.",
      "422": "`invalid_prompt` or `wallpaper_refused`.",
      "429": "The hourly, daily or spend limit, with `Retry-After`.",
      "500": "`wallpaper_storage_failed`.",
      "502": "`zdr_unavailable`, `wallpaper_zdr_unconfirmed`, `wallpaper_image_invalid`, `prompt_step_failed`, `wallpaper_gateway_busy`, `wallpaper_gateway_error`, `wallpaper_gateway_rejected`, `wallpaper_unreachable`, `wallpaper_bad_reply` or `wallpaper_failed`.",
      "504": "`wallpaper_timeout`.",
    },
    async handler(ctx, input) {
      const { accountId, userId } = ctx.principal;
      const body = input.body as z.infer<typeof generateBody>;
      const surprise = body.surprise === true;
      if ((body.prompt === undefined) === !surprise) throw new ApiError(422, "invalid_request", WORDS.oneOf);
      // A typed prompt is validated now; a Surprise prompt is written by the prompt step and validated the same way after it.
      let prompt: string | null = null;
      if (!surprise) {
        prompt = normalizeWallpaperPrompt(body.prompt!);
        if (prompt === null) throw new ApiError(422, "invalid_prompt", WORDS.prompt);
      }

      const kek = wallpaperDeps.kek ?? envKekSource();
      const pops = wallpaperDeps.platformOpsPool ?? platformOpsPool();
      // The provider shape is read first (no key is opened): no connection, or one that is not an AI Gateway key, sends nothing.
      const conn = await getStatus({ pool: ctx.pool, principal: { accountId, userId }, platformOpsPool: pops, kek, httpClient: { validate: async () => ({ kind: "ok" as const }) } }).catch((err) => {
        if (err instanceof KeyNotFoundError) return null;
        throw err;
      });
      if (conn === null || conn.provider !== "ai_gateway") throw new ApiError(409, "needs_gateway_key", WORDS.noKey);
      // No price row, no call: the catalog's image price of 0 is never read as a price.
      const priced = pricedModelOf(conn.provider, WALLPAPER_IMAGE_MODEL);
      if (priced === null || !isPriced("claude-code", priced)) throw new ApiError(409, "unpriced_model", WORDS.unpriced);
      // Worst case of the image call: the text bytes as input tokens (a token is never more than a byte) and the full output allowance. Booked when the reply reports no usage.
      // A Surprise prompt is not known yet: it is at most 500 characters, which is at most 2000 bytes.
      const worst = worstCaseMicroUsd(priced, Buffer.byteLength(WALLPAPER_SYSTEM_PROMPT) + (prompt === null ? 2000 : Buffer.byteLength(prompt)), WALLPAPER_MAX_TOKENS);
      if (worst === undefined) throw new ApiError(409, "unpriced_model", WORDS.unpriced);
      // The Surprise path also needs the prompt writer priced, with a CEILING that is not zero on either side: the catalog's $0 is promotional and is never read as a price. Typed prompts do not depend on it.
      let musePriced = "";
      let museWorst = 0;
      if (surprise) {
        const mp = pricedModelOf(conn.provider, WALLPAPER_PROMPT_MODEL);
        const mw =
          mp === null || !isPriced("claude-code", mp)
            ? undefined
            : worstCaseMicroUsd(mp, Buffer.byteLength(WALLPAPER_PROMPT_SYSTEM_PROMPT) + wallpaperPromptMaxUserBytes(), WALLPAPER_PROMPT_MAX_TOKENS);
        const hasCeiling = mp !== null && (priceUsageMicroUsd(mp, { inputTokens: 1_000_000, outputTokens: 0 }) ?? 0) > 0 && (priceUsageMicroUsd(mp, { inputTokens: 0, outputTokens: 1_000_000 }) ?? 0) > 0;
        if (mp === null || mw === undefined || mw <= 0 || !hasCeiling) throw new ApiError(409, "unpriced_model", WORDS.unpriced);
        musePriced = mp;
        museWorst = mw;
      }
      /** What the whole attempt can cost: both calls at their worst case. This is what the daily spend guard holds. */
      const totalWorst = worst + museWorst;

      // The guards, all before the key is opened, under one lock per account so two calls cannot both pass. The attempt row is written (and committed) before the lock is released.
      const { attemptId, existing } = await withTenant(ctx.pool, accountId, userId, async (c: PoolClient) => {
        await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`wallpaper:${accountId}`]);
        const busy = await c.query("SELECT 1 FROM account_wallpaper_attempts WHERE account_id = $1 AND finished_at IS NULL AND started_at > now() - make_interval(secs => $2) LIMIT 1", [accountId, IN_FLIGHT_SECONDS]);
        if (busy.rowCount) throw new ApiError(409, "wallpaper_busy", WORDS.busy);
        const stored = await c.query<{ n: string }>("SELECT count(*) AS n FROM account_wallpapers WHERE account_id = $1", [accountId]);
        if (Number(stored.rows[0]!.n) >= WALLPAPER_LIBRARY_LIMIT) throw new ApiError(409, "wallpaper_library_full", WORDS.full);
        // Every attempt of the last 24 hours, oldest first: the count, the spend, and how long until enough of them age out.
        const day = await c.query<{ cost: string; left: string }>(
          "SELECT est_cost_micro_usd AS cost, EXTRACT(EPOCH FROM (started_at + interval '24 hours' - now())) AS left FROM account_wallpaper_attempts WHERE account_id = $1 AND started_at > now() - interval '24 hours' ORDER BY started_at",
          [accountId],
        );
        const rows = day.rows.map((r) => ({ cost: Number(r.cost), left: Number(r.left) }));
        if (rows.length >= DAILY_LIMIT) throw new RateLimitedError(rows[rows.length - DAILY_LIMIT]!.left, limitWords(rows[rows.length - DAILY_LIMIT]!.left));
        let spent = rows.reduce((a, r) => a + r.cost, 0);
        if (spent + totalWorst > DAILY_SPEND_CAP_MICRO_USD) {
          let wait = 60;
          for (const r of rows) {
            spent -= r.cost;
            wait = r.left;
            if (spent + totalWorst <= DAILY_SPEND_CAP_MICRO_USD) break;
          }
          throw new RateLimitedError(wait, limitWords(wait));
        }
        const ins = await c.query<{ id: string }>("INSERT INTO account_wallpaper_attempts (account_id, est_cost_micro_usd, model, provider) VALUES ($1, $2, $3, $4) RETURNING id", [
          accountId,
          totalWorst,
          surprise ? `${WALLPAPER_PROMPT_MODEL} + ${WALLPAPER_IMAGE_MODEL}` : WALLPAPER_IMAGE_MODEL,
          surprise ? `${WALLPAPER_PROMPT_PROVIDER} + ${WALLPAPER_PROVIDER}` : WALLPAPER_PROVIDER,
        ]);
        // What the prompt writer is steered away from: this account's own earlier Surprise descriptions, never a typed one.
        const earlier = surprise
          ? await c.query<{ prompt: string }>("SELECT prompt FROM account_wallpapers WHERE account_id = $1 AND prompt_source = 'surprise' ORDER BY created_at DESC, id LIMIT $2", [accountId, WALLPAPER_EXISTING_MAX])
          : null;
        return { attemptId: ins.rows[0]!.id, existing: earlier?.rows.map((r) => r.prompt) ?? [] };
      });

      /** What the Muse step has already cost (real, or its worst case when it reported no usage); added to every later close. Zero for a typed prompt. */
      let base = 0;
      let baseUsage: Usage | null = null;
      const close = (outcome: Outcome, cost: number, usage: Usage | null, c?: PoolClient): Promise<unknown> => {
        // Token columns: the image call's counts, plus the prompt step's when it reported them (both or neither: a half-known sum would understate).
        const tokens: Usage | null = !surprise ? usage : baseUsage === null || usage === null ? null : { inputTokens: baseUsage.inputTokens + usage.inputTokens, outputTokens: baseUsage.outputTokens + usage.outputTokens };
        const run = (client: PoolClient) =>
          client.query("UPDATE account_wallpaper_attempts SET finished_at = now(), outcome = $2, est_cost_micro_usd = $3, input_tokens = $4, output_tokens = $5 WHERE id = $1 AND account_id = $6", [
            attemptId, outcome, cost + base, tokens?.inputTokens ?? null, tokens?.outputTokens ?? null, accountId,
          ]);
        return c ? run(c) : withTenant(ctx.pool, accountId, userId, run);
      };
      /** Cost of an attempt whose usage the gateway reported (real) or did not (the worst case: unknown is never zero). */
      const costOf = (usage: Usage | null): number => (usage === null ? worst : (priceUsageMicroUsd(priced, usage) ?? worst));
      const refuse = async (outcome: Outcome, cost: number, usage: Usage | null, status: number, code: string, words: string): Promise<never> => {
        await close(outcome, cost, usage);
        throw new ApiError(status, code, words);
      };
      /** One model call failed: books and answers by the error's code. `billed` is what the failed call may have cost when the gateway served it (its worst case). */
      const failWith = async (err: unknown, billed: number, step: "prompt" | "image"): Promise<never> => {
        if (err instanceof KeyNotFoundError) return refuse("failed", 0, null, 409, "needs_gateway_key", WORDS.noKey);
        if (!(err instanceof ModelCallError)) {
          await close("failed", billed, null);
          throw err;
        }
        switch (err.code) {
          case "key_rejected":
            return refuse("key_rejected", 0, null, 409, "key_rejected", WORDS.keyRejected);
          case "credits_exhausted":
            return refuse("credits_exhausted", 0, null, 409, "credits_exhausted", WORDS.credits);
          case "unsupported_provider":
            return refuse("failed", 0, null, 409, "needs_gateway_key", WORDS.noKey);
          case "unpriced_model":
            return refuse("failed", 0, null, 409, "unpriced_model", WORDS.unpriced);
          case "zdr_unavailable":
            // Raised before anything left, or by the gateway's own refusal: nothing was served. Raised after a reply (wrong provider) the call was billed and an alert goes out.
            if (err.detail === WRONG_PROVIDER || err.detail === ZDR_NOT_CONFIRMED) {
              reportError(new Error(`wallpaper.zdr_violation: ${err.detail === ZDR_NOT_CONFIRMED ? "a reply did not confirm zero data retention" : "a reply named a provider other than the pinned one"}`), { stage: "wallpaper.zdr_violation", code: "zdr_unavailable", ...(err.status !== undefined ? { status: err.status } : {}), ...(err.gateway ? { gateway: err.gateway } : {}) });
              // The prompt step made no image, so the "image was made but not kept" sentence would be false there: it keeps the plain refusal (still billed).
              if (step === "prompt") return refuse("zdr_unavailable", billed, null, 502, "zdr_unavailable", WORDS.zdr);
              return refuse("zdr_unavailable", billed, null, 502, "wallpaper_zdr_unconfirmed", WORDS.zdrUnconfirmed);
            }
            // The gateway refused before serving: log its own words (its "Providers considered" list is the clue), never the prompt (replaced in model-call before the cut) or the key.
            if (err.status === 400 && err.gateway) {
              reportError(err, { stage: "wallpaper.generate", code: "zdr_unavailable", status: 400, gateway: err.gateway });
            }
            return refuse("zdr_unavailable", 0, null, 502, "zdr_unavailable", WORDS.zdr);
          case "timeout":
            return refuse("timeout", billed, null, 504, "wallpaper_timeout", WORDS.timeout);
          default: {
            // A reply the prompt step could not read at all: nothing goes to the image model.
            if (err.code === "empty_reply" && step === "prompt") {
              reportError(new Error("wallpaper.prompt_step_failed: empty_reply"), { stage: "wallpaper.prompt_step", code: "prompt_step_failed", branch: "empty_reply", ...(err.status !== undefined ? { status: err.status } : {}) });
              return refuse("failed", billed, null, 502, "prompt_step_failed", WORDS.promptStep);
            }
            // One log line with the ModelCallError's own code and the HTTP status, never its text (that can hold the provider's words, which can hold the prompt).
            reportError(err, { stage: "wallpaper.generate", code: err.code, ...(err.status !== undefined ? { status: err.status } : {}) });
            const [code, words] = gatewayFailure(err.code, err.status);
            return refuse("failed", billed, null, 502, code, words);
          }
        }
      };

      const mc: ModelCallCtx = { pool: ctx.pool, platformOpsPool: pops, principal: { accountId, userId }, kek, ...(wallpaperDeps.fetchImpl ? { fetchImpl: wallpaperDeps.fetchImpl } : {}) };
      // Surprise: the prompt step first (one attempt row covers both calls). If it fails nothing goes to the image model and there is no canned fallback prompt.
      if (surprise) {
        let written: Awaited<ReturnType<typeof wallpaperPromptTurn>>;
        try {
          written = await wallpaperPromptTurn(mc, { role: "wallpaper-prompt", existing, timeoutMs: wallpaperDeps.promptTimeoutMs ?? WALLPAPER_PROMPT_TIMEOUT_MS });
        } catch (err) {
          // fx-swallow-ok: failWith closes the attempt, reports an unexpected error and answers by code
          return failWith(err, museWorst, "prompt");
        }
        base = written.usage === null ? museWorst : (priceUsageMicroUsd(musePriced, written.usage) ?? museWorst);
        baseUsage = written.usage;
        // The same check a typed prompt gets. What the model wrote is data: it becomes the image call's user message and the stored prompt, nothing else.
        prompt = written.ideas === null ? null : pickWallpaperIdea(written.ideas);
        if (prompt === null) {
          // One line naming the branch, the reply's finish reason and text length; never the text itself.
          const branch = written.ideas === null ? "prompt_null" : `normalize_rejected:${written.ideas.every((i) => prompt0(i) === "") ? "empty" : "too_long"}`;
          reportError(new Error(`wallpaper.prompt_step_failed: ${branch}`), { stage: "wallpaper.prompt_step", code: "prompt_step_failed", branch, finishReason: written.finishReason, textLength: written.textLength });
          return refuse("failed", 0, null, 502, "prompt_step_failed", WORDS.promptStep);
        }
      }
      const finalPrompt: string = prompt!;

      let reply: Awaited<ReturnType<typeof wallpaperTurn>>;
      try {
        reply = await wallpaperTurn(mc, { role: "wallpaper", prompt: finalPrompt, timeoutMs: wallpaperDeps.timeoutMs ?? WALLPAPER_TIMEOUT_MS });
      } catch (err) {
        // fx-swallow-ok: failWith closes the attempt, reports an unexpected error and answers by code
        return failWith(err, worst, "image");
      }

      const cost = costOf(reply.usage);
      if (reply.filtered || reply.imageUrls.length === 0) return refuse("refused", cost, reply.usage, 422, "wallpaper_refused", WORDS.refused);
      // The first image only, and only a data URL that passes the check: any other URL is never fetched.
      const checked = validateWallpaperDataUrl(reply.imageUrls[0]);
      if (!checked.ok) return refuse("invalid_image", cost, reply.usage, 502, "wallpaper_image_invalid", WORDS.invalidImage);
      const img = checked.image;
      const source = surprise ? ("surprise" as const) : ("typed" as const);
      try {
        const row = await withTenant(ctx.pool, accountId, userId, async (c: PoolClient) => {
          const ins = await c.query<{ id: string; created_at: Date }>(
            `INSERT INTO account_wallpapers (account_id, image, content_type, width, height, byte_length, sha256, prompt, prompt_source, model, input_tokens, output_tokens)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $12, $9, $10, $11) RETURNING id, created_at`,
            [accountId, img.bytes, img.contentType, img.width, img.height, img.bytes.length, img.sha256, finalPrompt, WALLPAPER_IMAGE_MODEL, reply.usage?.inputTokens ?? null, reply.usage?.outputTokens ?? null, source],
          );
          await close("ok", cost, reply.usage, c);
          return ins.rows[0]!;
        });
        return { id: row.id, prompt: finalPrompt, prompt_source: source, width: img.width, height: img.height, bytes: img.bytes.length, created_at: row.created_at.toISOString() };
      } catch (err) {
        // The call was made and billed to the user's key; nothing was saved. The database's words never leave (they can name the row).
        reportError(new Error(`wallpaper.generate: storage failed ${(err as { code?: string }).code ?? ""}`.trim()), { stage: "wallpaper.storage" });
        await close("storage_failed", cost, reply.usage).catch(() => undefined);
        throw new ApiError(500, "wallpaper_storage_failed", WORDS.storage);
      }
    },
  },
  {
    method: "GET",
    path: "/api/v1/account/wallpapers",
    operationId: "listWallpapers",
    summary: "The account's saved wallpapers, newest first",
    description: "Session only, member or above. Never carries image bytes. `label` is the prompt cut to 60 characters with an ellipsis. `limit` is the library cap.",
    minRole: "member",
    idempotency: "never",
    rateClass: "read",
    responseSchema: listSchema,
    async handler(ctx) {
      const { accountId, userId } = ctx.principal;
      const rows = await withTenant(ctx.pool, accountId, userId, async (c) => {
        const r = await c.query<{ id: string; prompt: string; prompt_source: "typed" | "surprise"; width: number; height: number; created_at: Date }>(
          "SELECT id, prompt, prompt_source, width, height, created_at FROM account_wallpapers WHERE account_id = $1 ORDER BY created_at DESC, id",
          [accountId],
        );
        return r.rows;
      });
      return { wallpapers: rows.map((r) => ({ id: r.id, label: wallpaperLabel(r.prompt), prompt_source: r.prompt_source, width: r.width, height: r.height, created_at: r.created_at.toISOString() })), limit: WALLPAPER_LIBRARY_LIMIT };
    },
  },
  {
    method: "GET",
    path: "/api/v1/account/wallpapers/{id}/image",
    operationId: "getWallpaperImage",
    summary: "One saved wallpaper's image bytes",
    description:
      "Session only, member or above, the account's own wallpaper only: a missing id and another account's id answer the same 404 `not_found`. The body is the validated PNG, JPEG or WebP, streamed, with the stored content type, `X-Content-Type-Options: nosniff`, " +
      "`Content-Security-Policy: default-src 'none'; sandbox`, `Cache-Control: private, max-age=31536000, immutable` (a wallpaper never changes) and `Vary: Cookie`.",
    minRole: "member",
    idempotency: "never",
    rateClass: "read",
    paramsSchema: idParams,
    responseSchema: z.string(),
    rawResponse: {
      contentType: "image/*",
      description: "The image bytes: one of image/png, image/jpeg or image/webp.",
      headers: {
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Content-Disposition": 'inline; filename="wallpaper"',
        "Cache-Control": "private, max-age=31536000, immutable",
        Vary: "Cookie",
      },
    },
    async handler(ctx, input) {
      const { accountId, userId } = ctx.principal;
      const id = (input.params as { id: string }).id;
      if (!UUID.test(id)) throw notFound();
      const row = await withTenant(ctx.pool, accountId, userId, async (c) => {
        const r = await c.query<{ image: Buffer; content_type: string }>("SELECT image, content_type FROM account_wallpapers WHERE id = $1 AND account_id = $2", [id, accountId]);
        return r.rows[0];
      });
      if (row === undefined) throw notFound();
      // The type comes from the stored, allowlisted column; a value outside the list is never served.
      if (row.content_type !== "image/png" && row.content_type !== "image/jpeg" && row.content_type !== "image/webp") throw notFound();
      return new RawBody(
        row.content_type,
        {
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; sandbox",
          "Content-Disposition": 'inline; filename="wallpaper"',
          "Cache-Control": "private, max-age=31536000, immutable",
          Vary: "Cookie",
        },
        slices(row.image),
      );
    },
  },
  {
    method: "DELETE",
    path: "/api/v1/account/wallpapers/{id}",
    operationId: "deleteWallpaper",
    summary: "Delete one saved wallpaper",
    description: "Session only, member or above. Removes the row and its bytes at once. A missing id and another account's id answer the same 404 `not_found`.",
    minRole: "member",
    idempotency: "never",
    rateClass: "write",
    paramsSchema: idParams,
    responseSchema: deleteSchema,
    async handler(ctx, input) {
      const { accountId, userId } = ctx.principal;
      const id = (input.params as { id: string }).id;
      if (!UUID.test(id)) throw notFound();
      const n = await withTenant(ctx.pool, accountId, userId, async (c) => (await c.query("DELETE FROM account_wallpapers WHERE id = $1 AND account_id = $2", [id, accountId])).rowCount);
      if (!n) throw notFound();
      return { id, deleted: true as const };
    },
  },
];
