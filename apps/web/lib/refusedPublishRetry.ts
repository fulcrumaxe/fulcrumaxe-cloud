import { start } from "workflow/api";
import { getWorker, type AppWorker } from "./worker";
import { retryRefusedPublishesWorkflow, type RefusedPublishRetryArgs } from "../workflows/retryRefusedPublishes";

/** Starts the retry of one repository's refused publishes. The Workflow start is injectable so a test needs no service. */
export function createStartRefusedPublishRetry(deps: { start: (workflow: typeof retryRefusedPublishesWorkflow, args: [RefusedPublishRetryArgs]) => Promise<unknown> } = { start }): (args: RefusedPublishRetryArgs) => Promise<void> {
  return async ({ accountId, repoId }) => {
    await deps.start(retryRefusedPublishesWorkflow, [{ accountId, repoId }]);
  };
}

export const startRefusedPublishRetry = createStartRefusedPublishRetry();

/** The sweep's backstop: publish runs that never started are settled (one stops its repository's other pushes), then one retry workflow for each repository that holds a refused publish. */
export async function startBackstopRefusedPublishRetries(deps: { worker?: Pick<AppWorker, "refusedPublishRepos" | "settleStalePublishes" | "sweepHeldArms"> | null; startRetry?: (args: RefusedPublishRetryArgs) => Promise<void> } = {}): Promise<number> {
  const worker = deps.worker === undefined ? await getWorker() : deps.worker;
  if (!worker) return 0;
  await worker.settleStalePublishes();
  const found = await worker.refusedPublishRepos();
  for (const target of found) await (deps.startRetry ?? startRefusedPublishRetry)(target);
  // The same slot takes back the armed merges of held items. Last, so that a slow one holds up no retry; its failure changes nothing here.
  try {
    await worker.sweepHeldArms();
  } catch {
    // fx-swallow-ok: a fixed-code line; the next slot looks again
    console.warn(JSON.stringify({ event: "hold.sweep_failed" }));
  }
  return found.length;
}
