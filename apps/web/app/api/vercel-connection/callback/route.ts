import type { NextRequest, NextResponse } from "next/server";
import { vercelCallbackHandler } from "./handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** AR-06: where Vercel sends the browser after "Sign in with Vercel". The one registered callback address. */
export async function GET(req: NextRequest): Promise<NextResponse> {
  return vercelCallbackHandler(req);
}
