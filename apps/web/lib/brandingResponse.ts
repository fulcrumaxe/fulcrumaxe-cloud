import { NextResponse } from "next/server";
import { brandBody } from "@fx/design";
import { supportUrlFromEnv } from "./support";

/** The anonymous branding body. One name for every environment and account (packages/design/src/brand.ts); this route runs before sign-in. */
export function brandingResponse(): NextResponse {
  return NextResponse.json({ ...brandBody(), support_url: supportUrlFromEnv() });
}
