import type { Pool } from "pg";
import type { Target } from "@fx/features/src/surfaceClassification.js";
import { surfaceFlags } from "@fx/features/src/surfaceRead.js";
import { surfaceGateDeps } from "../surfaceGate.js";
import { OP_TABLE } from "./ops.js";

/**
 * FA-06.4 (b): an app scope is offered to the owner only while at least one of its ops can run. A scope whose ops all sit on a surface that is off for the account
 * (the pipeline scopes with the pipeline off) is hidden: left out of the apps listing and refused on install and approve, so a stale screen cannot grant it. A scope no
 * op uses (`usage:read`) is never hidden here. `always` and `engine` are never off, the same rule `requireSurface` applies.
 */
export async function hiddenAppScopes(pool: Pool, accountId: string): Promise<ReadonlySet<string>> {
  const surfacesOf = new Map<string, Set<Target>>();
  for (const row of OP_TABLE) {
    const set = surfacesOf.get(row.scope) ?? new Set<Target>();
    set.add(row.surface);
    surfacesOf.set(row.scope, set);
  }
  const flags = surfaceFlags(await surfaceGateDeps.read(pool, accountId));
  const reachable = (t: Target): boolean => t === "always" || t === "engine" || flags[t] === true;
  return new Set([...surfacesOf].filter(([, s]) => ![...s].some(reachable)).map(([scope]) => scope));
}
