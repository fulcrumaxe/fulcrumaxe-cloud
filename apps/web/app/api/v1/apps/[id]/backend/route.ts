import type { NextRequest } from "next/server";
import { appBackendStatusHandler } from "./handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const GET = async (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => appBackendStatusHandler(req, (await ctx.params).id);
