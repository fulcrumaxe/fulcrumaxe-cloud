import type { Pool } from 'pg';
import { NotFoundError } from '@fx/core/src/tenancy/errors.js';

export { NotFoundError };

export type SessionStatus = 'active' | 'capped' | 'finished' | 'abandoned';
export type AnswerSource = 'user' | 'upload' | 'repo_signal';

/** One question's state. `text` is present exactly when `status` is 'answered'. The shape the PRD renderer takes, plus when it was written. */
export interface AnswerEntry {
  status: 'answered' | 'skipped' | 'not_sure';
  text?: string;
  source: AnswerSource;
  at: string;
}
/** `{ [sectionId]: { [questionId]: AnswerEntry } }`, as the Spec lays it out. */
export type AnswerDoc = Record<string, Record<string, AnswerEntry>>;

export interface InterviewSession {
  id: string;
  accountId: string;
  createdBy: string;
  status: SessionStatus;
  manifestId: string;
  manifestVersion: string;
  repoId: string | null;
  answers: AnswerDoc;
  followups: Record<string, unknown>;
  rev: number;
  spentUsd: number;
  turnCount: number;
  projectDiscussionId: string | null;
  /** The new-project setup the interview was started from, if any. */
  setupId: string | null;
  /** The plan draft the finish made; set once, with the finish. */
  projectDraftId: string | null;
  startedAt: Date;
  finishedAt: Date | null;
  updatedAt: Date;
}

/**
 * What the service needs of a template: its sections and question ids and the byte limit of each. A structural type on purpose.
 * The templates package is private and the public tree cannot import it, so the caller (the API composition root, which has both)
 * passes a lookup that returns a manifest or undefined. A real manifest satisfies this shape as it is.
 */
export interface ManifestView {
  id: string;
  version: string;
  sections: ReadonlyArray<{ id: string; questions: ReadonlyArray<{ id: string; max_bytes: number }> }>;
}
export type ManifestLookup = (id: string, version: string) => ManifestView | undefined;

/** What finishing needs of a template, on top of `ManifestView`: the headings, the prompts and which sections must be answered. A real manifest satisfies it as it is. */
export interface FinishManifest extends ManifestView {
  /** What the person sees when choosing between templates; a bundle that carries none is listed by its id. */
  title?: string;
  sections: ReadonlyArray<{ id: string; heading: string; required: boolean; questions: ReadonlyArray<{ id: string; prompt: string; why?: string; max_bytes: number }> }>;
}
export type FinishManifestLookup = (id: string, version: string) => FinishManifest | undefined;

export interface InterviewCtx {
  pool: Pool;
  principal: { accountId: string; userId: string };
  manifests: ManifestLookup;
}

/** The write named a rev that is no longer the row's. 409 `stale_rev`; the caller reloads. */
export class StaleRevError extends Error {
  readonly code = 'stale_rev';
  constructor(readonly currentRev: number) {
    super('stale_rev');
    this.name = 'StaleRevError';
  }
}

/** The session is finished or abandoned. Read-only from then on. */
export class SessionNotActiveError extends Error {
  readonly code = 'session_not_active';
  constructor(readonly status: SessionStatus) {
    super(`session_not_active: ${status}`);
    this.name = 'SessionNotActiveError';
  }
}

export type LimitBound = 'active_per_account' | 'active_per_user' | 'starts_per_day';
/** A session bound refused the start; `bound` names which. */
export class InterviewLimitError extends Error {
  readonly code = 'interview_limit';
  constructor(readonly bound: LimitBound) {
    super(`interview_limit: ${bound}`);
    this.name = 'InterviewLimitError';
  }
}

export type ValidationCode =
  | 'unknown_manifest'
  | 'unknown_question'
  | 'empty_answer'
  | 'invalid_text'
  | 'answer_too_large'
  | 'already_answered'
  | 'not_answered'
  | 'document_too_large'
  | 'no_repo'
  | 'unknown_suggestion';
/** The write was refused for its content; nothing was stored. */
export class InterviewValidationError extends Error {
  constructor(readonly code: ValidationCode, message?: string) {
    super(message ?? code);
    this.name = 'InterviewValidationError';
  }
}

/** Finish was asked before every required section had an answer. `sections` are the ids still empty; nothing was stored. */
export class FinishIncompleteError extends Error {
  readonly code = 'finish_incomplete';
  constructor(readonly sections: readonly string[]) {
    super(`finish_incomplete: ${sections.join(', ')}`);
    this.name = 'FinishIncompleteError';
  }
}

/** The manifest bundle this deployment reads is missing or unusable, so no interview can start or finish. The app says so in plain words. */
export class InterviewUnconfiguredError extends Error {
  readonly code = 'interview_unconfigured';
  constructor(why: string) {
    super(`interview_unconfigured: ${why}`);
    this.name = 'InterviewUnconfiguredError';
  }
}

/** A member started an interview while the account's switch is off: only an owner or admin may. 403 `interview_members_disabled`. */
export class InterviewMembersDisabledError extends Error {
  readonly code = 'interview_members_disabled';
  constructor() {
    super('interview_members_disabled');
    this.name = 'InterviewMembersDisabledError';
  }
}

/** A plain member tried to start, or to finish, an interview linked to a setup: a setup's plan is for an owner or admin. 403 `interview_setup_forbidden`. */
export class InterviewSetupForbiddenError extends Error {
  readonly code = 'interview_setup_forbidden';
  constructor() {
    super('interview_setup_forbidden');
    this.name = 'InterviewSetupForbiddenError';
  }
}

/** The setup already has a live interview; `sessionId` is that interview (null only when it ended in the same instant). 409 `interview_exists`. */
export class InterviewExistsError extends Error {
  readonly code = 'interview_exists';
  constructor(readonly sessionId: string | null) {
    super('interview_exists');
    this.name = 'InterviewExistsError';
  }
}

/** The setup is past the plan draft (approved, installing, or its survey is live), so the interview cannot replace its plan. The session stays active. 409 `setup_moved`. */
export class SetupMovedError extends Error {
  readonly code = 'setup_moved';
  constructor() {
    super('setup_moved');
    this.name = 'SetupMovedError';
  }
}
