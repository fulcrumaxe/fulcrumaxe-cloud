import type { CleanEnvOptions, CredentialMode } from "./cleanEnv.js";
import { cleanEnv } from "./cleanEnv.js";
import { buildPrompt } from "./prompt.js";
import { jobHashRefusals, type HashCheckedJob, type HashRefusal } from "./verifyHashes.js";
import { SURVEY_MAX_RUN_MS, SURVEY_ROLE, cliModelNameFor, repairPromptFor, structuredFailures, type ContextLedgerMeasure, type Job, type NormalizedEvent } from "@fulcrumaxe/runner-protocol";
import type { SandboxHandle, SandboxPort } from "../sandbox/port.js";
import { MODEL_HOST } from "../sandbox/sandboxSettings.js";
import type { WorkspaceStore } from "./workspace.js";
import { startAdvice, startRefusalLine } from "./startRefusal.js";

/** The job fields `runJob` reads. The daemon passes a job it has already verified (signature, expiry, repo visibility). */
export type RunnableJob = HashCheckedJob & Pick<Job, "job_id" | "run_id" | "continues" | "model_hint"> & Partial<Pick<Job, "memory" | "excludes" | "context_window" | "check" | "check_only">> & { expires_at?: Job["expires_at"] };

/** Resume a session this machine still holds, in its workspace, or start fresh in a new workspace on `branch`. */
export type SessionPlan = { kind: "resume"; sessionId: string; workspace: string } | { kind: "fresh"; branch: string | null };

/**
 * Remembers which job ids this runner has started. `claim` is synchronous and answers true exactly once per id, so two
 * calls with the same id (a redelivery, a retry racing the first) cannot both start. `expiresAt` is the job's own expiry: a durable
 * ledger keeps the id until then, since a job past it is refused before it gets here.
 */
export interface JobLedger {
  claim(jobId: string, expiresAt?: string): boolean;
  /**
   * Whether the ledger holds this id. A `claim` that answered false for an id this says it does not hold was refused because the
   * ledger could not record it (a damaged file, a failed write), which is not a repeat of the job. Optional: a ledger without it is
   * taken to answer false only for repeats.
   */
  has?(jobId: string): boolean;
}

export function createMemoryLedger(): JobLedger {
  const seen = new Set<string>();
  return {
    claim(jobId) {
      if (seen.has(jobId)) return false;
      seen.add(jobId);
      return true;
    },
  };
}

export interface RunJobDeps {
  /** The only way an agent is started and stopped. The tier behind it is not this module's business. */
  sandbox: SandboxPort;
  workspaces: WorkspaceStore;
  ledger: JobLedger;
  credentials: CredentialMode;
  /** Must equal what the sandbox tier and the engine were given, or the tier refuses the job's environment. */
  envOptions?: CleanEnvOptions;
  /** Decides resume or fresh from the job's `continues` and this machine's own session index. */
  planSession: (continues: RunnableJob["continues"]) => SessionPlan;
  /** The CLI's `--model` value used when the job names no model. Passed through as given: the job's own `model_hint` is mapped, this is not. */
  defaultModel: string;
  /** One journal line about this run: a turn that was not started, and why. Fixed words and closed codes only. */
  onStep?: (text: string) => void;
  /** Every event of the run, with model text: stays on this machine. */
  onEvent?: (event: NormalizedEvent) => void | Promise<void>;
  /** How long a job may run before it is stopped. Default 2 h. */
  wallClockMs?: number;
  /** Fixed lines from the runner itself (never job text) added to the prompt. Read after the workspace is filled, so a step that runs there can add one. */
  promptNotes?: () => readonly string[];
  /** D#600 CX-3b: the repository map the daemon built from its mirror for this job, if it did. Read after the workspace is filled, like `promptNotes`. */
  repoMap?: () => { version: string; text: string } | undefined;
  /** D#600 CX-5c2: the pinned files the daemon read from the checkout for this job, each whole. Read after the workspace is filled, like `repoMap`. */
  pinned?: () => readonly { path: string; text: string }[] | undefined;
  /** D#600 CX-4b: points the task prompt's trimmed markers at this run's spill files. Applied after the hashes were checked on the signed text. */
  taskPrompt?: (signed: string) => string;
  /**
   * D#6 R-CHK-2: called once when the agent ended cleanly, while its sandbox still exists (it is deleted on the way out), so the job's check can run under the same rules.
   * It must not throw; a throw ends the run like any failure.
   */
  afterAgent?: (handle: SandboxHandle, workspace: string) => Promise<void>;
  /**
   * D#587 B-5b: make the run's sandbox persistent (a microVM that keeps a snapshot when it stops, so a later start in the same run reopens the same working copy). A persistent
   * sandbox is not stopped at the end of the run: that would write a snapshot of the guest's memory only to delete it at once; it is deleted, which ends the VM.
   */
  persistentSandbox?: boolean;
}

