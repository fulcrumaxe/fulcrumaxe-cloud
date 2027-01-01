/**
 * The mechanical control on the Spec's file list for cloud sandbox builds. A sandbox's push is not held to the list (only a run on a
 * person's own runner is, at `done`), so a change that leaves the list needs the security reviewer's pass, and a change that leaves it in
 * one of the protected places below also waits for a person to merge it.
 *
 * Everything here is computed by the platform from two things the building agent cannot write: the pull request's file list as GitHub
 * reports it (three dots from the merge base, so what only the base branch changed is not in it) and the stored Spec version's
 * `acceptance_files`. The driver and the merge gate both use it, so they cannot disagree.
 */

import { parseAcceptanceScope, pathInScope } from "@fx/core/src/specs/acceptanceScope.js";
import type { GitHubHttp } from "../build/githubMergePort.js";
import type { ChangedFile } from "./securityTrigger.js";

export interface OutsideSpecList {
  /** False: the Spec has no list, or one that cannot be read. Nothing can then be shown to be inside it, so every path is outside. */
  listed: boolean;
  /** Every changed path outside the list, in order and once each. A rename counts under both names; a deletion counts. */
  paths: string[];
}

export function outsideSpecList(files: readonly ChangedFile[], acceptanceFiles: unknown): OutsideSpecList {
  const scope = parseAcceptanceScope(acceptanceFiles);
  const out = new Set<string>();
  // An instruction file is in the list only when an entry names it: a directory or a `*` entry does not reach it.
  const listed = (path: string): boolean => (isInstructionFile(path) ? scope.kind === "known" && scope.entries.includes(path) : pathInScope(scope, path));
  for (const f of files) {
    for (const path of [f.path, f.previousPath]) if (typeof path === "string" && !listed(path)) out.add(path);
  }
  return { listed: scope.kind === "known", paths: [...out] };
}

/**
 * Places where a builder's reason is not enough: CI, the rules that decide who reviews and what merges, the code of this control, the rules
 * that decide what a run may change, the spend and limit rules, database migrations, the GitHub client and the repository's scripts.
 * An unlisted change there waits for a person. A listed one was approved with the Spec and is not held, but always needs the security reviewer.
 */
const PROTECTED_PREFIXES = [
  "packages/pipeline/src/review/",
  "packages/pipeline/src/build/",
  "packages/pipeline/src/mergeQueue/",
  "packages/spend/src/",
  "packages/billing/src/",
  "packages/trust/src/",
  "packages/core/src/run-limits/",
  "packages/core/src/autonomy/",
  "packages/db/migrations/",
  "packages/db/src/",
  "packages/core/src/tenancy/",
  "packages/runner-cloud/src/",
  "apps/web/lib/github/",
  "packages/github/src/",
  "scripts/",
] as const;

