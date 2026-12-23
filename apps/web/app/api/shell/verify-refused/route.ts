import { NextRequest } from "next/server";
import { verifyRefusedHandler } from "../../../../lib/shell/verify-refused";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const dispatch = (req: NextRequest) => verifyRefusedHandler(req);
export const GET = dispatch;
export const POST = dispatch;
export const PUT = dispatch;
export const PATCH = dispatch;
export const DELETE = dispatch;
export const OPTIONS = dispatch;
