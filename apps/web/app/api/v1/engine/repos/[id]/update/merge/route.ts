import type { NextRequest } from "next/server";
import { mergeEngineUpdateHandler, readEngineUpdateMergeHandler } from "./handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const GET = async (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => readEngineUpdateMergeHandler(req, (await ctx.params).id);
export const POST = async (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => mergeEngineUpdateHandler(req, (await ctx.params).id);
