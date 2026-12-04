import type { NextResponse } from "next/server";
import { brandingResponse } from "../../../lib/brandingResponse";
import { readSurfaceFlags } from "../../../lib/surfacesHealth";

/**
 * D#37 Correction C19d, task WS-B1 criterion 1: the six keys the shell
 * actually reads (script.js's window.brandingData / boot.js's
 * fetchBranding()), not the "name"/"shortName" pair this route used to
 * return. Anonymous, no version/env/host/account data -- see
 * api/mode/route.ts's fuller comment. Boot runs before sign-in, so this
 * route stays anonymous.
 *
 * D#893: the product name follows the product profile, so this route is no
 * longer static. It reads the environment-level surfaces (a 30 s memo inside
 * @fx/features, so one indexed query per 30 s per warm instance) and names the
 * product by its Forge name until every surface is on, then by the umbrella name.
 * The names live in packages/design/src/brand.ts; partner host branding is a
 * separate route and still overrides this one.
 */
export const dynamic = "force-dynamic";

export function GET(): Promise<NextResponse> {
  return brandingResponse(readSurfaceFlags);
}
