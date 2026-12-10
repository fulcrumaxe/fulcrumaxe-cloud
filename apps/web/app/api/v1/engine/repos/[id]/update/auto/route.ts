import type { NextRequest } from "next/server";
import { readEngineUpdateAutoHandler, setEngineUpdateAutoHandler } from "./handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const GET = async (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => readEngineUpdateAutoHandler(req, (await ctx.params).id);
export const PUT = async (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => setEngineUpdateAutoHandler(req, (await ctx.params).id);
