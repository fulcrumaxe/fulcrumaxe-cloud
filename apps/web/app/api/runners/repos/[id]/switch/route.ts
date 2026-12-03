import type { NextRequest } from "next/server";
import { switchProjectHandler } from "./handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const POST = async (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => switchProjectHandler(req, (await ctx.params).id);
