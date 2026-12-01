import { z } from "zod";
import { reportError } from "@fx/telemetry";
import {
  FinishIncompleteError,
  InterviewLimitError,
  InterviewExistsError,
  InterviewMembersDisabledError,
  InterviewSetupForbiddenError,
  SetupMovedError,
  InterviewUnconfiguredError,
  InterviewValidationError,
  MAX_ANSWER_BYTES,
  PayloadTooLargeError,
  SessionNotActiveError,
  StaleRevError,
  abandonSession,
  answerQuestion,
  clearAnswer,
  currentQuestion,
  editAnswer,
  finishSession,
  getMembersMayStart,
  getSession,
  listManifests,
  listSessions,
  loadManifests,
  markNotSure,
  renderedPrd,
  setMembersMayStart,
  skipQuestion,
  startSession,
  type FinishCtx,
  type InterviewSession,
  type LimitBound,
  type ValidationCode,
} from "@fx/interview";
import { ApiError } from "../errors.js";
import type { RouteContext, RouteEntry } from "../registry.js";

/**
 * D#291 PI-5b: the project interview's session routes. Session only (no token of any kind), any member of the account for the person's own session, and the
 * interview's own words reach a client through exactly one read, `GET .../question`, which serves the caller's own session alone. The service in `@fx/interview`
 * does the work; this file only reads the input, names the refusals in plain words, and shapes the answer.
 */

export const idParams = z.object({ id: z.string().uuid() });
const answerEntry = z.object({ status: z.enum(["answered", "skipped", "not_sure"]), text: z.string().optional(), source: z.enum(["user", "upload", "repo_signal"]), at: z.string() });
export const sessionSchema = z.object({
  id: z.string().uuid(),
  created_by: z.string().uuid(),
  status: z.enum(["active", "capped", "finished", "abandoned"]),
  manifest_id: z.string(),
  manifest_version: z.string(),
  repo_id: z.string().uuid().nullable(),
  setup_id: z.string().uuid().nullable(),
  project_draft_id: z.string().uuid().nullable(),
  rev: z.number().int(),
  answers: z.record(z.string(), z.record(z.string(), answerEntry)),
  started_at: z.string(),
  finished_at: z.string().nullable(),
  updated_at: z.string(),
});
const questionSchema = z.object({
  session_id: z.string().uuid(),
  rev: z.number().int(),
  status: z.enum(["active", "capped", "finished", "abandoned"]),
  question: z
    .object({ section_id: z.string(), heading: z.string(), required: z.boolean(), question_id: z.string(), prompt: z.string(), why: z.string().nullable(), max_bytes: z.number().int(), position: z.number().int(), total: z.number().int() })
    .nullable(),
  finish_ready: z.boolean(),
  unanswered_required: z.array(z.string()),
});
const prdSchema = z.object({
  session_id: z.string().uuid(),
  rev: z.number().int(),
  status: z.enum(["active", "capped", "finished", "abandoned"]),
  markdown: z.string(),
  title: z.string(),
  unanswered_required: z.array(z.string()),
  finish_ready: z.boolean(),
  sections: z.array(z.object({ section_id: z.string(), heading: z.string(), required: z.boolean(), question_ids: z.array(z.string()) })),
});
const manifestsSchema = z.object({ manifests: z.array(z.object({ id: z.string(), version: z.string(), title: z.string() })) });
const questionQuery = z.object({ question_id: z.string().min(1).max(64).optional() });
const finishSchema = z.object({ session: sessionSchema, project_draft_id: z.string().uuid().nullable() });
const settingsSchema = z.object({ members_may_start: z.boolean(), can_change: z.boolean() });

const startBody = z
  .object({ manifest_id: z.string().max(64), manifest_version: z.string().max(64), repo_id: z.string().uuid(), setup_id: z.string().uuid().optional() })
  .strict();
