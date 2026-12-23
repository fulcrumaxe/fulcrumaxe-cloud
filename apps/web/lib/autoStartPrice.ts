import { CHILD_BUILD_SUPPORTED, FOLLOW_UP_CHILD_START_SUPPORTED, childLaunchRoom, firstRunReservationUsd } from "@fx/pipeline";
import { operatorMode, type CreateWorkerOptions } from "@fx/worker";

/**
 * D#483 S5-b1a-2: the one price the auto-start gate asks of the pipeline, handed to the worker (which cannot import @fx/pipeline). It lives here, not in
 * lib/worker.ts, because that file may not mention anything money-shaped (packages/pipeline/test/runActions.test.ts).
 *
 * D#483 S5-b2c-1: the planned PR child launch's two outside pieces. `buildSupported` is the pipeline's code constant (the pairing guard: nothing starts until the
 * build can build a child). `room` is the parent's envelope room for what the child's first run will reserve, decided under the envelope's lock.
 */
export const autoStartOptions: NonNullable<CreateWorkerOptions["autoStart"]> = {
  firstRunUsd: (client, input) => firstRunReservationUsd(client, input),
  /** D#483 S5-b2d-2a: the follow-up child producer's flag (false until the launch exists). */
  followUp: { childStartSupported: FOLLOW_UP_CHILD_START_SUPPORTED },
  child: {
    buildSupported: CHILD_BUILD_SUPPORTED,
    room: (client, input) => childLaunchRoom(client, { ...input, operator: operatorMode(process.env, input.accountId).active }),
  },
};
