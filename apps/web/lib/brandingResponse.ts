import { NextResponse } from "next/server";
import { brandBody, DEFAULT_PRODUCT_NAME, PRODUCT_NAME_CLOUD } from "@fx/design";
import { supportUrlFromEnv } from "./support";
import type { SurfaceKey } from "@fx/features/src/surfaces";

/**
 * The anonymous branding body, named by the product profile (D#893): "fulcrumaxe Forge" while any
 * surface is off at the ENVIRONMENT level, "fulcrumaxe cloud" once every surface is on. Never one
 * account's override: this route runs before sign-in and answers everyone the same.
 *
 * `readFlags` is the environment-level surface read. It already falls back to the catalogue defaults
 * when the database cannot be read; if it throws anyway, the answer is the narrow name (Forge), never
 * the umbrella name, so a failure cannot present the product as bigger than it is.
 */
export async function brandingResponse(readFlags: () => Promise<Record<SurfaceKey, boolean>>): Promise<NextResponse> {
  let name: string = DEFAULT_PRODUCT_NAME;
  try {
    const flags = await readFlags();
    if (Object.values(flags).every((on) => on === true)) name = PRODUCT_NAME_CLOUD;
  } catch {
    // fx-swallow-ok: a failed read keeps the narrow default name; the reader already logged its own failure
    name = DEFAULT_PRODUCT_NAME;
  }
  return NextResponse.json({ ...brandBody(name), support_url: supportUrlFromEnv() });
}