export const targetBody = z.object({ rev: z.number().int().min(1), section_id: z.string().min(1).max(64), question_id: z.string().min(1).max(64) });
export const textBody = targetBody.extend({ text: z.string().max(MAX_ANSWER_BYTES) }).strict();
const markBody = targetBody.strict();
const revBody = z.object({ rev: z.number().int().min(1) }).strict();
const listQuery = z.object({ scope: z.enum(["mine", "visible"]).optional(), live: z.enum(["true", "false"]).optional(), limit: z.string().regex(/^[0-9]{1,3}$/).optional() });
const settingsBody = z.object({ members_may_start: z.boolean() }).strict();

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);
export const toJson = (s: InterviewSession): z.infer<typeof sessionSchema> => ({
  id: s.id,
  created_by: s.createdBy,
  status: s.status,
  manifest_id: s.manifestId,
  manifest_version: s.manifestVersion,
  repo_id: s.repoId,
  setup_id: s.setupId,
  project_draft_id: s.projectDraftId,
  rev: s.rev,
  answers: s.answers,
  started_at: s.startedAt.toISOString(),
  finished_at: iso(s.finishedAt),
  updated_at: s.updatedAt.toISOString(),
});

/** Plain words for every refusal of a write's content, and the field it is about. */
const VALIDATION: Record<ValidationCode, { path: string; message: string }> = {
  unknown_manifest: { path: "manifest_id", message: "That interview is not available." },
  unknown_question: { path: "question_id", message: "That question is not part of this interview." },
  empty_answer: { path: "text", message: "Write an answer first, or skip the question." },
  invalid_text: { path: "text", message: "That answer has a character that cannot be saved. Remove it and try again." },
  answer_too_large: { path: "text", message: "That answer is too long. Shorten it and try again." },
  already_answered: { path: "question_id", message: "That question already has an answer. Edit it to change it." },
  not_answered: { path: "question_id", message: "That question has no answer to edit yet." },
  document_too_large: { path: "text", message: "Your answers together are too long to save. Shorten some of them." },
  no_repo: { path: "repo_id", message: "Pick the repository this project belongs to before you finish." },
  unknown_suggestion: { path: "suggestion_id", message: "That suggestion is no longer available. Reload the suggestions and try again." },
};
const LIMIT_WORDS: Record<LimitBound, string> = {
  active_per_account: "Your account already has the most interviews in progress it can have. Finish or abandon one first.",
  active_per_user: "You already have the most interviews in progress you can have. Finish or abandon one first.",
  starts_per_day: "Your account has started the most interviews it can in one day. Try again tomorrow.",
};

/** The service's own refusals as API answers; anything else (a not-found, a forbidden, a bug) is left to the dispatcher's mapping. */
export async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof StaleRevError) throw new ApiError(409, "stale_rev", "This interview changed somewhere else. Reload it to see the latest answers.", undefined, { current_rev: e.currentRev });
    if (e instanceof SessionNotActiveError) throw new ApiError(409, "session_not_active", "This interview is finished or was abandoned, so it can no longer change.", undefined, { status: e.status });
    if (e instanceof InterviewLimitError) throw new ApiError(409, "interview_limit", LIMIT_WORDS[e.bound], undefined, { bound: e.bound });
    if (e instanceof InterviewMembersDisabledError) throw new ApiError(403, "interview_members_disabled", "Only an owner or admin can start an interview in this account. Ask one of them to turn it on for members.");
    if (e instanceof InterviewSetupForbiddenError) throw new ApiError(403, "interview_setup_forbidden", "Only an owner or admin can run this project's interview.");
    if (e instanceof InterviewExistsError) throw new ApiError(409, "interview_exists", "This project already has an interview in progress. Continue that one.", undefined, { session_id: e.sessionId });
    if (e instanceof SetupMovedError) throw new ApiError(409, "setup_moved", "This project has already moved past the plan step, so the interview can't replace its plan.");
    if (e instanceof FinishIncompleteError) throw new ApiError(422, "finish_incomplete", "Answer every required question before you finish.", undefined, { sections: [...e.sections] });
    if (e instanceof InterviewUnconfiguredError) {
      reportError(e, { stage: "interview.unconfigured" });
      throw new ApiError(503, "interview_unconfigured", "The project interview is not set up here yet.");
    }
    if (e instanceof PayloadTooLargeError) throw new ApiError(413, "payload_too_large", "The finished document is too long to hand on. Shorten some answers and finish again.");
    if (e instanceof InterviewValidationError) {
      const v = VALIDATION[e.code];
      throw new ApiError(422, "invalid_input", v.message, [{ path: v.path, code: e.code }]);
    }
    throw e;
  }
}