// Every file the control's own code imports is protected (a test reads those imports and fails when one is not).
const PROTECTED_FILES: ReadonlySet<string> = new Set([
  "apps/web/lib/advanceReview.ts",
  "apps/web/lib/advanceReviewSteps.ts",
  "apps/web/lib/advanceSteps.ts",
  "apps/web/lib/planeMerge.ts",
  "packages/api/src/routes/run-actions.ts",
  "packages/pipeline/src/index.ts",
  "packages/pipeline/src/prompt/fileScope.ts",
  "packages/core/src/pendingWork.ts",
  "packages/core/src/repos/planePushRecord.ts",
  "packages/core/src/requiredChecks.ts",
  "packages/core/src/runActions/depsCause.ts",
  "packages/core/src/runActions/retryKind.ts",
  "packages/core/src/specs/acceptanceScope.ts",
  "packages/core/src/specs/derivedFileRules.ts",
  "packages/core/src/work-items/driverEvents.ts",
  "packages/core/src/work-items/heldStarts.ts",
  "packages/core/src/work-items/personObjection.ts",
  "packages/core/src/work-items/restackHold.ts",
  "packages/core/src/work-items/specApproval.ts",
  "packages/core/src/work-items/startBlock.ts",
  "packages/core/src/work-items/queueIntent.ts",
  "packages/core/src/work-items/queueRemovalHold.ts",
  "packages/core/src/work-items/stackParentPull.ts",
  "packages/core/src/work-items/privateNeeds.ts",
  // Where a continued review is decided to be unfinished, and where its note is read and handed on.
  "packages/core/src/work-items/reviewNote.ts",
  "packages/core/src/work-items/reviewNoteChain.ts",
  // Where the tester's list of behaviours is read and its gaps decided.
  "packages/core/src/work-items/behaviourList.ts",
  // Where a planned part's claims are judged and the hold for what it leaves to another part is decided.
  "packages/core/src/work-items/partContext.ts",
  "packages/runner/src/runStatusWriter.ts",
  "packages/worker/src/continuation.ts",
  "packages/pipeline/src/build/continuation.ts",
  // These two decide what the list is: one validates it as the Spec is written, one stores it.
  "packages/discussions/src/specs.ts",
  "packages/pipeline/src/plan/spec.ts",
  "packages/gh-policy/src/index.ts",
  "packages/runner/src/index.ts",
  "packages/runner-protocol/src/index.ts",
  "packages/runner-protocol/src/acceptanceScope.ts",
  "packages/runner-protocol/src/derivedFiles.ts",
  "packages/runner-protocol/src/overlayPaths.ts",
  "packages/telemetry/src/index.ts",
  "packages/worker/src/index.ts",
]);

export const isProtectedPath = (path: string): boolean =>
  // `.github` runs CI.
  path.toLowerCase().split("/").includes(".github") || isInstructionFile(path) || PROTECTED_FILES.has(path) || PROTECTED_PREFIXES.some((p) => path.startsWith(p));

/** What an agent may read as its own instructions: anything under `.claude`, and `CLAUDE.md` or `AGENTS.md`, in any folder. */
function isInstructionFile(path: string): boolean {
  const parts = path.toLowerCase().split("/");
  return parts.includes(".claude") || ["claude.md", "claude.local.md", "agents.md"].includes(parts.at(-1)!);
}

/** Whether the change touches a protected place at all, listed or not; a rename counts under both names. */
export const touchesProtectedPath = (files: readonly ChangedFile[]): boolean =>
  files.some((f) => isProtectedPath(f.path) || (typeof f.previousPath === "string" && isProtectedPath(f.previousPath)));

/** One file outside the list, with the builder's own reason for it (from a commit message), or null. The reason is a claim: nothing reads it but a reviewer. */
export interface OutsideFile {
  path: string;
  reason: string | null;
}

const REASON_LINE = /^\s*Outside the Spec's list:\s*`?([^\s`]+?)`?:\s+(.+)$/;
const MAX_REASON_CHARS = 300;
const MAX_OUTSIDE_FILES = 200;

/**
 * Pairs each path with the reason the pull request's commit messages give for it (the last one wins). Best effort: a list that cannot be read
 * leaves every reason null. That changes no requirement, only what a reviewer is shown.
 */
export async function withBuilderReasons(http: GitHubHttp, repo: { owner: string; name: string; pr: number }, paths: readonly string[]): Promise<OutsideFile[]> {
  const reasons = new Map<string, string>();
  try {
    for (let page = 1; page <= 3; page++) {
      const res = await http.request({ method: "GET", path: `/repos/${repo.owner}/${repo.name}/pulls/${repo.pr}/commits`, query: { per_page: 100, page } });
      if (res.status !== 200 || !Array.isArray(res.body)) break;
      for (const c of res.body as Array<{ commit?: { message?: unknown } } | null>) {
        const message = c?.commit?.message;
        if (typeof message !== "string") continue;
        for (const line of message.split("\n")) {
          const m = REASON_LINE.exec(line);
          if (m) reasons.set(m[1]!, m[2]!.trim().slice(0, MAX_REASON_CHARS));
        }
      }
      if (res.body.length < 100) break;
    }
  } catch {
    // fx-swallow-ok: the reasons only decorate the reviewers' prompt; the requirement is already decided from the file list
  }
  return paths.slice(0, MAX_OUTSIDE_FILES).map((path) => ({ path, reason: reasons.get(path) ?? null }));
}
