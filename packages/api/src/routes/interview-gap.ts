import type { Pool } from "pg";
import { z } from "zod";
import { isPriced } from "@fx/spend";
import { reportError } from "@fx/telemetry";
import { envKekSource, getStatus, NotFoundError as KeyNotFoundError } from "@fx/model-connection";
import { ModelCallError, completeJson, defaultModelFor, pricedModelOf, type ModelCallCtx } from "@fx/model-call";
import {
  InterviewUnconfiguredError,
  MAX_UPLOAD_BYTES,
  NotFoundError,
  PayloadTooLargeError,
  accountDaySpentMicroUsd,
  checkGaps,
  fillGaps,
  getCapsState,
  getSession,
  loadManifests,
  matchUpload,
  refusalWords,
  type CompleteGapCheck,
} from "@fx/interview";
import { ApiError } from "../errors.js";
import type { RouteEntry } from "../registry.js";
import { platformOpsPool } from "../sse/pools.js";
import { guarded } from "./interview-sessions.js";
import { NO_KEY_WORDS, REFUSED_STATUS, UNAVAILABLE_WORDS, interviewTurnDeps, staleRev, unconfigured } from "./interview-turn.js";

/**
 * D#291 PI-8: the gap-check of a PRD the person already has (their own paste in the plan review), and "Fill the gaps". Both are session only and the caller's OWN live interview only.
 * The headings are matched by plain code. The gap-check is ONE model call on the person's own key, through the interview's ledger (a hold first, one settle), over only the sections that
 * matched, each fenced as data. A document over 64 KiB is refused before anything is held or called. No key means no judgement, never an error.
 */
const idParams = z.object({ id: z.string().uuid() });
const bodySchema = z.object({ rev: z.number().int().min(1), markdown: z.string().max(200_000) }).strict();
const gapRow = z.object({ section_id: z.string(), reason: z.enum(["missing", "empty", "invalid_text", "too_long"]) });
const checkResponse = z.object({
  outcome: z.enum(["checked", "skipped"]),
  reason: z.enum(["no_key", "nothing_matched"]).nullable(),
  matched: z.array(z.object({ section_id: z.string(), status: z.enum(["ok", "thin", "contradiction"]).nullable(), note: z.string().nullable(), conflicts_with: z.string().nullable() })),
  gaps: z.array(gapRow),
  spent_micro_usd: z.number().int().nullable(),
});
const fillResponse = z.object({ rev: z.number().int(), prefilled: z.array(z.string()), gaps: z.array(gapRow) });

const tooLarge = (): ApiError => new ApiError(413, "payload_too_large", `That document is over ${MAX_UPLOAD_BYTES / 1024} KiB, which is more than the check can read. Cut it down and try again.`);
const toGap = (g: { sectionId: string; reason: "missing" | "empty" | "invalid_text" | "too_long" }) => ({ section_id: g.sectionId, reason: g.reason });
const common = {
  minRole: "member",
  idempotency: "never",
  rateClass: "write",
  paramsSchema: idParams,
  bodySchema,
} as const;

