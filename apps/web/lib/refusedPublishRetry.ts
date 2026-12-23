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
export async function startBackstopRefusedPublishRetries(deps: { worker?: Pick<AppWorker, "refusedPublishRepos" | "settleStalePublishes"> | null; startRetry?: (args: RefusedPublishRetryArgs) => Promise<void> } = {}): Promise<number> {
  const worker = deps.worker === undefined ? await getWorker() : deps.worker;
  if (!worker) return 0;
  await worker.settleStalePublishes();
  const found = await worker.refusedPublishRepos();
  for (const target of found) await (deps.startRetry ?? startRefusedPublishRetry)(target);
  return found.length;
}
