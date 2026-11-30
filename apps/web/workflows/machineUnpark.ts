import { sleep } from "workflow";
import { appUserPool } from "@fx/api/src/sse/pools.js";
import { advanceUnpark, giveUpUnpark, type Look } from "@fx/api/src/machines/unpark.js";
import { runnerDeps } from "../lib/runnerRoutes";
import { wireMachineServerPorts } from "../lib/machineServerPorts";

/**
 * D#845 MC-6b1: the queued job that starts a parked server again: one look (`advanceUnpark`) per step, a sleep between looks for the time the look asks, and an end at the first look that finishes the job, fails it (it then waits for Retry or Cancel,
 * each of which starts a new run) or finds none. Arguments are plain ids; the job id binds the run to its own job.
 */
export interface MachineUnparkArgs { accountId: string; userId: string; serverId: string; jobId: string }

export async function advanceUnparkStep(a: MachineUnparkArgs): Promise<Look> {
  "use step";
  wireMachineServerPorts();
  return advanceUnpark({ pool: appUserPool(), principal: { accountId: a.accountId, userId: a.userId } }, runnerDeps(), a.serverId, a.jobId);
}

/** The run is giving up: the job is written as failed (`unpark_timed_out`), so Retry or Cancel can act, never `starting` with no run behind it. */
export async function giveUpUnparkStep(a: MachineUnparkArgs): Promise<void> {
  "use step";
  wireMachineServerPorts();
  await giveUpUnpark({ pool: appUserPool(), principal: { accountId: a.accountId, userId: a.userId } }, a.serverId, a.jobId);
}

export async function machineUnparkWorkflow(args: MachineUnparkArgs): Promise<string> {
  "use workflow";
  // The waits sum to well under two hours at ten seconds a look; the bound is a backstop.
  for (let i = 0; i < 1500; i++) {
    const look = await advanceUnparkStep(args);
    if (look.final) return look.step;
    if (look.delaySeconds > 0) await sleep(look.delaySeconds * 1000);
  }
  await giveUpUnparkStep(args);
  return "gave_up";
}