/** The interview's manifests, read from the deploy's bundle on each call that needs the template's words; a call that does not need them never touches the bundle. */
const who = (ctx: RouteContext) => ({ pool: ctx.pool, principal: { accountId: ctx.principal.accountId, userId: ctx.principal.userId } });
export const withManifests = (ctx: RouteContext): FinishCtx => ({ ...who(ctx), manifests: loadManifests() });
const bare = (ctx: RouteContext): FinishCtx => ({ ...who(ctx), manifests: () => undefined });

type Write = (ctx: FinishCtx, t: { sessionId: string; rev: number; sectionId: string; questionId: string; text: string }) => Promise<InterviewSession>;
export function writeRoute(slug: string, operationId: string, summary: string, bodySchema: z.ZodType, run: Write): RouteEntry {
  return {
    method: "POST",
    path: `/api/v1/interview-sessions/{id}/${slug}`,
    operationId,
    summary,
    description: "Session only, and only on the caller's own live interview. The body names the `rev` the caller last read: a different one is 409 `stale_rev` and nothing is stored.",
    minRole: "member",
    idempotency: "never",
    rateClass: "write",
    extraResponses: { "404": "No such interview of the caller's.", "409": "`stale_rev`, or `session_not_active` once it is finished or abandoned.", "422": "The answer was refused; the message says why." },
    paramsSchema: idParams,
    bodySchema,
    responseSchema: sessionSchema,
    async handler(ctx, input) {
      const b = input.body as { rev: number; section_id: string; question_id: string; text?: string };
      return guarded(async () => toJson(await run(withManifests(ctx), { sessionId: input.params.id!, rev: b.rev, sectionId: b.section_id, questionId: b.question_id, text: b.text ?? "" })));
    },
  };
}

