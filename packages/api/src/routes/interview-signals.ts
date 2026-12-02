import { z } from "zod";
import { NotFoundError, acceptSuggestion, factPhrases, getSession, inferRepoSignals, loadManifests, type FinishCtx, type InterviewSession, type RepoFacts, type SignalsCtx } from "@fx/interview";
import { createSignalReader, type SignalHttp } from "../github/signalReader.js";
import { clampForCache, createSignalReadCache, type SignalReadCache } from "../github/signalCache.js";
import { SESSION_LIMITS, enforceSessionRateLimits } from "../ratelimit/session.js";
import { PgRateLimitStore } from "../ratelimit/store.js";
import { guarded, idParams, targetBody, toJson, writeRoute } from "./interview-sessions.js";
import type { RouteContext, RouteEntry } from "../registry.js";

/**
 * D#291 PI-6b: what the project interview may learn from the person's repository. Session only (the registry's default) and only the caller's OWN interview. Reads go through the read-only App
 * alone, as exactly the reads `signalPath` names; the README reaches a model only after the person accepts it as their own answer. The write App, or no App, gets a one-line note and no read.
 */

/** Set by the app. With none, a repository that could be read answers the "could not read" note, never an error. */
export const interviewSignalsDeps: { open?: (target: { repoId: string; owner: string; name: string }) => Promise<SignalHttp> } = {};

/**
 * PH-4.7-F3: what the two routes below already read for a session in the last minute, so listing the suggestions and then accepting one (or re-rendering) reads the repository once. The
 * follow-up's own facts read does not use it.
 */
export const interviewSignalsCache: SignalReadCache = createSignalReadCache();

/** The signals context for one session: the ONE place an installation client is opened, and only for the read-only App with the `preview_read` purpose. */
export function signalsCtx(ctx: FinishCtx, session: InterviewSession, deadlineAt?: number, cache?: SignalReadCache, beforeOpen?: () => Promise<void>): SignalsCtx {
  return {
    ...ctx,
    openReader: async (access) => {
      const open = interviewSignalsDeps.open;
      // Checked again here, not trusted from the caller; the client's own kind re-checks the installation's record as well.
      if (open === undefined || session.repoId === null || access.appKind !== "team_readonly" || access.purpose !== "preview_read") throw new Error("signals_unavailable");
      const openReal = async () => {
        const http = await open({ repoId: session.repoId!, owner: access.owner, name: access.name });
        // The deadline is an absolute time, so what opening the client (installation lookup, token mint) took is already counted against the reads.
        return { ...createSignalReader(http, access, deadlineAt === undefined ? {} : { deadlineMs: Math.max(1, deadlineAt - Date.now()) }), close: async () => http.close?.() };
      };
      if (cache === undefined) return openReal();
      // Cached: the client is opened (installation lookup, token mint) only when a read misses, so a fully cached call touches GitHub not at all.
      const scope = JSON.stringify([ctx.principal.accountId, ctx.principal.userId, session.id, session.repoId, access.owner, access.name]);
      let real: Awaited<ReturnType<typeof openReal>> | undefined;
      return {
        read: (async (op: { kind: string }) => {
          const key = `${scope}:${JSON.stringify(op)}`;
          const hit = cache.get(key);
          if (hit) return hit.value;
          // A miss is the only thing that costs GitHub reads, so it is the only thing the read budget counts.
          if (real === undefined) {
            await beforeOpen?.();
            real = await openReal();
          }
          const value = await real.read(op as never);
          cache.set(key, clampForCache(op, value));
          return value;
        }) as never,
        close: async () => real?.close(),
      };
    },
  };
}

/**
 * PH-4.7-F3: the strict budget for what costs GitHub reads is charged here, where a cache miss opens the client, not on every call: the app asks for signals on every question it shows,
 * and those are served from the cache. `readRepoSignals` turns any failure into the fixed "could not read" note, so a refusal is remembered and thrown again by the route.
 */
function readGate(ctx: RouteContext) {
  const store = new PgRateLimitStore(ctx.pool);
  const { accountId, userId } = ctx.principal;
  let refused: unknown;
  return {
    beforeOpen: async () => {
      try {
        await enforceSessionRateLimits(store, ctx.pool, { accountId, userId }, SESSION_LIMITS.interviewSignalsRead);
      } catch (e) {
        refused = e;
        throw e;
      }
    },
    rethrow: () => {
      if (refused !== undefined) throw refused;
    },
  };
}

/** Whether a session's repository could be read at all (the app wired a client and the session has a repository); with none, a follow-up asks for no facts and reserves nothing for them. */
export const signalFactsPossible = (session: InterviewSession): boolean => interviewSignalsDeps.open !== undefined && session.repoId !== null;

/**
 * The enum facts of the session's repository for a prompt, or nothing: not configured, no repository, the write App, a read that failed, or one that ran past the deadline all read
 * as "no facts". ONE deadline covers everything: resolving the installation, minting its token and every GET. No README is asked for (no target), so none is read.
 */
export async function signalFacts(ctx: FinishCtx, session: InterviewSession, deadlineMs: number): Promise<RepoFacts | undefined> {
  if (interviewSignalsDeps.open === undefined || session.repoId === null) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      inferRepoSignals(signalsCtx(ctx, session, Date.now() + deadlineMs), { sessionId: session.id }).then((r) => (r.kind === "inferred" ? r.facts : undefined)),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), deadlineMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const ref = z.object({ section_id: z.string().min(1).max(64), question_id: z.string().min(1).max(64) }).strict();
