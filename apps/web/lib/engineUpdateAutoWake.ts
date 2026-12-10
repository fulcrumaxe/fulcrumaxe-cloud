import type { Pool } from "pg";
import { runAutoEngineUpdateMerge, type AutoMergeOutcome, type SetupInstallPort } from "@fx/runner-cloud";
import type { GithubWebhookEventName, GithubWebhookPayload } from "@fx/github";
import { createAppRunPullRequestPort } from "./github/runnerPullRequest";

/**
 * D#587: the webhook's wake for "Apply engine updates automatically". Only a check that finished green (a `check_run` or `check_suite` completed with `success`) or a `status` of `success`, and only for a commit sha, wakes it. Pull request
 * events never do: a fresh or just-pushed head has had no check pass, so there is nothing for them to wake. The wake then asks the project's setting (a read of our own rows, no GitHub call) and, only when it is on and the commit is the
 * head of the update waiting for its merge, runs the same merge path as the Team card's button (runner-cloud engineUpdateAuto.ts holds every rule, among them: a head commit with no checks is never merged from here).
 * Push, not poll: nothing here is timed, and a missed delivery leaves the card's own button. It reads only the sha, the action and the conclusion or state of the verified payload.
 */
const SHA = /^[0-9a-f]{40}$/;
/** One delivery waits at most this long for the merge attempt; the attempt itself carries on (and is safe to: every step re-checks) if GitHub is slower. */
const WAKE_BUDGET_MS = 5000;

/** The commit a delivery says finished green, or null when it says nothing the update waits for. Pure. */
export function engineUpdateWakeSha(eventName: string, payload: unknown): string | null {
  const p = (typeof payload === "object" && payload !== null ? payload : {}) as {
    action?: unknown; state?: unknown; sha?: unknown;
    check_run?: { conclusion?: unknown; head_sha?: unknown };
    check_suite?: { conclusion?: unknown; head_sha?: unknown };
  };
  const sha = (v: unknown): string | null => (typeof v === "string" && SHA.test(v) ? v : null);
  if (eventName === "check_run") return p.action === "completed" && p.check_run?.conclusion === "success" ? sha(p.check_run.head_sha) : null;
  if (eventName === "check_suite") return p.action === "completed" && p.check_suite?.conclusion === "success" ? sha(p.check_suite.head_sha) : null;
  if (eventName === "status") return p.state === "success" ? sha(p.sha) : null;
  return null;
}

export interface EngineUpdateAutoWakeDeps {
  /** Injected in tests; the app's GitHub port otherwise, built on the first wake that needs it. */
  port?: () => SetupInstallPort;
  run?: typeof runAutoEngineUpdateMerge;
  budgetMs?: number;
}
let appPort: SetupInstallPort | undefined;

export async function wakeEngineUpdateAuto(
  pool: Pool,
  event: { accountId: string; repoId: string; eventName: GithubWebhookEventName; payload: GithubWebhookPayload },
  deps: EngineUpdateAutoWakeDeps = {},
): Promise<AutoMergeOutcome | { done: "slow" } | null> {
  const sha = engineUpdateWakeSha(event.eventName, event.payload);
  if (!event.repoId || sha === null) return null;
  const port = deps.port ?? (() => (appPort ??= createAppRunPullRequestPort()));
  const work = (deps.run ?? runAutoEngineUpdateMerge)({ pool, port }, event.accountId, event.repoId, sha);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<{ done: "slow" }>((resolve) => {
    timer = setTimeout(() => resolve({ done: "slow" }), deps.budgetMs ?? WAKE_BUDGET_MS);
  });
  // A failure after the budget has no caller to throw to, so it is dropped here (the next green check or the button is the way on); within the budget the same rejection reaches the race below.
  work.catch(() => undefined); // fx-swallow-ok: see above
  try {
    return await Promise.race([work, slow]);
  } finally {
    clearTimeout(timer);
  }
}
