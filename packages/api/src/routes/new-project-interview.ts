import { z } from "zod";
import { InterviewValidationError, startSession } from "@fx/interview";
import { withTenant } from "@fx/db/src/withTenant.js";
import { RunnerHttpError, placeProjectRoute, type RunnerCloudDeps } from "@fx/runner-cloud";
import { ApiError } from "../errors.js";
import type { RouteContext, RouteEntry } from "../registry.js";
import { engineSettingsDeps } from "./engine.js";
import { handoffRouteDeps } from "./run-handoff.js";
import { guarded, idParams, sessionSchema, toJson, withManifests } from "./interview-sessions.js";

/**
 * D#291 FU-383: a New Project interview that lands in plan review. One decision on the server: this repo's state, read from rows, says whether Start creates the new
 * project's setup (the existing confirm, kind `new`), reuses the setup that is waiting at plan, or refuses in words. Each rule below is its own small branch.
 */

const body = z.object({ manifest_id: z.string().max(64), manifest_version: z.string().max(64) }).strict();
const answer = z.object({ setup_id: z.string().uuid(), session: sessionSchema });

export interface Facts {
  repoName: string | null;
  /** The repo's oldest live setup, with the statuses of its drafts. */
  live: { id: string; kind: string; phase: string; drafts: string[] } | null;
  /** The repo has a finished setup, or sits on a machine. */
  settled: boolean;
  /** The repo sits on a machine (a placement row), whatever its setup says. Tells "placed" from "finished" so each gets its own words. */
  placed: boolean;
  /** The account's newest live setup, whatever repo it belongs to. */
  newest: { id: string; name: string | null; phase?: string } | null;
}
export type Verdict = { act: "create" } | { act: "reuse"; setupId: string } | { act: "refuse"; code: string; message: string; data?: Record<string, unknown> };

const no = (code: string, message: string, data?: Record<string, unknown>): Verdict => ({ act: "refuse", code, message, ...(data ? { data } : {}) });

/** The cases of the Spec, in order. Pure: everything it needs is in `f`. */
export function classify(f: Facts): Verdict {
  // One project at a time (a rule of its own: Onboarding shows only the newest live setup).
  const another = (): Verdict | null => (f.newest && f.newest.id !== f.live?.id ? no("another_setup_live", f.newest.phase === "finish" ? `${f.newest.name ?? "The other project"} is still finishing. Open Onboarding to retry it, or remove it in Repos.` : `Onboarding handles one project at a time. Finish or remove ${f.newest.name ?? "the other project"} first.`, { repo: f.newest.name }) : null);
  const s = f.live;
  const notNew = (): Verdict => (f.placed ? no("project_placed", PLACED) : no("project_not_new", NOT_NEW));
  if (!s) return f.settled ? notNew() : another() ?? { act: "create" };
  if (s.kind !== "new") return notNew();
  if (s.phase !== "plan" && s.phase !== "survey") return no("setup_past_plan", "This project has already moved past the plan step.", { setup_id: s.id });
  if (s.drafts.includes("approved")) return no("setup_past_plan", "This project has already moved past the plan step.", { setup_id: s.id });
  if (s.drafts.includes("draft")) return no("plan_has_draft", "This project already has a plan draft. Open the plan review to edit it, or choose Start over there.", { setup_id: s.id });
  return another() ?? { act: "reuse", setupId: s.id };
}
// FU-478: a repo placed on a machine (for instance by "Use this machine for another project") says so, and how to start it as new, instead of "already set up".
const PLACED = "This repository is already placed on a machine as a project, so it can't be started as a new one. To start it as new, remove it in Repos first, then start again.";
const NOT_NEW = "This repository is already set up as a project, so it can't be started as a new one. Choose a repository you haven't set up.";

async function readFacts(ctx: RouteContext, repoId: string): Promise<Facts> {
  const { accountId, userId } = ctx.principal;
  return withTenant(ctx.pool, accountId, userId, async (c) => {
    const repo = (await c.query<{ gh_owner: string | null; gh_name: string | null }>("SELECT gh_owner, gh_name FROM repos WHERE account_id = $1 AND id = $2", [accountId, repoId])).rows[0];
    if (!repo) throw new ApiError(404, "not_found", "No such repository.");
    // The placement is read BEFORE the setups. Each statement here sees its own snapshot (read committed), and a confirm commits its setup and its placement together: reading the
    // setups first could miss a setup that a racing Start commits and then see its placement, which refused the loser as `project_placed` instead of `interview_exists`. In this order a
    // placement that is seen always has its setup seen too.
    const placed = (await c.query("SELECT 1 FROM project_placements WHERE account_id = $1 AND repo_id = $2", [accountId, repoId])).rowCount ?? 0;
    const { rows } = await c.query<{ id: string; repo_id: string; kind: string; phase: string; gh_owner: string | null; gh_name: string | null }>(
      "SELECT s.id, s.repo_id, s.kind, s.phase, r.gh_owner, r.gh_name FROM project_setups s LEFT JOIN repos r ON r.account_id = s.account_id AND r.id = s.repo_id WHERE s.account_id = $1 AND s.phase <> 'removed' ORDER BY s.created_at DESC",
      [accountId],
    );
    const name = (r: { gh_owner: string | null; gh_name: string | null }): string | null => (r.gh_owner && r.gh_name ? `${r.gh_owner}/${r.gh_name}` : null);
    const live = rows.filter((r) => r.phase !== "done");
    const mine = live.filter((r) => r.repo_id === repoId).at(-1);
    const drafts = mine ? (await c.query<{ status: string }>("SELECT status FROM project_drafts WHERE account_id = $1 AND setup_id = $2", [accountId, mine.id])).rows.map((d) => d.status) : [];
    return {
      repoName: name(repo),
      live: mine ? { id: mine.id, kind: mine.kind, phase: mine.phase, drafts } : null,
      placed: placed > 0,
      settled: placed > 0 || rows.some((r) => r.repo_id === repoId && r.phase === "done"),
      newest: live[0] ? { id: live[0].id, name: name(live[0]), phase: live[0].phase } : null,
    };
  });
}

