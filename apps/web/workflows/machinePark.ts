import { sleep } from "workflow";
import { appUserPool } from "@fx/api/src/sse/pools.js";
import { advancePark, giveUpPark, type Look } from "@fx/api/src/machines/park.js";
import { runnerDeps } from "../lib/runnerRoutes";
import { wireMachineServerPorts } from "../lib/machineServerPorts";

/**
 * D#845 MC-6a1: the queued job that parks a managed server. One look at the job is one step (`advancePark`); between looks the Workflow sleeps for the time the look asked for, so nothing polls on a schedule and a worker that
 * is killed resumes at the step the row names. The loop ends at the first look that finishes the job, fails it (it then waits for Retry or Cancel, each of which starts a new run) or finds none. Arguments are plain ids (the job id binds the run to its own job).
 */
export interface MachineParkArgs { accountId: string; userId: string; serverId: string; jobId: string }

export async function advanceParkStep(a: MachineParkArgs): Promise<Look> {
  "use step";
  wireMachineServerPorts();
  return advancePark({ pool: appUserPool(), principal: { accountId: a.accountId, userId: a.userId } }, runnerDeps(), a.serverId, a.jobId);
}

/** The run is giving up: the job is written as failed (`park_timed_out`), so the row ends where Retry or Cancel can act, never `parking` with no run behind it. */
export async function giveUpParkStep(a: MachineParkArgs): Promise<void> {
  "use step";
  wireMachineServerPorts();
  await giveUpPark({ pool: appUserPool(), principal: { accountId: a.accountId, userId: a.userId } }, a.serverId, a.jobId);
}

export async function machineParkWorkflow(args: MachineParkArgs): Promise<string> {
  "use workflow";
  // The longest waits sum to well under two hours at ten seconds a look; the bound is a backstop for a row that never changes.
  for (let i = 0; i < 1500; i++) {
    const look = await advanceParkStep(args);
    if (look.final) return look.step;
    if (look.delaySeconds > 0) await sleep(look.delaySeconds * 1000);
  }
  await giveUpParkStep(args);
  return "gave_up";
}