export const DEFAULT_WALL_CLOCK_MS = 2 * 60 * 60_000;
/** The wall clock a job runs under: the runner's setting (or the default), and for the project survey never more than `SURVEY_MAX_RUN_MS` (D#845 ON-10c). One rule for the run, the sandbox's limit and a VM's. */
export function wallClockFor(role: string, configured: number | undefined): number {
  const ms = configured ?? DEFAULT_WALL_CLOCK_MS;
  return role === SURVEY_ROLE ? Math.min(ms, SURVEY_MAX_RUN_MS) : ms;
}
/** How long the sandbox outlives the wall clock, so this module's clock fires first. */
export const SANDBOX_MARGIN_MS = 10 * 60_000;

export type FailureReason = "wall_clock" | "no_result" | "agent_error" | "agent_exit" | "sandbox_unavailable" | (string & {});

export type RunJobResult =
  | { status: "duplicate" }
  | { status: "refused"; reasons: HashRefusal[] }
  | { status: "done"; workspace: string; sessionId?: string; agentOutput?: Record<string, unknown>; contextLedger?: ContextLedgerMeasure }
  | { status: "failed"; reason: FailureReason; workspace?: string };

const CODE = /^[a-z][a-z0-9_]{0,63}$/;

/** A closed reason for a rejection: the error's own `code` when it is a plain snake_case word, else a generic one. */
function reasonOf(error: unknown): FailureReason {
  try {
    const code = (error as { code?: unknown } | null)?.code;
    return typeof code === "string" && CODE.test(code) ? code : "agent_exit";
  } catch {
    // fx-swallow-ok: an error whose `code` getter throws gets the generic reason; this read must never break the job handler
    return "agent_exit";
  }
}

/** The CLI `--model` name a job runs under: the default when it names none, else its price-table id mapped; `undefined` for an id the table lacks. */
export function cliModelFor(job: { model_hint: string | null }, defaultModel: string): string | undefined {
  return job.model_hint === null ? defaultModel : cliModelNameFor(job.model_hint);
}

/**
 * Runs one verified job and reports how it ended. One path for every tier: create a sandbox, start the agent in it, wait
 * for its hook raced against the wall clock, then stop and delete the sandbox on every exit. It knows an agent runtime
 * and a sandbox port and nothing about either one's kind.
 *
 *  - A job id seen before starts nothing (`duplicate`).
 *  - A job whose text or tool digest does not match is refused before a workspace or process exists.
 *  - With a session this machine still holds, the run resumes it in its workspace; otherwise it starts fresh in a new one.
 *    The workspace is left for the caller (it pushes the branch from it) unless the run never got as far as starting.
 */
