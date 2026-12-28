import type { NextResponse } from "next/server";
import { brandingResponse } from "../../../lib/brandingResponse";

/**
 * D#37 Correction C19d, task WS-B1 criterion 1: the six keys the shell
 * actually reads (script.js's window.brandingData / boot.js's
 * fetchBranding()), not the "name"/"shortName" pair this route used to
 * return. Anonymous, no version/env/host/account data -- see
 * api/mode/route.ts's fuller comment. Boot runs before sign-in, so this
 * route stays anonymous.
 *
 * Dynamic because the support address comes from the environment. The name lives in packages/design/src/brand.ts;
 * partner host branding is a separate route and still overrides this one.
 */
export const dynamic = "force-dynamic";

export function GET(): NextResponse {
  return brandingResponse();
}
