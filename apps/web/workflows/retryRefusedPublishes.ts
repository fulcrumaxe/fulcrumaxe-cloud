import { sleep } from "workflow";
import { getWorker } from "../lib/worker";

/**
 * After a push of the default branch: the repository's refused publishes are retried, one at a time, each in its own step. The worker decides each one
 * (`autoRetryPublish`); one that is not cured costs reads only. At most `MAX_ITEMS_PER_RUN` are asked by one run, a different few each time; the rest wait
 * for the next push. Arguments are plain ids.
 */
export interface RefusedPublishRetryArgs {
  accountId: string;
  repoId: string;
}

/** One run asks about at most this many pieces, which bounds what it pushes and what it reads from GitHub: about ten reads for a piece that is not cured, plus one for each file of its change that is compared. */
export const MAX_ITEMS_PER_RUN = 10;
/** How often an item is asked again while another publish of the repository is running, and how long apart. */
const BUSY_TRIES = 6;
const BUSY_WAIT = "2 minutes";

export async function listRefusedPublishesStep(accountId: string, repoId: string): Promise<string[]> {
  "use step";
  const worker = await getWorker();
  if (worker === null) return [];
  const waiting = await worker.refusedPublishItems({ accountId, repoId });
  // A random few, not the oldest: a piece that is never cured stays at the head of the list and would keep the rest from being asked. The step's answer is recorded, so a replay sees the same ones.
  for (let i = waiting.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [waiting[i], waiting[j]] = [waiting[j]!, waiting[i]!];
  }
  return waiting.slice(0, MAX_ITEMS_PER_RUN);
}

export async function autoRetryPublishStep(accountId: string, workItemId: string): Promise<{ busy: boolean; pushed: boolean }> {
  "use step";
  const worker = await getWorker();
  if (worker === null) return { busy: false, pushed: false };
  try {
    const result = await worker.autoRetryPublish({ accountId, workItemId });
    const pushed = result.kind === "published" || result.kind === "updated" || (result.kind === "refused" && result.attemptNo !== null);
    if (pushed) console.info(JSON.stringify({ event: "plane.auto_retry_push", account_id: accountId, work_item_id: workItemId, kind: result.kind, code: result.kind === "refused" ? result.code : null }));
    return { busy: result.kind === "skipped" && result.why === "busy", pushed };
  } catch {
    // fx-swallow-ok: the item keeps its refusal and its "Try the push again"; the others are still tried
    console.warn(JSON.stringify({ event: "plane.auto_retry_failed", account_id: accountId, work_item_id: workItemId }));
    return { busy: false, pushed: false };
  }
}

export async function retryRefusedPublishesWorkflow(args: RefusedPublishRetryArgs): Promise<{ pushed: number }> {
  "use workflow";
  let pushed = 0;
  for (const workItemId of await listRefusedPublishesStep(args.accountId, args.repoId)) {
    for (let tries = 0; tries < BUSY_TRIES; tries++) {
      const result = await autoRetryPublishStep(args.accountId, workItemId);
      if (result.pushed) pushed++;
      if (!result.busy) break;
      await sleep(BUSY_WAIT);
    }
  }
  return { pushed };
}
