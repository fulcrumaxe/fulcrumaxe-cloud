import type { NextRequest } from "next/server";
import { restoreMemoriesHandler } from "./handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const POST = async (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => restoreMemoriesHandler(req, (await ctx.params).id);