export async function runJob(job: RunnableJob, deps: RunJobDeps): Promise<RunJobResult> {
  if (!deps.ledger.claim(job.job_id, job.expires_at)) return { status: "duplicate" };
  const reasons = jobHashRefusals(job);
  if (reasons.length > 0) return { status: "refused", reasons };

  // The job names its model by price-table id, which the CLI does not know. Map it, and refuse an id the table lacks before a workspace or process exists.
  const cliModel = cliModelFor(job, deps.defaultModel);
  if (cliModel === undefined) return { status: "failed", reason: "model_unsupported" };

  // The session index is a file on this machine: a recorded workspace that is not one of this store's own directories is never run in. Start fresh instead.
  const planned = deps.planSession(job.continues);
  const plan: SessionPlan = planned.kind === "resume" && !deps.workspaces.owns(planned.workspace) ? { kind: "fresh", branch: job.continues?.branch ?? null } : planned;
  const workspace = plan.kind === "resume" ? plan.workspace : await deps.workspaces.create(job.run_id);
  const wallClockMs = wallClockFor(job.role, deps.wallClockMs);
  const start = {
    runId: job.run_id,
    role: job.role,
    roleCard: job.role_card.text,
    prompt: buildPrompt(job, deps.promptNotes?.() ?? [], deps.repoMap?.(), deps.taskPrompt?.(job.task.prompt), deps.pinned?.()),
    model: cliModel,
    workdir: workspace,
    // D#600 CX-5c: the paths kept out of context. The engine writes them as deny entries before every agent command, so a resumed command has them too.
    ...(job.excludes === undefined || job.excludes.length === 0 ? {} : { excludes: job.excludes }),
    // D#600 CX-6b: the model's window, so the engine can tell how full the context is when the command ends and say so at the next turn it starts.
    ...(job.context_window === undefined ? {} : { contextWindowTokens: job.context_window }),
    // D#6 RUNNER-AGENT-NO-FULLCHECK: the approved check is the runner's step after the agent; the engine denies it to the agent's shell.
    ...(job.check === undefined ? {} : { checkArgv: job.check.argv }),
    // D#749 V2c-2b: the signed browser method, so the engine builds the playwright job's tool list and MCP file (a job without one keeps the Chrome list).
    ...(job.browser_method === undefined ? {} : { browserMethod: job.browser_method }),
    capUsd: 0, // the runner settles no money
    networkPolicy: [{ host: MODEL_HOST, purpose: "model" }],
    env: cleanEnv(deps.credentials, deps.envOptions),
    onEvent: deps.onEvent ?? (() => undefined),
  };

  let handle;
  try {
    handle = await deps.sandbox.createSandbox({ sandboxName: `rn-${job.run_id}`, retention: { persistent: deps.persistentSandbox === true }, timeoutMs: wallClockMs + SANDBOX_MARGIN_MS });
  } catch (error) {
    // fx-swallow-ok: the failure is returned as a closed reason code; the error text could hold job content
    if (plan.kind === "fresh") await deps.workspaces.discard(workspace);
    return { status: "failed", reason: reasonOf(error) === "agent_exit" ? "sandbox_unavailable" : reasonOf(error) };
  }

  let timer: NodeJS.Timeout | undefined;
  try {
    const started = plan.kind === "resume" ? deps.sandbox.resume(handle, plan.sessionId, start.prompt, start) : deps.sandbox.startDetached(handle, job.check_only === undefined ? start : { ...start, agentless: true });
    started.hookFired.catch(noop); // if the clock wins, a later rejection is not an unhandled one
    const clock = new Promise<"wall_clock">((resolve) => {
      timer = setTimeout(() => resolve("wall_clock"), wallClockMs);
    });
    const ended = await Promise.race([started.hookFired, clock]);
    if (ended === "wall_clock") return { status: "failed", reason: "wall_clock", workspace };
    if (ended === undefined) return { status: "failed", reason: "no_result", workspace };
    if (ended.type !== "result") return { status: "failed", reason: "agent_error", workspace };
    let final: NormalizedEvent = ended;
    // D#6 RUNNER-STRUCTURED-OUTPUT: a role with one fixed answer shape whose answer would be refused gets ONE repair turn (no loop: this is a single `if`). The turn
    // resumes the same session with a message that names the failing parts by code only, shares the run's wall clock, and its events go through the same `onEvent`,
    // so its tokens and cost are counted in this run's own spend. A repair that does not finish as a result leaves the first answer in place.
    const codes = structuredFailures(job.role, ended.agentOutput);
    if (codes.length > 0 && ended.sessionId !== undefined) {
      const prompt = repairPromptFor(codes);
      let pending: Promise<NormalizedEvent | undefined> | undefined;
      const kept = (error: unknown): undefined => {
        deps.onStep?.(`${startRefusalLine("the repair turn", error) ?? "the repair turn did not finish"}; the first answer is kept`);
      };
      try {
        pending = deps.sandbox.resume(handle, ended.sessionId, prompt, { ...start, prompt }).hookFired.catch(kept);
      } catch (error) {
        // fx-swallow-ok: a repair that cannot start leaves the first answer in place; only the engine's own refusal sentence is journalled, since other error text could hold job content
        kept(error);
      }
      const repaired = pending === undefined ? undefined : await Promise.race([pending, clock]);
      if (repaired === "wall_clock") return { status: "failed", reason: "wall_clock", workspace };
      if (repaired?.type === "result") final = repaired;
    }
    await deps.afterAgent?.(handle, workspace);
    return { status: "done", workspace, ...(final.sessionId === undefined ? {} : { sessionId: final.sessionId }), ...(final.agentOutput === undefined ? {} : { agentOutput: final.agentOutput }), ...(final.contextLedger === undefined ? {} : { contextLedger: final.contextLedger }) };
  } catch (error) {
    // fx-swallow-ok: the failure is returned as a closed reason code; the error text could hold job content (an engine's refusal sentence holds none, and is journalled)
    const refused = startRefusalLine("the agent", error);
    if (refused !== undefined) deps.onStep?.(startAdvice(refused, plan.kind === "resume" ? workspace : undefined));
    return { status: "failed", reason: reasonOf(error), workspace };
  } finally {
    clearTimeout(timer);
    if (deps.persistentSandbox !== true) await deps.sandbox.stop(handle).catch(noop);
    await deps.sandbox.deleteSandbox(handle).catch(noop);
  }
}

function noop(): void {
  // fx-swallow-ok: cleanup after a run must not replace the run's own result; a sandbox left behind is reaped by name
}
