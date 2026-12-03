import { NextResponse, type NextRequest } from "next/server";
import { reportError } from "@fx/telemetry";
import { opsPool } from "./db";
import { readJson } from "./http";
import { requireStaff } from "./requireStaff";
import { StaffRefusedError } from "./withStaff";
import { applyChange, parseChange, type Scope } from "./surfaces";

/**
 * The one handler behind POST /api/surfaces/environment and /api/surfaces/account. Order: the signed-in staff member first (401
 * before anything about the body is looked at), then the body (400 with a fixed code), then the database. Middleware has already
 * required the session, the JSON content type and the exact Origin. Failures answer a fixed code, never a database message.
 */
export async function handleSurfaceChange(req: NextRequest, scope: Scope, route: string): Promise<NextResponse> {
  try {
    const pool = opsPool();
    const staff = await requireStaff(req.headers, pool);
    if (!staff) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    const parsed = parseChange(scope, await readJson(req));
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: parsed.status });
    const applied = await applyChange(pool, staff.staffId, parsed.change);
    if (!applied.ok) return NextResponse.json({ error: applied.error }, { status: applied.status });
    return NextResponse.json({ ok: true, changed: applied.changed, ...(applied.state ? { state: applied.state } : {}) });
  } catch (err) {
    if (err instanceof StaffRefusedError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    reportError(err, { stage: "ops_surfaces", route });
    return NextResponse.json({ error: "unavailable" }, { status: 503 });
  }
}
