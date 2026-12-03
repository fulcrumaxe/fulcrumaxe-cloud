import { DESKTOP_APPS } from "@fx/features/src/surfaceClassification";
import { surfaceFlags, type SurfaceSnapshot } from "@fx/features/src/surfaceRead";

/** One Deny decision in the shape the shell's entitlements reader uses (`{type, reason}`). */
export interface SurfaceDenial {
  readonly type: "Deny";
  readonly reason: "surface_off";
  readonly surface: string;
}

/**
 * `app.<id>` -> Deny for every desktop app whose surface is off for this account. Apps classified
 * `always`, and every app of an on surface, get no entry. `engine` is always on, so its apps never
 * appear here. The keys follow the shell's capability name (`app.` + the app id).
 */
export function surfaceAppDenials(snapshot: SurfaceSnapshot): Record<string, SurfaceDenial> {
  const flags = surfaceFlags(snapshot);
  const out: Record<string, SurfaceDenial> = {};
  for (const [appId, classified] of Object.entries(DESKTOP_APPS)) {
    if (classified.surface === "always") continue;
    if (flags[classified.surface] !== true) out[`app.${appId}`] = { type: "Deny", reason: "surface_off", surface: classified.surface };
  }
  return out;
}