export const interviewSessionRoutes: RouteEntry[] = [
  {
    method: "GET",
    path: "/api/v1/interview-manifests",
    operationId: "listInterviewManifests",
    summary: "The interviews this deployment offers",
    description:
      "Session only. Each template's id, version and title, so a person can pick which interview to start. It carries no section, question or explanation text: the template's words are served only for an interview of the caller's own, by the question read. " +
      "503 `interview_unconfigured` when this deployment has no template bundle.",
    minRole: "member",
    idempotency: "never",
    rateClass: "read",
    extraResponses: { "503": "`interview_unconfigured`." },
    responseSchema: manifestsSchema,
    async handler() {
      return guarded(async () => ({ manifests: listManifests() }));
    },
  },
  {
    method: "POST",
    path: "/api/v1/interview-sessions",
    operationId: "startInterviewSession",
    summary: "Start a project interview",
    description:
      "Session only. Starts an interview of the named template for one repo of the account, optionally from one of that repo's new-project setups. A plain member may start one only while an owner or admin has turned that on (403 `interview_members_disabled`). " +
      "A start from a setup is for an owner or admin only (403 `interview_setup_forbidden`), and one live interview per setup (409 `interview_exists`, with the live `session_id`). 409 `interview_limit` names the bound reached. 503 `interview_unconfigured` when this deployment has no template bundle.",
    minRole: "member",
    idempotency: "never",
    rateClass: "write",
    extraResponses: { "403": "`interview_members_disabled` or `interview_setup_forbidden`.", "404": "No such repo or setup in this account (or a setup that is not a new project's at its survey step).", "409": "`interview_limit` or `interview_exists`.", "503": "`interview_unconfigured`." },
    bodySchema: startBody,
    responseSchema: sessionSchema,
    successStatus: 201,
    async handler(ctx, input) {
      const b = input.body as z.infer<typeof startBody>;
      return guarded(async () => toJson(await startSession(withManifests(ctx), { manifestId: b.manifest_id, manifestVersion: b.manifest_version, repoId: b.repo_id, setupId: b.setup_id ?? null })));
    },
  },
  {
    method: "GET",
    path: "/api/v1/interview-sessions",
    operationId: "listInterviewSessions",
    summary: "List interviews",
    description: "Session only. The caller's own interviews, newest first; `scope=visible` adds the account's others for an owner or admin. `live=true` keeps the ones still in progress.",
    minRole: "member",
    idempotency: "never",
    rateClass: "read",
    querySchema: listQuery,
    responseSchema: z.object({ sessions: z.array(sessionSchema) }),
    async handler(ctx, input) {
      const q = (input.query ?? {}) as z.infer<typeof listQuery>;
      const limit = Math.min(Number(q.limit ?? 60) || 60, 60);
      const sessions = await listSessions(bare(ctx), { scope: q.scope ?? "mine", liveOnly: q.live === "true", limit });
      return { sessions: sessions.map(toJson) };
    },
  },
  {
    method: "GET",
    path: "/api/v1/interview-sessions/{id}",
    operationId: "getInterviewSession",
    summary: "Read an interview",
    description: "Session only. The caller's own interview, or any of the account's for an owner or admin. Another member's is 404, never 403.",
    minRole: "member",
    idempotency: "never",
    rateClass: "read",
    extraResponses: { "404": "No such interview that the caller can see." },
    paramsSchema: idParams,
    responseSchema: sessionSchema,
    async handler(ctx, input) {
      return toJson(await getSession(bare(ctx), input.params.id!));
    },
  },
  {
    method: "GET",
    path: "/api/v1/interview-sessions/{id}/question",
    operationId: "getInterviewQuestion",
    summary: "The question an interview is on",
    description:
      "Session only, and only the caller's OWN interview: another member's is 404 even for an owner or admin. This is the one place the template's words are served. `question` is null when every question has an answer, a skip or a not-sure, " +
      "and for an interview that is finished or abandoned. `question_id` re-opens one question of the template to edit it, whether or not it has an answer; one the template does not have is 422. " +
      "`unanswered_required` lists the required sections with no answer yet, which is what Finish would refuse for. 503 `interview_unconfigured` when this deployment has no template bundle.",
    minRole: "member",
    idempotency: "never",
    rateClass: "read",
    extraResponses: { "404": "No such interview of the caller's.", "422": "`question_id` is not a question of this interview.", "503": "`interview_unconfigured`." },
    paramsSchema: idParams,
    querySchema: questionQuery,
    responseSchema: questionSchema,
    async handler(ctx, input) {
      const reopen = ((input.query ?? {}) as z.infer<typeof questionQuery>).question_id;
      const r = await guarded(() => currentQuestion(withManifests(ctx), input.params.id!, reopen));
      return {
        session_id: r.sessionId,
        rev: r.rev,
        status: r.status,
        question: r.question && { section_id: r.question.sectionId, heading: r.question.heading, required: r.question.required, question_id: r.question.questionId, prompt: r.question.prompt, why: r.question.why, max_bytes: r.question.maxBytes, position: r.question.position, total: r.question.total },
        finish_ready: r.finishReady,
        unanswered_required: r.unansweredRequired,
      };
    },
  },
  {
    method: "GET",
    path: "/api/v1/interview-sessions/{id}/prd",
    operationId: "getInterviewPrd",
    summary: "The document an interview has built so far",
    description:
      "Session only, and only the caller's OWN interview: another member's is 404 even for an owner or admin. The document is rendered on the server from the answers, by the same renderer Finish uses, " +
      "for a live or a finished interview; the template itself is never sent. `title` is the template's title, else its first heading. `sections` is the outline (ids, headings, which are required) for editing a section through the question read. " +
      "503 `interview_unconfigured` when this deployment has no template bundle, 413 `payload_too_large` when the document is over its limit.",
    minRole: "member",
    idempotency: "never",
    rateClass: "read",
    extraResponses: { "404": "No such interview of the caller's.", "413": "`payload_too_large`.", "503": "`interview_unconfigured`." },
    paramsSchema: idParams,
    responseSchema: prdSchema,
    async handler(ctx, input) {
      const r = await guarded(() => renderedPrd(withManifests(ctx), input.params.id!));
      return {
        session_id: r.sessionId,
        rev: r.rev,
        status: r.status,
        markdown: r.markdown,
        title: r.title,
        unanswered_required: r.unansweredRequired,
        finish_ready: r.finishReady,
        sections: r.sections.map((x) => ({ section_id: x.sectionId, heading: x.heading, required: x.required, question_ids: x.questionIds })),
      };
    },
  },
  writeRoute("answer", "answerInterviewQuestion", "Answer a question", textBody, (c, t) => answerQuestion(c, t)),
  writeRoute("edit", "editInterviewAnswer", "Change an answer", textBody, (c, t) => editAnswer(c, t)),
  writeRoute("skip", "skipInterviewQuestion", "Skip a question", markBody, (c, t) => skipQuestion(c, t)),
  writeRoute("not-sure", "markInterviewNotSure", "Mark a question not sure", markBody, (c, t) => markNotSure(c, t)),
  writeRoute("clear", "clearInterviewAnswer", "Put a question back to unasked", markBody, (c, t) => clearAnswer(c, t)),
  {
    method: "POST",
    path: "/api/v1/interview-sessions/{id}/abandon",
    operationId: "abandonInterviewSession",
    summary: "Walk away from an interview",
    description: "Session only, on the caller's own live interview. It stays, read-only, and still counts toward the day's starts.",
    minRole: "member",
    idempotency: "never",
    rateClass: "write",
    extraResponses: { "404": "No such interview of the caller's.", "409": "`stale_rev` or `session_not_active`." },
    paramsSchema: idParams,
    bodySchema: revBody,
    responseSchema: sessionSchema,
    async handler(ctx, input) {
      return guarded(async () => toJson(await abandonSession(bare(ctx), { sessionId: input.params.id!, rev: (input.body as z.infer<typeof revBody>).rev })));
    },
  },
  {
    method: "POST",
    path: "/api/v1/interview-sessions/{id}/finish",
    operationId: "finishInterviewSession",
    summary: "Finish an interview",
    description:
      "Session only, on the caller's own interview. Renders the document from the answers at `rev` and hands it to the plan review as one draft; asking again after it finished answers the first draft. " +
      "409 `setup_moved` when the project's plan was already approved or moved on: nothing is written and the interview stays open. 422 `finish_incomplete` lists the required sections still empty, 413 `payload_too_large` when the document is over its limit (it is never cut).",
    minRole: "member",
    idempotency: "never",
    rateClass: "write",
    extraResponses: { "403": "`interview_setup_forbidden`: the interview is linked to a setup and the caller is no longer an owner or admin.", "404": "No such interview of the caller's.", "409": "`stale_rev`, `session_not_active` or `setup_moved`.", "413": "`payload_too_large`.", "422": "`finish_incomplete`, or no repo.", "503": "`interview_unconfigured`." },
    paramsSchema: idParams,
    bodySchema: revBody,
    responseSchema: finishSchema,
    async handler(ctx, input) {
      const r = await guarded(() => finishSession(withManifests(ctx), { sessionId: input.params.id!, rev: (input.body as z.infer<typeof revBody>).rev }));
      return { session: toJson(r.session), project_draft_id: r.draftId };
    },
  },
  {
    method: "GET",
    path: "/api/v1/interview-settings",
    operationId: "getInterviewSettings",
    summary: "Whether members may start an interview",
    description: "Session only. `members_may_start` is false until an owner or admin turns it on; owners and admins may always start one. `can_change` says whether the caller may change it.",
    minRole: "member",
    idempotency: "never",
    rateClass: "read",
    responseSchema: settingsSchema,
    async handler(ctx) {
      const r = ctx.principal.role;
      return { members_may_start: await getMembersMayStart(bare(ctx)), can_change: r === "owner" || r === "admin" };
    },
  },
  {
    method: "PUT",
    path: "/api/v1/interview-settings",
    operationId: "setInterviewSettings",
    summary: "Let members start an interview, or stop them",
    description: "Session only, owner or admin. One audit row is written for a real change; setting the value it already has changes nothing.",
    minRole: "admin",
    idempotency: "never",
    rateClass: "write",
    bodySchema: settingsBody,
    responseSchema: settingsSchema,
    async handler(ctx, input) {
      const enabled = (input.body as z.infer<typeof settingsBody>).members_may_start;
      await setMembersMayStart(bare(ctx), enabled);
      return { members_may_start: enabled, can_change: true };
    },
  },
];
