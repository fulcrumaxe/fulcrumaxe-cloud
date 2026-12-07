import { z } from "zod";
import { getRepo, assertRepoIdShape } from "@fx/core/src/repos/read.js";
import { PREFLIGHT_CHECK_IDS, runRepoPreflight, type PreflightGithub } from "@fx/core/src/repos/repoPreflight.js";
import { ApiError } from "../errors.js";
import type { RouteEntry } from "../registry.js";
import { SESSION_LIMITS } from "../ratelimit/session.js";

/**
 * D#893 GAP-PREFLIGHT-G8: `POST /api/v1/repos/{id}/preflight`. Asks GitHub, now, whether the repository's settings would stop the engine (squash merge, Discussions, branch rules that need an approving review
 * or named status checks) and answers each check as `ok`, `fix` or `unknown` with a plain sentence and a link. Nothing is stored and nothing is written to GitHub; it runs on a click and on "Check again".
 *
 * Whose repo: the session account's own connected repo, found through the tenant-scoped read (another account's id, or a malformed one, is a 404). Whose token: the GitHub App's existing installation token for that
 * repo (the `read` client, Metadata read), never a person's token and never Administration read, so classic branch protection usually answers 403 and reads as `unknown`.
 */

/** The part of the production installation client this route needs (its `read` kind holds nothing to release): one GET at a time, the repo's path prefix included in `path`. Set by the app (the `/api/v1` catch-all). */
export interface PreflightHttp {
  request(req: { method: "GET"; path: string }): Promise<{ status: number; body: unknown }>;
}
export const repoPreflightDeps: { open: ((target: { repoId: string; owner: string; name: string }) => Promise<PreflightHttp>) | null } = { open: null };

const idParams = z.object({ id: z.string() });
const responseSchema = z.object({
  checks: z.array(
    z.object({
      id: z.enum(PREFLIGHT_CHECK_IDS),
      status: z.enum(["ok", "fix", "unknown"]),
      message: z.string(),
      link: z.string(),
    }),
  ),
});

const reasonOf = (e: unknown): unknown => (typeof e === "object" && e !== null ? (e as { reason?: unknown }).reason : undefined);
const nameOf = (e: unknown): unknown => (typeof e === "object" && e !== null ? (e as { name?: unknown }).name : undefined);

export const repoPreflightRoutes: RouteEntry[] = [
  {
    method: "POST", path: "/api/v1/repos/{id}/preflight", operationId: "runRepoPreflight",
    sessionLimit: SESSION_LIMITS.repoPreflight,
    summary: "Check the repository's GitHub settings against what the engine needs",
    description:
      "Session only, any member of the account. Reads the repository's settings from GitHub now, through the GitHub App's installation: whether squash merging and Discussions are on, and whether a rule on the default branch (a ruleset, or classic branch protection) requires approving reviews or named status checks, which would stop the engine from merging its own reviewed pull requests. Each check is `ok`, `fix` (the sentence says what to change) or `unknown` (GitHub did not tell the App, for example classic branch protection, which only an admin can read: open the link to confirm). Nothing is stored or changed on GitHub. Safe to repeat.",
    extraResponses: {
      "409": "`no_installation`: the GitHub App is not installed on this repository, so nothing can be read.",
      "503": "`github_app_not_configured` (the App is not configured on this deployment) or `github_unavailable` (GitHub could not be reached; try again).",
    },
    principals: ["session"], minRole: "member", idempotency: "never", rateClass: "write",
    paramsSchema: idParams, responseSchema,
    async handler(ctx, input) {
      const repoId = input.params.id!;
      assertRepoIdShape(repoId);
      // The repo must be the caller's own account's (the read is tenant-scoped: another account's id is a 404).
      const found = await getRepo(ctx, repoId);
      const open = repoPreflightDeps.open;
      if (open === null) throw new ApiError(503, "github_app_not_configured", "the GitHub App is not configured");
      if (found.installState !== "installed") throw new ApiError(409, "no_installation", "the GitHub App is not installed on this repository");
      const slash = found.fullName?.indexOf("/") ?? -1;
      if (found.fullName === null || slash < 1) throw new ApiError(503, "github_unavailable", "the repository's GitHub name is not known yet; try again");
      const repo = { owner: found.fullName.slice(0, slash), name: found.fullName.slice(slash + 1) };

      let http: PreflightHttp;
      try {
        http = await open({ repoId, ...repo });
      } catch (e) {
        // The installation client's own words are never passed on: a missing installation and a missing App have fixed answers, everything else is "try again".
        if (reasonOf(e) === "no_installation") throw new ApiError(409, "no_installation", "the GitHub App is not installed on this repository");
        if (nameOf(e) === "AppCredentialsError") throw new ApiError(503, "github_app_not_configured", "the GitHub App is not configured");
        throw new ApiError(503, "github_unavailable", "GitHub could not be reached; try again");
      }
      const github: PreflightGithub = { get: (r, path) => http.request({ method: "GET", path: `/repos/${r.owner}/${r.name}${path}` }) };
      try {
        return { checks: await runRepoPreflight(github, repo) };
      } catch {
        // fx-swallow-ok: a transport failure is one fixed "try again"; GitHub's own text is not passed on
        throw new ApiError(503, "github_unavailable", "GitHub could not be reached; try again");
      }
    },
  },
];
