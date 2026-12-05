import type { Pool } from "pg";
import { assertSurfaceOn } from "@fx/features/src/surfaceGuard.js";
import type { AdvanceStartArgs } from "./advance.js";

/**
 * D#893: the workflow start of the stage driver is a start point. Wrapped once around the injected starter, so every caller (approval, stage resume,
 * continue, gate re-ask, decision resume) is covered. The check comes before the workflow service is called: a refusal starts nothing and throws
 * `SurfaceOffError` (code `surface_off`) after one logged skip. Steps of a workflow that is already running are never checked.
 */
export function guardStartAdvance(pool: Pool, start: (args: AdvanceStartArgs) => Promise<void>): (args: AdvanceStartArgs) => Promise<void> {
  return async (args) => {
    await assertSurfaceOn(pool, args.accountId, "pipeline", "workflow_start");
    await start(args);
  };
}
