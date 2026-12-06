import type { UsercontentResult } from "@fx/db/src/appUsercontent";
import { installFromHost, type UsercontentConfig } from "./config";

/**
 * Forge workspace apps (FA-04): the answer to one request on an install's origin.
 *
 * Residual, stated plainly: a browser cannot stop an app sending out what it can read. WebRTC ICE traffic is not governed by CSP in Chromium, and DNS
 * prefetch cannot be fully closed (`X-DNS-Prefetch-Control: off` is best effort). What is closed here: connections, frames, forms, and a load of another
 * install's page. That last one is closed by a LOAD TICKET, not by Sec-Fetch-Site: the app's frame is sandboxed without allow-same-origin, so its origin is
 * opaque and Chromium labels its self-navigation `cross-site`, the same as the shell's own load. A document is therefore served only with a short-lived
 * ticket the shell fetched for this install (ticket.ts); the Sec-Fetch-Site rule stays as defence in depth. The consent screen of every app says what is
 * left (APP_CONSENT_LINE in @fx/features).
 */

export const USERCONTENT_CSP = (appOrigin: string): string =>
  `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; frame-src 'none'; frame-ancestors ${appOrigin}; form-action 'none'; base-uri 'none'; object-src 'none'`;

/** What a request fetches for a page that is already loaded: not a document, so the Sec-Fetch-Site rule does not apply (the page's own CSP governs it). */
const SUBRESOURCE_DEST = new Set(["audio", "audioworklet", "empty", "font", "image", "json", "manifest", "paintworklet", "report", "script", "serviceworker", "sharedworker", "style", "track", "video", "worker", "xslt"]);
const BUNDLE_HASH = /^[0-9a-f]{64}$/;

export interface UsercontentRequest {
  host: string | null;
  /** The URL path without a query string; the query never reaches this module. */
  segments: readonly string[];
  secFetchSite: string | null;
  secFetchDest: string | null;
  /** The load ticket from the `t` query parameter, carried by the middleware step in a header. Never logged. */
  ticket: string | null;
}
export interface UsercontentDeps {
  /** True when `ticket` was minted for exactly this install and bundle hash and has not expired. */
  ticketValid(ticket: string | null, install: string, bundleSha256: string): boolean;
  read(installId: string, bundleSha256: string, path: string): Promise<UsercontentResult>;
  log(event: { event: "usercontent_tampered"; install: string; path: string }): void;
}

/** Headers on every answer, the refusals included, so a refusal is not told apart from another by its headers. No cookie is ever set or read. */
function baseHeaders(cfg: UsercontentConfig): Headers {
  return new Headers({
    "Content-Security-Policy": USERCONTENT_CSP(cfg.appOrigin),
    "X-Content-Type-Options": "nosniff",
    "X-DNS-Prefetch-Control": "off",
    "Referrer-Policy": "no-referrer",
  });
}

/** The one 404: a missing, uninstalled, taken-down or wrong-hash install, a same-site document, a path that is no file. Same status, headers and body for all. */
export function usercontentNotFound(cfg: UsercontentConfig): Response {
  const headers = baseHeaders(cfg);
  headers.set("Cache-Control", "no-store");
  return new Response(null, { status: 404, headers });
}

export async function serveUsercontent(cfg: UsercontentConfig, req: UsercontentRequest, deps: UsercontentDeps): Promise<Response> {
  const install = installFromHost(req.host, cfg.domain);
  if (!install) return usercontentNotFound(cfg);
  // A document is loaded by the shell (cross-site) or by the app's own page (same-origin). Another install's origin shares the registrable domain
  // (same-site), and a request without the header cannot be classified: both are refused, which closes navigation-based exfiltration.
  const dest = req.secFetchDest?.toLowerCase() ?? "";
  const site = req.secFetchSite?.toLowerCase() ?? "";
  const isDocument = !SUBRESOURCE_DEST.has(dest);
  if (isDocument && site !== "cross-site" && site !== "same-origin") return usercontentNotFound(cfg);
  const [hash, ...rest] = req.segments;
  if (!hash || !BUNDLE_HASH.test(hash) || rest.length === 0) return usercontentNotFound(cfg);
  if (isDocument && !deps.ticketValid(req.ticket, install, hash)) return usercontentNotFound(cfg);
  const path = rest.join("/");
  const result = await deps.read(install, hash, path);
  if (result.kind === "not_found") return usercontentNotFound(cfg);
  if (result.kind === "tampered") {
    deps.log({ event: "usercontent_tampered", install, path: result.path });
    const failed = baseHeaders(cfg);
    failed.set("Cache-Control", "no-store");
    return new Response(null, { status: 500, headers: failed });
  }
  const headers = baseHeaders(cfg);
  headers.set("Content-Type", result.file.contentType);
  headers.set("ETag", `"${hash}"`);
  // A takedown answers 404 at once here; a cached copy of a file may outlive it by this long. A document is bound to a ticket, so no cache may keep it.
  headers.set("Cache-Control", isDocument ? "private, no-store" : "public, max-age=300");
  headers.set("Vary", "Sec-Fetch-Site, Sec-Fetch-Dest");
  return new Response(result.file.bytes, { status: 200, headers });
}
