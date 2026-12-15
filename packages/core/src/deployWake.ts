import { getPendingHooks, markWorkPending, STORE_TIMEOUT_MS } from './pendingWork.js';

/**
 * A new deployment can fix the very thing items were waiting on (a bug that made a stage fail, a check that never passed). Those items are not changed by the
 * deploy, so no write wakes them, and they used to sit until the next 15-minute tick of the stage-resume and proposal-verify sweeps. The first process of a new
 * deployment to start calls this: it marks both sweeps pending and kicks them once, so the waiting items are picked up within seconds.
 *
 * "Once per deployment" is a record in the same no-database store the sweep markers use, keyed by the deployment id, plus a per-process memo so a second call in
 * the same process never even reads the store. Two instances that start together can both miss the record and both kick: harmless, because the kicks are
 * idempotent (each sweep takes its own locks and reads the rows; a second pass finds nothing left to do). A store that cannot answer counts as "not woken yet",
 * so the worst case is one extra kick per starting instance, never a missed wake. Never throws, never waits on the kick.
 */
export const DEPLOY_WAKE_SWEEPS = ['stage-resume-sweep', 'proposal-verify-sweep'] as const;
/** How long the "this deployment already woke the sweeps" record lives: well past the longest time one deployment stays current for a start-up. */
export const DEPLOY_WAKE_TTL_SECONDS = 24 * 60 * 60;

const woken = new Set<string>();

/** Test hook: forgets which deployments this process has woken. */
export function resetDeployWakeMemo(): void {
  woken.clear();
}

export const deployWakeKeyFor = (deploymentId: string): string => `deploy-wake:${deploymentId}`;

function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('deploy-wake store timed out')), STORE_TIMEOUT_MS);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** Returns true when this call woke the sweeps, false when this deployment already had (or there is nothing to wake with). */
export async function wakeSweepsOnDeploy(deploymentId: string | undefined): Promise<boolean> {
  if (!deploymentId || woken.has(deploymentId)) return false;
  const hooks = getPendingHooks();
  if (!hooks) return false;
  woken.add(deploymentId);
  const key = deployWakeKeyFor(deploymentId);
  try {
    const seen = await withTimeout(Promise.resolve(hooks.store.get(key)));
    if (seen !== null && seen !== undefined) return false;
  } catch (err) {
    hooks.reportError?.(err, 'deploy_wake.read');
  }
  try {
    await withTimeout(Promise.resolve(hooks.store.set(key, Date.now(), DEPLOY_WAKE_TTL_SECONDS)));
  } catch (err) {
    hooks.reportError?.(err, 'deploy_wake.write');
  }
  for (const sweep of DEPLOY_WAKE_SWEEPS) void markWorkPending(sweep, { kick: true });
  return true;
}
