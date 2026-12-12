import type { NextRequest } from "next/server";
import { appSecretSetHandler, appSecretStatusHandler } from "../handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const POST = async (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => appSecretSetHandler(req, (await ctx.params).id);
export const GET = async (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => appSecretStatusHandler(req, (await ctx.params).id);
