import { NextRequest, NextResponse } from "next/server";
import { runGatedTick } from "@fx/core/src/pendingWork";
import type { VercelEnvSource } from "@fx/core/src/setup-requests/checks";
import type { ParityCompute } from "@fx/core/src/repos/planeParityChecks.js";
import type { TwinParityCompute, TwinWorkPorts } from "@fx/core/src/repos/twinSweep.js";
import type { RepoFileRead } from "@fx/core/src/memory/repoFileSweep.js";
import type { LiveSecretsSource } from "@fx/core/src/memory/index.js";
import type { SetupRequestCheckWorker } from "../../../../lib/worker";
import { cronAuthorized } from "../../../../lib/cronAuth";
import { cronSurfaceOff } from "../../../../lib/surfaces/cronSurface";

/**
 * D#598 P8b: the setup-request check sweep. A request that names an automatic check (is this environment variable set on that project) is
 * looked at once a minute, with no person involved, and the item it holds continues by itself once the check passes. The cron fires every
 * minute and is behind the pending-work marker (D#454 H3c): creating or re-opening a request with a check marks `setup-request-check`
 * pending, a pass that finds anything asks for the next one a minute on, and the first pass that finds nothing clears it. With no marker the
 * tick opens no connection and makes no outbound call; the standard backstop still looks now and then.
 *
 * Same auth as ../handoff-sweep/handler.ts: `Authorization: Bearer <CRON_SECRET>`, an unset secret fails closed, nothing in the request
 * names a tenant. The pass lists across accounts through one definer (migration 0874) and then works one request at a time under its own
 * tenant (packages/core/src/setup-requests/checkSweep.ts). The reply carries counts only.
 */

/** The route's `maxDuration` in milliseconds (route.ts): the whole tick, the setup-request sweep and the parity pass together, has to be over by then. */
export const TICK_BUDGET_MS = 60_000;

export interface SetupRequestCheckHandlerDeps {
  cronSecret: string;
  /** Called only after the request is authenticated and the tick has decided to connect. Null while not configured. */
  getWorker(): Promise<SetupRequestCheckWorker | null>;
  /** Where a provider's variable names come from. Production binds the account's own sealed Vercel token (D#598 P8d-2); an account with none is unavailable. */
  envSource: VercelEnvSource;
  /** D#598 P1d-3: the plane parity check, run in the same sweep for the pairings whose time has come. Absent, no parity check runs. */
  planeParity?: ParityCompute;
  /** D#845 ON-27d4b: the private twins' parity checks and work (seed check, publish, sync), run in the same sweep. Absent, none runs. */
  twin?: { compute: TwinParityCompute; ports: TwinWorkPorts };
  /** D#601 MEM-5b: the repo instruction file import, run in the same sweep for the files whose time has come. Absent, none runs. */
  repoFiles?: { read: RepoFileRead; liveSecrets: LiveSecretsSource };
  /**
   * D#893: false while `pipeline` is off everywhere (lib/surfaces/cronSurface.ts). This sweep is shared: the private twins' parity and work are the engine's and ALWAYS run, while the plane parity
   * pass and the repo instruction import are pipeline's and are left out of a tick when this says false (a counted skip of those two parts, not an error). Absent: not gated (a unit test).
   */
  surfaceActive?(): Promise<boolean>;
  log(line: string): void;
  now?(): number;
}

export async function setupRequestCheckHandler(req: NextRequest, deps: SetupRequestCheckHandlerDeps): Promise<NextResponse> {
  if (!cronAuthorized("/api/cron/setup-request-check", req.headers.get("authorization"), deps.cronSecret)) {
    return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  }
  const deadlineAt = (deps.now ?? Date.now)() + TICK_BUDGET_MS;
  const ran = await runGatedTick(
    "setup-request-check",
    async () => {
      const pipelineOff = await cronSurfaceOff("setup-request-check", deps.surfaceActive, deps.log, " (plane parity, repo files)");
      const planeParity = pipelineOff ? undefined : deps.planeParity;
      const repoFiles = pipelineOff ? undefined : deps.repoFiles;
      const worker = await deps.getWorker();
      if (worker === null) {
        deps.log("setup request check: worker not configured");
        return { result: { configured: false }, workFound: false, nextDueAt: null };
      }
      const { nextDueAt, ...counts } = await worker.sweepSetupRequestChecks({ envSource: deps.envSource, ...(planeParity ? { planeParity } : {}), ...(deps.twin ? { twin: deps.twin } : {}), ...(repoFiles ? { repoFiles } : {}), ...(planeParity || deps.twin || repoFiles ? { deadlineAt } : {}) });
      return { result: { configured: true, ...counts }, workFound: counts.listed > 0, nextDueAt };
    },
    deps.log,
    deps.now,
  );
  if (ran === null) return NextResponse.json({ skipped: true, reason: "no_pending_work" }, { status: 200 });
  return NextResponse.json(ran.result, { status: 200 });
}
