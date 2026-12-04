import { NextResponse } from "next/server";
import type { SurfaceKey } from "@fx/features/src/surfaces";
import { readSurfaceFlags } from "../surfacesHealth";

/**
 * D#893 PR-5b: the surface gate of the `apps/web` routes that nobody signs in to (a landing page, the partner branding). It asks the ENVIRONMENT level only (no account's
 * override), which reads the catalogue defaults for the deploy environment when the stored state cannot be read: engine only in production, never "all on". A flag read that
 * throws is a thrown error, never an "on".
 *
 * The routes that serve a signed-in person (assistant, run handoff, plan import) are NOT gated here: their surface check is in the `/api/v1` dispatcher itself, after it has resolved
 * the principal (`packages/api/src/surfaceGate.ts`, keyed by the operation map in `routeSurfaces.ts`), so there is one credential decision and no second cookie parser in front of it.
 *
 * It answers the one fixed body the runner routes use: it names no surface, so it tells a caller nothing about what exists. `gateDeps` is the seam the tests replace.
 */
export const SURFACE_OFF_MESSAGE = "This feature is not part of your workspace yet.";

export const surfaceOffResponse = (): NextResponse => NextResponse.json({ error: { code: "surface_off", message: SURFACE_OFF_MESSAGE } }, { status: 404, headers: { "cache-control": "no-store" } });

export const gateDeps: { flags: typeof readSurfaceFlags } = { flags: readSurfaceFlags };

export async function refuseEnvWithoutSurface(options: { surface: SurfaceKey }): Promise<NextResponse | null> {
  return (await gateDeps.flags())[options.surface] === true ? null : surfaceOffResponse();
}