export const interviewGapRoutes: RouteEntry[] = [
  {
    ...common,
    method: "POST",
    path: "/api/v1/interview-sessions/{id}/gap-check",
    operationId: "checkInterviewUpload",
    summary: "Check a PRD you already have against the interview",
    description:
      "Session only: no token of any kind, and only the caller's OWN live interview. `markdown` is the person's own document, up to 64 KiB (413 `payload_too_large` above that, before anything is held or called). " +
      "Headings are matched to the template's sections by plain code, and the sections that are missing, empty or too long to carry over come back as `gaps`. One model call on the person's own key then judges the matched sections " +
      "(nothing is stored). No key, or nothing matched, is `outcome: skipped` with the gaps still shown. `rev` is the interview's rev as last read: a different one is 409 `stale_rev` and nothing is spent. " +
      "Refusals (all before any call): 409 `budget_reached`, `turn_in_flight`, `session_not_active`, `interview_unpriced`; 429 `account_day_limit`, `too_many_requests`. 502 `empty_reply`, `interview_model_unavailable`.",
    startsRun: true,
    extraResponses: {
      "404": "No such interview of the caller's.",
      "409": "`stale_rev`, `session_not_active`, `budget_reached`, `turn_in_flight` or `interview_unpriced`.",
      "413": "`payload_too_large`: the document is over 64 KiB.",
      "429": "`account_day_limit` or `too_many_requests`.",
      "502": "`empty_reply` or `interview_model_unavailable`.",
      "503": "`interview_unconfigured`.",
    },
    responseSchema: checkResponse,
    async handler(ctx, input) {
      const body = input.body as z.infer<typeof bodySchema>;
      const { accountId, userId } = ctx.principal;
      const lctx = { pool: ctx.pool, principal: { accountId, userId } };
      let manifests: ReturnType<typeof loadManifests>;
      try {
        manifests = loadManifests();
      } catch (err) {
        if (err instanceof InterviewUnconfiguredError) {
          reportError(err, { stage: "interview.unconfigured" });
          throw unconfigured();
        }
        throw err;
      }
      const session = await getSession({ ...lctx, manifests }, input.params.id!);
      if (session.createdBy !== userId) throw new NotFoundError("interview: no such session");
      if (session.status === "capped") throw new ApiError(409, "budget_reached", refusalWords("budget_reached"));
      if (session.status !== "active") throw new ApiError(409, "session_not_active", refusalWords("session_not_active"), undefined, { status: session.status });
      if (session.rev !== body.rev) throw staleRev(session.rev);
      const manifest = manifests(session.manifestId, session.manifestVersion);
      if (!manifest) throw unconfigured();
      let m: ReturnType<typeof matchUpload>;
      try {
        m = matchUpload(manifest, body.markdown);
      } catch (err) {
        throw err instanceof PayloadTooLargeError ? tooLarge() : err;
      }
      const gaps = m.gaps.map(toGap);
      const none = (reason: "no_key" | "nothing_matched") => ({ outcome: "skipped" as const, reason, matched: m.matched.map((x) => ({ section_id: x.sectionId, status: null, note: null, conflicts_with: null })), gaps, spent_micro_usd: null });
      if (m.matched.length === 0) return none("nothing_matched");

      const kek = interviewTurnDeps.kek ?? envKekSource();
      const pops: Pool = interviewTurnDeps.platformOpsPool ?? platformOpsPool();
      const conn = await getStatus({ pool: ctx.pool, principal: { accountId, userId }, platformOpsPool: pops, kek, httpClient: { validate: async () => ({ kind: "ok" as const }) } }).catch((err) => {
        if (err instanceof KeyNotFoundError) return null;
        throw err;
      });
      const callId = conn === null ? null : defaultModelFor(conn.provider);
      if (conn === null || callId === null) return none("no_key");
      const priced = pricedModelOf(conn.provider, callId);
      if (priced === null || !isPriced("claude-code", priced)) throw new ApiError(REFUSED_STATUS.interview_unpriced, "interview_unpriced", refusalWords("interview_unpriced"));

      const mc: ModelCallCtx = { pool: ctx.pool, platformOpsPool: pops, principal: { accountId, userId }, kek, ...(interviewTurnDeps.fetchImpl ? { fetchImpl: interviewTurnDeps.fetchImpl } : {}) };
      const complete: CompleteGapCheck = (p) => completeJson(mc, p);
      let out: Awaited<ReturnType<typeof checkGaps>>;
      try {
        out = await checkGaps(
          { ctx: lctx, manifests, complete, model: { priced, callId }, hostedPlanPaid: (await getCapsState({ ...lctx, manifests })).hostedPlanPaid, daySpentMicroUsd: () => accountDaySpentMicroUsd(lctx) },
          session,
          manifest,
          m.matched,
        );
      } catch (err) {
        if (err instanceof KeyNotFoundError) return none("no_key");
        if (err instanceof ModelCallError) {
          if (err.code === "key_rejected" || err.code === "credits_exhausted") throw new ApiError(502, "interview_model_unavailable", NO_KEY_WORDS[err.code]!, undefined, { reason: err.code });
          reportError(err, { stage: "interview.model" });
          throw new ApiError(502, "interview_model_unavailable", UNAVAILABLE_WORDS, undefined, { reason: err.code });
        }
        throw err;
      }
      if (out.kind === "refused") throw new ApiError(REFUSED_STATUS[out.code], out.code, out.words);
      if (out.kind === "failed") throw new ApiError(502, "empty_reply", "The model answered with nothing, so there is no check of your document. Try again in a moment. The fixed questions still work.");
      const judged = new Map(out.sections.map((s) => [s.sectionId, s]));
      return {
        outcome: "checked" as const,
        reason: null,
        matched: m.matched.map((x) => {
          const j = judged.get(x.sectionId);
          return { section_id: x.sectionId, status: j?.status ?? null, note: j?.note ?? null, conflicts_with: j?.conflictsWith ?? null };
        }),
        gaps,
        spent_micro_usd: out.spentMicroUsd,
      };
    },
  },
  {
    ...common,
    method: "POST",
    path: "/api/v1/interview-sessions/{id}/fill-gaps",
    operationId: "fillInterviewGaps",
    summary: "Carry a PRD you already have into the interview",
    description:
      "Session only, and only the caller's OWN live interview. Writes each matched section's text of `markdown` (up to 64 KiB, else 413 `payload_too_large`) as that section's first answer, marked as from an upload, and marks its other questions skipped, in one write. " +
      "A section the person already started is left alone and nothing is overwritten. What stays unanswered is the gaps, and the interview's own question route then asks only those. No model call. A different `rev` is 409 `stale_rev` and nothing is stored.",
    extraResponses: { "404": "No such interview of the caller's.", "409": "`stale_rev`, or `session_not_active`.", "413": "`payload_too_large`: the document is over 64 KiB.", "422": "Nothing could be saved.", "503": "`interview_unconfigured`." },
    responseSchema: fillResponse,
    async handler(ctx, input) {
      const body = input.body as z.infer<typeof bodySchema>;
      const run = () => fillGaps({ pool: ctx.pool, principal: { accountId: ctx.principal.accountId, userId: ctx.principal.userId }, manifests: loadManifests() }, { sessionId: input.params.id!, rev: body.rev, markdown: body.markdown });
      const r = await guarded(() =>
        run().catch((err: unknown) => {
          throw err instanceof PayloadTooLargeError ? tooLarge() : err;
        }),
      );
      return { rev: r.rev, prefilled: r.prefilled, gaps: r.gaps.map(toGap) };
    },
  },
];
