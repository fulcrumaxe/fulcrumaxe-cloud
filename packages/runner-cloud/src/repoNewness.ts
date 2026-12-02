import type { RunnerCloudDeps } from "./http.js";

/**
 * Whether a repository is a brand-new project: one with no commit at all, which is what the picker's own create flow makes (it creates the repo empty). The answer comes from
 * GitHub on every call and is never stored. The client's word, and the address bar's, count for nothing: the confirm route and the picker both ask this.
 * "unknown" is any failure, a missing reader or a read past the deadline, and it refuses like "existing" does.
 */
export type RepoNewness = "new" | "existing" | "unknown";

/** The longest one newness read may take. Past it the read is "unknown". */
export const REPO_NEWNESS_READ_TIMEOUT_MS = 5_000;

export async function readRepoNewness(deps: Pick<RunnerCloudDeps, "repoIsNew"> & { repoNewnessTimeoutMs?: number }, accountId: string, repoId: string): Promise<RepoNewness> {
  const signal = AbortSignal.timeout(Math.max(1, deps.repoNewnessTimeoutMs ?? REPO_NEWNESS_READ_TIMEOUT_MS));
  let onAbort: (() => void) | undefined;
  const deadline = new Promise<RepoNewness>((resolve) => {
    onAbort = () => resolve("unknown");
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const read: Promise<RepoNewness> = Promise.resolve(deps.repoIsNew?.(accountId, repoId, signal)).then((v) => (v === "new" || v === "existing" ? v : "unknown"));
    read.catch(() => undefined); // fx-swallow-ok: a read that lost the race must not surface as an unhandled rejection
    return await Promise.race([read, deadline]);
  } catch {
    // fx-swallow-ok: a failed read is "unknown", which refuses (409 repo_new_unknown)
    return "unknown";
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}