const refusal = (v: Extract<Verdict, { act: "refuse" }>): ApiError => new ApiError(409, v.code, v.message, undefined, v.data);

/** The confirm speaks `RunnerHttpError`; this dispatcher speaks `ApiError`. A refusal's closed `reason` rides in `details`. */
async function confirm(ctx: RouteContext, repoId: string): Promise<void> {
  const deps: RunnerCloudDeps = { appUserPool: ctx.pool, origin: "", failRunnerLeases: null, repoVisibility: engineSettingsDeps.getVisibility?.(), repoIsNew: engineSettingsDeps.getIsNew?.(), wakeKey: handoffRouteDeps.wakeKey };
  try {
    await placeProjectRoute(deps, { accountId: ctx.principal.accountId, userId: ctx.principal.userId }, repoId, { kind: "new" });
  } catch (e) {
    if (!(e instanceof RunnerHttpError)) throw e;
    const reason = e.extra.reason;
    throw new ApiError(e.status, e.code, e.message, typeof reason === "string" ? [{ path: "reason", code: reason }] : undefined, Object.keys(e.extra).length ? { ...e.extra } : undefined);
  }
}

export const newProjectInterviewRoutes: RouteEntry[] = [
  {
    method: "POST",
    path: "/api/v1/repos/{id}/new-project-interview",
    operationId: "startNewProjectInterview",
    summary: "Start an interview for a new project",
    description:
      "Session only, owner or admin. Reads the repository's state and does exactly one thing: starts the project as new (the project confirm, kind `new`) and an interview linked to its setup, or starts an interview for the new project's setup that is waiting at the plan step, or refuses before anything is written. " +
      "409 `plan_has_draft`, `setup_past_plan`, `project_not_new`, `project_placed` (the repo already sits on a machine; remove it in Repos to start it as new) or `another_setup_live`; 409 `interview_exists` carries the live interview's `session_id`; the confirm's own refusals pass through (`no_eligible_machine`, `machine_not_eligible`, `engine_quantity` as 402, `repo_visibility_unknown`, `account_not_active`). " +
      "503 `interview_unconfigured` when this deployment has no template bundle (checked before anything is written).",
    minRole: "member",
    idempotency: "never",
    rateClass: "write",
    extraResponses: { "402": "`engine_quantity`: every engine of the plan is in use.", "404": "No such repository in this account.", "409": "A refusal named in the description.", "422": "The interview named is not offered.", "503": "`interview_unconfigured`." },
    paramsSchema: idParams,
    bodySchema: body,
    responseSchema: answer,
    successStatus: 201,
    async handler(ctx, input) {
      const b = input.body as z.infer<typeof body>;
      const repoId = input.params.id!.toLowerCase();
      // Only an owner or admin confirms a project, so only they start one (the members' switch does not reach this route).
      if (ctx.principal.role !== "owner" && ctx.principal.role !== "admin") throw new ApiError(403, "forbidden", "Ask an owner or admin to start a new project.");
      return guarded(async () => {
        // Before any write: the template bundle exists, and offers this interview.
        if (!withManifests(ctx).manifests(b.manifest_id, b.manifest_version)) throw new InterviewValidationError("unknown_manifest");
        let facts = await readFacts(ctx, repoId);
        let v = classify(facts);
        if (v.act === "create") {
          try {
            await confirm(ctx, repoId);
          } catch (e) {
            // A second Start won the race to make the setup: carry on as a reuse of theirs.
            if (!(e instanceof ApiError && e.code === "setup_exists")) throw e;
          }
          facts = await readFacts(ctx, repoId);
          // What the re-read finds is judged like any setup: a row that is past plan, or another repo's, is refused, never reused.
          v = facts.live ? classify(facts) : v;
          if (v.act === "create") throw new ApiError(409, "setup_exists", "This repository is already being set up.");
        }
        if (v.act === "refuse") throw refusal(v);
        const session = await startSession(withManifests(ctx), { manifestId: b.manifest_id, manifestVersion: b.manifest_version, repoId, setupId: v.setupId });
        return { setup_id: v.setupId, session: toJson(session) };
      });
    },
  },
];
