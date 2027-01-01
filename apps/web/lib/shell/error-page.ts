import { NextResponse } from "next/server";
import { MACHINES_PRODUCT_NAME } from "@fx/features/src/surfaces";

/**
 * D#6: what a person in a browser sees in the machines profile when a page is not there or a sign-in does not go through: the product's name, one
 * sentence and the way back. Every text is fixed here; nothing from the request is put into the page. No script, and the strictest policy.
 */
export function machinesErrorPage(status: 400 | 403 | 404, sentence: string): NextResponse {
  const html =
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${MACHINES_PRODUCT_NAME}</title></head><body><main><h1>${MACHINES_PRODUCT_NAME}</h1><p>${sentence}</p>` +
    `<p><a href="/">Back to the start</a></p></main></body></html>`;
  return new NextResponse(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      "x-content-type-options": "nosniff",
    },
  });
}

/** True for a browser opening an address, as opposed to a program calling it. */
export const wantsPage = (req: Request): boolean => req.method === "GET" && (req.headers.get("accept") ?? "").includes("text/html");
