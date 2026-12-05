import { NextResponse, type NextRequest } from "next/server";
import { installFromHost, usercontentConfig } from "./config";

/** Carries the load ticket from the query string (which the rewrite drops) to the route. The step sets or deletes it on every usercontent request, so a client cannot supply it. */
export const TICKET_HEADER = "x-fx-uc-ticket";

/** The internal path every usercontent-host request is rewritten to. The route checks the Host itself, so asking for it on the app host answers 404 there. */
export const USERCONTENT_ROUTE = "/usercontent";

/**
 * Middleware step (Forge FA-04): a request on any host under FX_USERCONTENT_DOMAIN goes to the usercontent route and nowhere else, ahead of the session step,
 * so no cookie is read for it. The query string is dropped here, so nothing downstream can log it. With the setting off or invalid the step does nothing.
 */
export function usercontentHostStep(req: NextRequest): NextResponse | void {
  const cfg = usercontentConfig(process.env);
  if (!cfg || installFromHost(req.headers.get("host"), cfg.domain) === null) return;
  const url = req.nextUrl.clone();
  url.pathname = `${USERCONTENT_ROUTE}${req.nextUrl.pathname}`;
  url.search = "";
  const headers = new Headers(req.headers);
  const ticket = req.nextUrl.searchParams.get("t");
  if (ticket) headers.set(TICKET_HEADER, ticket);
  else headers.delete(TICKET_HEADER);
  return NextResponse.rewrite(url, { request: { headers } });
}
