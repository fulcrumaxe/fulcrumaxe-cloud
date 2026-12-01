import type { Pool } from "pg";
import { z } from "zod";
import { isPriced } from "@fx/spend";
import { reportError } from "@fx/telemetry";
import { envKekSource, getStatus, NotFoundError as KeyNotFoundError, type KekSource } from "@fx/model-connection";
import { ModelCallError, completeJson, defaultModelFor, pricedModelOf, type ModelCallCtx } from "@fx/model-call";
import {
  FOLLOW_UP_FACTS_DEADLINE_MS,
  InterviewUnconfiguredError,
  NotFoundError,
  accountDaySpentMicroUsd,
  getCapsState,
  getSession,
  loadManifests,
  refusalWords,
  requestFollowUp,
  type BoundRefusal,
  type CompleteFollowUp,
} from "@fx/interview";
import { ApiError } from "../errors.js";
import type { RouteEntry } from "../registry.js";
import { platformOpsPool } from "../sse/pools.js";
import { signalFacts, signalFactsPossible } from "./interview-signals.js";

/**
 * D#291 PI-4b: the interview's model check of one section. Session only, and only the caller's own live interview: `startsRun: true` is what makes the registry refuse a token on it.
 * The answer is a follow-up question (stored on the session, shown by the app), a note that the answers are too thin to check, or a plain statement that no help was asked for.
 * Every refusal is a named error in plain words and made no model call. The model and the price it is held against come from ONE place, so a call can never be priced as another model.
 */
const idParams = z.object({ id: z.string().uuid() });
const bodySchema = z.object({ rev: z.number().int().min(1), section_id: z.string().min(1).max(64) }).strict();
const responseSchema = z.object({
  outcome: z.enum(["followup", "checked", "thin", "skipped"]),
  rev: z.number().int(),
  follow_up: z.object({ status: z.enum(["ok", "thin", "contradiction"]), text: z.string(), conflicts_with: z.string().nullable() }).nullable(),
  thin_question_ids: z.array(z.string()),
  reason: z.enum(["already_asked", "no_key"]).nullable(),
  spent_micro_usd: z.number().int().nullable(),
});

/** Test seam: the key-encryption source, the provider transport and the platform_ops pool. Production leaves all unset (the environment's KEK, the global fetch, the shared pool). */
export const interviewTurnDeps: { kek?: KekSource; fetchImpl?: typeof fetch; platformOpsPool?: Pool } = {};

export const REFUSED_STATUS: Record<BoundRefusal, number> = {
  budget_reached: 409,
  turn_in_flight: 409,
  session_not_active: 409,
  interview_unpriced: 409,
  account_day_limit: 429,
  too_many_requests: 429,
};
export const staleRev = (rev: number): ApiError => new ApiError(409, "stale_rev", "This interview changed somewhere else. Reload it to see the latest answers.", undefined, { current_rev: rev });
export const unconfigured = (): ApiError => new ApiError(503, "interview_unconfigured", "The project interview is not set up here yet.");
export const NO_KEY_WORDS: Record<string, string> = {
  key_rejected: "Your model provider refused your key, so follow-up questions are off. Check the key in your model settings. The fixed questions still work.",
  credits_exhausted: "Your model provider says there is no credit left on your key, so follow-up questions are off. The fixed questions still work.",
};
export const UNAVAILABLE_WORDS = "The model could not be reached just now, so there is no follow-up question. Try again in a moment. The fixed questions still work.";

