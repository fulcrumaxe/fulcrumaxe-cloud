import { NextRequest, NextResponse } from "next/server";
import { runGatedTick } from "@fx/core/src/pendingWork";
import { registeredStages } from "@fx/pipeline";
import type { ParkedStageEntryInput } from "@fx/worker";
import type { StageResumeSweepWorker } from "../../../../lib/worker";
import { STAGE_RESUME_KICK_HEADER, stageResumeKickKey, verifyStageResumeKick } from "@fx/webhooks";
import { cronAuthorized } from "../../../../lib/cronAuth";
import { SURFACE_OFF_SKIP } from "../../../../lib/surfaces/cronSurface";

/**
 * D#483 S5-k1b: the parked-stage sweep. A start that a spending limit denied waits inside its workflow for four hours and then the workflow ends
 * `<stage>_paused:<pause>`; this cron (every 15 minutes) is what starts it again, with no person, once the limit allows it. Raising the budget or a cap, or the
 * month turning, is picked up by the next pass.
 *
 * Same auth as ../run-action-sweep/handler.ts: `Authorization: Bearer <CRON_SECRET>`, an unset secret fails closed, nothing in the request names a tenant.
 * No new setting. The tick is behind the pending-work marker (D#454 H3c): the worker sets it when it records a limit pause and the pass rewrites it
 * (to the next pass) while any item is still parked, so an idle platform opens no connection here.
 *
 * `registry` is the pipeline's stage registry (what is parked where, which seat's limits a restart meets, how runs are keyed); the worker runs it. The reply
 * carries counts only.
 */

export interface StageResumeSweepHandlerDeps {
  cronSecret: string;
  /** Called only after the request is authenticated and the tick has decided to connect. Null while not configured. */
  getWorker(): Promise<StageResumeSweepWorker | null>;
  /** The stages this sweep resumes. Defaults to the pipeline's registry; a test hands its own. */
  registry?: readonly ParkedStageEntryInput[];
  /** D#893: false while the cloud-only surface this sweep works for is off everywhere (lib/surfaces/cronSurface.ts); the tick is then a counted skip. Absent: not gated (a unit test). The route passes the real check. */
  surfaceActive?(): Promise<boolean>;
  log(line: string): void;
  now?(): number;
}

/** One gated tick of the sweep. `force` is the signed kick: it connects whatever the marker says. Null when the tick ended at the gate. */
async function gatedTick(deps: StageResumeSweepHandlerDeps, force: boolean) {
  return runGatedTick(
    "stage-resume-sweep",
    async () => {
      const worker = await deps.getWorker();
      if (worker === null) {
        deps.log("stage resume sweep: worker not configured");
        return { result: { configured: false }, workFound: false, nextDueAt: null };
      }
      const { nextDueAt, ...counts } = await worker.sweepParkedStages(deps.registry ?? registeredStages());
      return { result: { configured: true, ...counts }, workFound: counts.listed > 0, nextDueAt };
    },
    deps.log,
    deps.now,
    { force },
  );
}

export async function stageResumeSweepHandler(req: NextRequest, deps: StageResumeSweepHandlerDeps): Promise<NextResponse> {
  if (!cronAuthorized("/api/cron/stage-resume-sweep", req.headers.get("authorization"), deps.cronSecret)) {
    return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  }
  if (deps.surfaceActive && !(await deps.surfaceActive())) {
    deps.log("cron.surface_skip stage-resume-sweep");
    return NextResponse.json(SURFACE_OFF_SKIP, { status: 200 });
  }
  const ran = await gatedTick(deps, false);
  if (ran === null) return NextResponse.json({ skipped: true, reason: "no_pending_work" }, { status: 200 });
  return NextResponse.json(ran.result, { status: 200 });
}

export interface StageResumeSweepKickDeps extends StageResumeSweepHandlerDeps {
  /** Runs the work after the response (Next's `after`). */
  schedule(work: Promise<unknown>): void;
  nowSeconds?: () => number;
}

let kickInFlight = false;

/**
 * The signed kick (packages/webhooks stageResumeKick.ts), sent right after something a parked item waited for changed (a build slot freed, the Spec-build dial
 * set to act, a new deployment). The signature is the only authentication: anything else is a bare 401 and touches nothing, and the worker is built only after it
 * verified. A valid kick answers 202 at once and runs one pass after the response, skipping the marker gate because the kick is the signal. At most one kicked pass
 * runs per process at a time; the sweep takes its own locks per item, so two passes never start the same one twice. The cron and its backstop stay as the fallback.
 */
export async function stageResumeSweepKickHandler(req: Request, deps: StageResumeSweepKickDeps): Promise<Response> {
  const body = await req.text();
  const nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  if (!verifyStageResumeKick(req.headers.get(STAGE_RESUME_KICK_HEADER), body, stageResumeKickKey(deps.cronSecret), nowSeconds())) {
    return new Response(null, { status: 401 });
  }
  if (deps.surfaceActive && !(await deps.surfaceActive())) {
    deps.log("cron.surface_skip stage-resume-sweep");
    return new Response(null, { status: 202 });
  }
  if (!kickInFlight) {
    kickInFlight = true;
    deps.schedule(
      gatedTick(deps, true)
        .catch((err: unknown) => deps.log(`stage resume sweep: kicked pass failed (${err instanceof Error ? err.name : "error"})`))
        .finally(() => {
          kickInFlight = false;
        }),
    );
  }
  return new Response(null, { status: 202 });
}
