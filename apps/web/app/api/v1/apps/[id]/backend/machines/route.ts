import type { NextRequest } from "next/server";
import { appMachinesHandler } from "../handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const GET = async (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => appMachinesHandler(req, (await ctx.params).id);
