import { NextRequest, NextResponse } from "next/server";
import { sessionTokenFromCookieHeader } from "@fx/core/src/auth/sessionCookie";
import { isVerifyTokenShaped } from "@fx/core/src/auth/verifyTokenShape.js";
import { VERIFY_PLAN_LIST_PATH, verifyAllowsRequest, verifyRefusesTransport, verifyRouteFileOf } from "@fx/api/src/verifyClasses.js";
import { resourceForShellPath } from "./shell-paths";

/** Carries what was refused to the route that records it. Middleware deletes any copy a client sends. */
export const VERIFY_REFUSED_HEADER = "x-fx-verify-refused";
export const VERIFY_REFUSED_PATH = "/api/shell/verify-refused";

/** The name a request is refused under, or null when it goes on. `/api/v1` operations go on: the dispatcher knows their route and asks the same list. */
function refusedName(req: NextRequest): string | null {
  const { pathname } = req.nextUrl;
  const transport = verifyRefusesTransport(req.method, pathname, req.headers.get("upgrade"));
  if (transport !== null) return transport;
  // The plan list shares its route file with the shell's other reads, so it is named here.
  if (resourceForShellPath(pathname) === "plans") return VERIFY_PLAN_LIST_PATH;
  const reads = req.method === "GET" || req.method === "HEAD";
  const key = verifyRouteFileOf(req.method === "HEAD" ? "GET" : req.method, resourceForShellPath(pathname) ? "/api/shell/session" : pathname);
  if (key === undefined) {
    if (pathname.startsWith("/api/v1/")) return null;
    // A static file or an unknown page: it can be read, never posted to.
    return reads && !pathname.startsWith("/api/") ? null : "(unlisted)";
  }
  return verifyAllowsRequest(req.method, { fileKey: key }) ? null : key.slice(key.indexOf(" ") + 1);
}

/**
 * D#6 P3b: a request carrying a verification cookie goes on only where the route classes allow it. Anything else is rewritten to the
 * route that records the refusal and answers 403, so routes that never look at a session (sign-in, cron, webhooks) cannot act on one.
 * It only ever refuses: what it lets through is still checked where the session is resolved.
 */
export function verifyStep(req: NextRequest, headers: Headers): NextResponse | void {
  const token = sessionTokenFromCookieHeader(req.headers.get("cookie"));
  if (!token || !isVerifyTokenShaped(token)) return;
  const route = refusedName(req);
  if (route === null) return;
  headers.set(VERIFY_REFUSED_HEADER, JSON.stringify({ method: req.method, route }));
  const url = req.nextUrl.clone();
  url.pathname = VERIFY_REFUSED_PATH;
  url.search = "";
  return NextResponse.rewrite(url, { request: { headers } });
}
