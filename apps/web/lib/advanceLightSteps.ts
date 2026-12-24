import type { AdvanceFacade, AdvanceRunStart } from "@fx/worker";
import { buildLightSpecPrompt, isLightCategory, isLightRetryCode, pauseOnDenial, siteStep, type LightSpecRetryCode } from "@fx/pipeline";
import type { StepWho } from "./advanceStageSteps";

/**
 * D#483 P3: the bodies of the short-Spec steps for small, bug and doc items (no panel). Plain functions over the injected
 * worker, like the other step bodies; the workflow (apps/web/workflows/workItemAdvance.ts) holds the directives.
 *
 * The PM run is keyed `light-spec:<approval>`: a replay of one approval finds its run, and a new approval (after the
 * issue was edited) starts a fresh one. A later ask after a spending-limit denial is `light-spec:<approval>:s<n>`. The PM's result stays in the run: the workflow gets back a status word, a fixed
 * code and the Spec version, never the PM's text. For a request judged not feasible, the PM's explanation is the run's
 * `summary`, which the card shows.
 */
export type LightStartWorker = Pick<AdvanceFacade, "advanceStartRun" | "advancePrivatePaths">;
export type LightPublishWorker = Pick<AdvanceFacade, "advanceLightSpec">;

/**
 * `retry` is the named check the first answer failed (see `LIGHT_SPEC_RETRY_CODES`): the second ask has its own run key (`<approval>:rt`), so a replay of the first ask
 * follows the first run and a replay of the second follows the second, and its prompt names the check. Anything that is not one of those codes asks nothing.
 */
export async function startLightSpecBody(worker: LightStartWorker | null, who: StepWho, input: { category: string; title: string; body: string }, actionId: string, attempt = 0, retry?: string): Promise<AdvanceRunStart> {
  if (!worker) return { ok: false, reason: "worker_unavailable" };
  if (!isLightCategory(input.category)) return { ok: false, reason: "invalid_input" };
  if (retry !== undefined && !isLightRetryCode(retry)) return { ok: false, reason: "invalid_input" };
  const named: LightSpecRetryCode | undefined = retry;
  const privatePaths = (await worker.advancePrivatePaths?.(who)) ?? [];
  // D#483 S5-k1c: a spending-limit denial is a named pause; each later ask is a new attempt with its own key.
  return pauseOnDenial(
    await worker.advanceStartRun({
      accountId: who.accountId,
      workItemId: who.workItemId,
      haltEpoch: who.haltEpoch,
      step: siteStep("light_spec", named === undefined ? actionId : `${actionId}:rt`, attempt),
      role: "project-manager",
      prompt: buildLightSpecPrompt({ category: input.category, title: input.title, body: input.body, ...(named === undefined ? {} : { retry: named }), ...(privatePaths.length > 0 ? { privatePaths } : {}) }),
      clone: true,
    }),
  );
}

export interface LightPublished {
  /** published | not_feasible | refused */
  status: string;
  reason: string | null;
  version: number | null;
  /** D#483 S5-b2b: true when the published Spec plans two or more pull requests. Such an item stops at Spec ready until a person approves the Spec. */
  split?: true;
  /** D#6: true when the published Spec leaves the browser check nothing. Such an item stops at Spec ready too: a person approves it, and sees that first. */
  nothingByBrowser?: true;
}

export async function publishLightSpecBody(worker: LightPublishWorker | null, who: StepWho, runId: string, actionId: string, retried = false): Promise<LightPublished> {
  if (!worker) return { status: "refused", reason: "worker_unavailable", version: null };
  return retried ? worker.advanceLightSpec(who, runId, actionId, true) : worker.advanceLightSpec(who, runId, actionId);
}