const bodySchema = z.object({ facts_target: ref.optional(), readme_target: ref.optional() }).strict();
const responseSchema = z.object({
  outcome: z.enum(["inferred", "skipped"]),
  reason: z.enum(["no_repo", "not_connected", "write_app_only", "unreadable"]).nullable(),
  note: z.string().nullable(),
  facts: z.array(z.string()),
  suggestions: z.array(z.object({ id: z.string(), kind: z.enum(["facts", "readme"]), section_id: z.string(), question_id: z.string(), text: z.string(), source: z.literal("repo_signal") })),
});

const acceptBody = targetBody.extend({ suggestion_id: z.string().min(1).max(64) }).strict();

/**
 * Accepting names a suggestion by its `id`, never by text. The session and question come from the path and body, the suggestion is read again for exactly them, and what is written is the
 * server's own text; an id that does not match one of those is 422 and nothing is stored. The rev check is the write's own.
 */
function acceptRoute(): RouteEntry {
  const base = writeRoute("signals/accept", "acceptInterviewSignal", "Accept a suggestion from the repository", acceptBody, () => Promise.reject(new Error("unreachable")));
  return {
    ...base,
    sessionLimit: SESSION_LIMITS.interviewSignalsAccept,
    description:
      "Session only, and only the caller's own live interview. The body names the `rev` the caller last read (a different one is 409 `stale_rev` and nothing is stored), the question, and the `suggestion_id` a signals answer gave for it. " +
      "The suggestion is read again for that session and question and its own text is written as the answer, replacing any earlier one; free text is not accepted. An id that is unknown, stale or another question's is 422 and nothing is stored.",
    async handler(ctx, input) {
      const b = input.body as z.infer<typeof acceptBody>;
      const { accountId, userId } = ctx.principal;
      const lctx = { pool: ctx.pool, principal: { accountId, userId } };
      const manifests = await guarded(async () => loadManifests());
      const session = await getSession({ ...lctx, manifests }, input.params.id!);
      if (session.createdBy !== userId) throw new NotFoundError("interview: no such session");
      const gate = readGate(ctx);
      try {
        return await guarded(async () =>
          toJson(await acceptSuggestion(signalsCtx({ ...lctx, manifests }, session, undefined, interviewSignalsCache, gate.beforeOpen), { sessionId: session.id, rev: b.rev, sectionId: b.section_id, questionId: b.question_id, suggestionId: b.suggestion_id })),
        );
      } catch (e) {
        gate.rethrow();
        throw e;
      }
    },
  };
}

export const interviewSignalsRoutes: RouteEntry[] = [
  {
    method: "POST",
    path: "/api/v1/interview-sessions/{id}/signals",
    operationId: "getInterviewRepoSignals",
    summary: "Suggestions from the interview's repository",
    description:
      "Session only: no token of any kind, and only the caller's OWN live interview (another member's is 404 even for an owner or admin). Reads the repository's shape through the read-only GitHub App and answers fixed phrases " +
      "(`facts`) and suggested answers for the two questions the caller names. Nothing is stored and no model is called; a suggestion becomes an answer only when the person accepts it. " +
      "A repository connected with write access only, or no longer connected, answers `outcome: skipped` with a one-line `note` and is not read at all.",
    minRole: "member",
    idempotency: "never",
    rateClass: "write",
    sessionLimit: SESSION_LIMITS.interviewSignals,
    extraResponses: { "404": "No such interview of the caller's.", "409": "`session_not_active`.", "503": "`interview_unconfigured`." },
    paramsSchema: idParams,
    bodySchema,
    responseSchema,
    async handler(ctx, input) {
      const b = input.body as z.infer<typeof bodySchema>;
      const { accountId, userId } = ctx.principal;
      const lctx = { pool: ctx.pool, principal: { accountId, userId } };
      const manifests = await guarded(async () => loadManifests());
      const session = await getSession({ ...lctx, manifests }, input.params.id!);
      if (session.createdBy !== userId) throw new NotFoundError("interview: no such session");
      const to = (r: z.infer<typeof ref> | undefined) => (r ? { sectionId: r.section_id, questionId: r.question_id } : undefined);
      const targets = { ...(b.facts_target ? { facts: to(b.facts_target)! } : {}), ...(b.readme_target ? { readme: to(b.readme_target)! } : {}) };
      const gate = readGate(ctx);
      const r = await guarded(() => inferRepoSignals(signalsCtx({ ...lctx, manifests }, session, undefined, interviewSignalsCache, gate.beforeOpen), { sessionId: session.id, targets }));
      gate.rethrow();
      if (r.kind === "skipped") return { outcome: "skipped" as const, reason: r.reason, note: r.note, facts: [], suggestions: [] };
      return {
        outcome: "inferred" as const,
        reason: null,
        note: null,
        facts: factPhrases(r.facts),
        suggestions: r.suggestions.map((s) => ({ id: s.id, kind: s.kind, section_id: s.sectionId, question_id: s.questionId, text: s.text, source: s.source })),
      };
    },
  },
  acceptRoute(),
];
