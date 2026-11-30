import { start } from "workflow/api";
import { machineParkWorkflow, type MachineParkArgs } from "../workflows/machinePark";
import { machineUnparkWorkflow, type MachineUnparkArgs } from "../workflows/machineUnpark";
import { machineServerDeleteWorkflow, machineServerStatusWorkflow, machineServerSweepWorkflow, type MachineDeleteArgs, type MachineServerArgs, type MachineSweepArgs } from "../workflows/machineServers";

/** D#845 MC-7: the two ports that start a Hetzner server's queued jobs. A start that is refused rejects; the callers report it and carry on. */
export const startStatusWorker = (a: MachineServerArgs): Promise<unknown> => start(machineServerStatusWorkflow, [a]);
export const startMachineSweep = (a: MachineSweepArgs): Promise<unknown> => start(machineServerSweepWorkflow, [a]);
/** D#845 MC-12: starts the one run that removes a project and then deletes its server. */
export const startServerDelete = (a: MachineDeleteArgs): Promise<unknown> => start(machineServerDeleteWorkflow, [a]);
/** D#845 MC-6a1: starts the run that parks a server (and each Retry or Cancel starts another to walk the same row). */
export const startPark = (a: MachineParkArgs): Promise<unknown> => start(machineParkWorkflow, [a]);
/** D#845 MC-6b1: starts the run that starts a parked server again (each Retry or Cancel starts another to walk the same row). */
export const startUnpark = (a: MachineUnparkArgs): Promise<unknown> => start(machineUnparkWorkflow, [a]);
