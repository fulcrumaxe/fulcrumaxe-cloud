import { NextResponse } from "next/server";
import { brandBody } from "@fx/design";

/**
 * D#37 Correction C19d, task WS-B1 criterion 1: the six keys the shell
 * actually reads (script.js's window.brandingData / boot.js's
 * fetchBranding()), not the "name"/"shortName" pair this route used to
 * return -- the technical architect (discussioncomment-18606542) found the
 * shell never reads either of those, so the jpos defaults in
 * apps/workspace/shell/script.js always won. Anonymous, static, no
 * version/env/host/account data -- see api/mode/route.ts's fuller
 * comment. Boot runs before sign-in, so this route stays anonymous.
 *
 * The product name is not written here: it comes from packages/design/src/brand.ts,
 * the one branding value. TODO(PR-7 of the engine workspace separation): read the
 * product profile here and drop force-static, so the umbrella name shows once every
 * surface is on; until then the route serves the default name.
 */
export const dynamic = "force-static";

const BODY = brandBody();

export function GET(): NextResponse {
  return NextResponse.json(BODY);
}
