import { NextResponse } from "next/server";
import { brandBody } from "@fx/design";
import { deployProfile, MACHINES_PRODUCT_NAME } from "@fx/features/src/surfaces";
import { supportUrlFromEnv } from "./support";

/** The anonymous branding body. One name for every environment and account (packages/design/src/brand.ts); this route runs before sign-in. */
export function brandingResponse(): NextResponse {
  // The machines-only deployment has its own name, for the tab title too, and says so before sign-in (`only_app`).
  const brand = deployProfile() === "machines" ? { ...brandBody(MACHINES_PRODUCT_NAME), page_title: MACHINES_PRODUCT_NAME, only_app: "machines" } : brandBody();
  return NextResponse.json({ ...brand, support_url: supportUrlFromEnv() });
}
