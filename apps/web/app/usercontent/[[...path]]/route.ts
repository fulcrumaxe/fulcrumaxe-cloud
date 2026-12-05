import type { NextRequest } from "next/server";
import { readUsercontentFile } from "@fx/db/src/appUsercontent";
import { usercontentConfig } from "../../../lib/usercontent/config";
import { usercontentPool } from "../../../lib/usercontent/pool";
import { TICKET_HEADER } from "../../../lib/usercontent/step";
import { verifyTicket } from "../../../lib/usercontent/ticket";
import { serveUsercontent } from "../../../lib/usercontent/serve";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Forge FA-04: only the usercontent middleware step sends a request here. Anything that reaches it on another host (the app host asked for this path
 * directly) is refused by the host check in serveUsercontent, so the app host never serves a bundle file. GET only: Next answers other methods with 405.
 */
export async function GET(req: NextRequest, ctx: { params: Promise<{ path?: string[] }> }): Promise<Response> {
  const cfg = usercontentConfig(process.env);
  // Off or invalid: no origin exists for an app's files, so the answer is the plain 404 of any path the app does not have.
  if (!cfg) return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
  const { path } = await ctx.params;
  return serveUsercontent(
    cfg,
    { host: req.headers.get("host"), segments: path ?? [], secFetchSite: req.headers.get("sec-fetch-site"), secFetchDest: req.headers.get("sec-fetch-dest"), ticket: req.headers.get(TICKET_HEADER) },
    {
      ticketValid: (ticket, install, hash) => verifyTicket(process.env.FX_SESSION_SECRET, ticket, install, hash, Date.now()),
      read: (install, hash, file) => readUsercontentFile(usercontentPool(), install, hash, file),
      log: (event) => console.error(JSON.stringify(event)),
    },
  );
}
