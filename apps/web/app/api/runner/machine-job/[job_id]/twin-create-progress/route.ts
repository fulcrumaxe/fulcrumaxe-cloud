import type { NextRequest } from "next/server";
import { twinCreateProgressHandler } from "./handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const POST = async (req: NextRequest, ctx: { params: Promise<{ job_id: string }> }) => twinCreateProgressHandler(req, (await ctx.params).job_id);
