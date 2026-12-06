import type { NextRequest } from "next/server";
import { appBackendStateHandler } from "./handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const POST = async (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => appBackendStateHandler(req, (await ctx.params).id);