export const interviewTurnRoutes: RouteEntry[] = [
  {
    method: "POST",
    path: "/api/v1/interview-sessions/{id}/follow-up",
    operationId: "checkInterviewSection",
    summary: "Check one section for a follow-up question",
    description:
      "Session only: no token of any kind, and only the caller's OWN live interview. `rev` is the interview's rev as the caller last read it: a different one is 409 `stale_rev` and nothing is spent. " +
      "Answers that are plainly too thin (empty, very short, \"idk\") are marked without a model call. Otherwise one call on the person's own model key checks the section and may return one follow-up question, stored on the interview at that rev. " +
      "A section has at most one follow-up. No key means `outcome: skipped, reason: no_key`. Refusals (all made before any call): 409 `budget_reached`, `turn_in_flight`, `session_not_active`, `interview_unpriced`; " +
      "429 `account_day_limit`, `too_many_requests`. 502 `empty_reply`: the provider answered with nothing and was billed. 502 `interview_model_unavailable`: the key was refused, out of credit or unreachable.",
    minRole: "member",
    idempotency: "never",
    rateClass: "write",
    startsRun: true,
    extraResponses: {
      "404": "No such interview of the caller's.",
      "409": "`stale_rev`, `session_not_active`, `budget_reached`, `turn_in_flight` or `interview_unpriced`.",
      "422": "Unknown section.",
      "429": "`account_day_limit` or `too_many_requests`.",
      "502": "`empty_reply` or `interview_model_unavailable`.",
      "503": "`interview_unconfigured`.",
    },
    paramsSchema: idParams,
    bodySchema,
    responseSchema,
    async handler(ctx, input) {
      const startedAt = Date.now();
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
      // An owner or admin may read another member's interview but never spend on it: it is the caller's own, or it is not there.
      if (session.createdBy !== userId) throw new NotFoundError("interview: no such session");
      if (session.status === "capped") throw new ApiError(409, "budget_reached", refusalWords("budget_reached"));
      if (session.status !== "active") throw new ApiError(409, "session_not_active", refusalWords("session_not_active"), undefined, { status: session.status });
      if (session.rev !== body.rev) throw staleRev(session.rev);
      const out = (o: Partial<z.infer<typeof responseSchema>> & { outcome: z.infer<typeof responseSchema>["outcome"] }): z.infer<typeof responseSchema> => ({
        rev: session.rev,
        follow_up: null,
        thin_question_ids: [],
        reason: null,
        spent_micro_usd: null,
        ...o,
      });

      const kek = interviewTurnDeps.kek ?? envKekSource();
      const pops = interviewTurnDeps.platformOpsPool ?? platformOpsPool();
      const fetchImpl = interviewTurnDeps.fetchImpl;
      // The provider shape is read first (no key is opened): no connection, or a shape with no model path, means no model help.
      const conn = await getStatus({ pool: ctx.pool, principal: { accountId, userId }, platformOpsPool: pops, kek, httpClient: { validate: async () => ({ kind: "ok" as const }) } }).catch((err) => {
        if (err instanceof KeyNotFoundError) return null;
        throw err;
      });
      const callId = conn === null ? null : defaultModelFor(conn.provider);
      if (conn === null || callId === null) return out({ outcome: "skipped", reason: "no_key" });
      // ONE source: the id sent to the provider and the price key the hold is taken against both come from `callId`.
      const priced = pricedModelOf(conn.provider, callId);
      if (priced === null || !isPriced("claude-code", priced)) throw new ApiError(REFUSED_STATUS.interview_unpriced, "interview_unpriced", refusalWords("interview_unpriced"));

      const mc: ModelCallCtx = { pool: ctx.pool, platformOpsPool: pops, principal: { accountId, userId }, kek, ...(fetchImpl ? { fetchImpl } : {}) };
      const complete: CompleteFollowUp = (p) => completeJson(mc, p);
      let outcome: Awaited<ReturnType<typeof requestFollowUp>>;
      try {
        outcome = await requestFollowUp(
          {
            ctx: lctx,
            manifests,
            complete,
            model: { priced, callId },
            hostedPlanPaid: (await getCapsState({ ...lctx, manifests })).hostedPlanPaid,
            daySpentMicroUsd: () => accountDaySpentMicroUsd(lctx),
            store: { rev: body.rev },
            // Enum facts of the person's repository, when the read-only App serves it: fixed phrases only, never repository text (PI-6b). Read only once the hold is taken, after every
            // check and bound (a refused or skipped request touches nothing of GitHub's), under ONE deadline; what it spends shortens the model call (`startedAt`).
            ...(signalFactsPossible(session) ? { getFacts: () => signalFacts({ ...lctx, manifests }, session, FOLLOW_UP_FACTS_DEADLINE_MS) } : {}),
            startedAt,
          },
          session,
          body.section_id,
        );
      } catch (err) {
        if (err instanceof KeyNotFoundError) return out({ outcome: "skipped", reason: "no_key" });
        if (err instanceof ModelCallError) {
          if (err.code === "key_rejected" || err.code === "credits_exhausted") throw new ApiError(502, "interview_model_unavailable", NO_KEY_WORDS[err.code]!, undefined, { reason: err.code });
          reportError(err, { stage: "interview.model" });
          throw new ApiError(502, "interview_model_unavailable", UNAVAILABLE_WORDS, undefined, { reason: err.code });
        }
        throw err;
      }

      switch (outcome.kind) {
        case "thin":
          return out({ outcome: "thin", thin_question_ids: outcome.thinQuestionIds });
        case "skipped":
          if (outcome.reason === "unknown_manifest") throw unconfigured();
          if (outcome.reason === "unknown_section") throw new ApiError(422, "invalid_input", "That section is not part of this interview.", [{ path: "section_id", code: "unknown_section" }]);
          return out({ outcome: "skipped", reason: "already_asked" });
        case "refused":
          throw new ApiError(REFUSED_STATUS[outcome.code], outcome.code, outcome.words);
        case "failed":
          throw new ApiError(502, "empty_reply", "The model answered with nothing, so there is no follow-up question. Try again in a moment. The fixed questions still work.");
        case "stale":
          throw staleRev((await getSession({ ...lctx, manifests }, session.id)).rev);
        case "followup": {
          const f = outcome.followUp;
          const rev = (await getSession({ ...lctx, manifests }, session.id)).rev;
          if (f.followUp === null) return out({ outcome: "checked", rev, spent_micro_usd: outcome.spentMicroUsd });
          return out({ outcome: "followup", rev, follow_up: { status: f.status, text: f.followUp, conflicts_with: f.conflictsWith }, spent_micro_usd: outcome.spentMicroUsd });
        }
      }
    },
  },
];
