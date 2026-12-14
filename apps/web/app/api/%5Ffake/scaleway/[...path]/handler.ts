import type { Pool } from "pg";
import { createPool } from "@fx/db/src/pool";
import { FakeProviderStateFull, withFakeProviderState } from "@fx/db/src/fakeProviderState";
import { emptyFakeState, fakeAuthOk, fakeProviderAllowed, handleFake, type FakeReply, type FakeState } from "@fx/scaleway";

/**
 * D#587 S3a: /api/_fake/scaleway/* serves the staging Scaleway fake (packages/scaleway/src/fake.ts) so the real client, real TLS and real parse run end to end.
 * The folder is `%5Ffake` because Next treats a folder that starts with `_` as private and routes nothing under it.
 *
 * Gate: it answers only when FX_MACHINE_PROVIDER_FAKE=1 and FX_DEPLOY_KIND is staging; otherwise it is a plain 404 (the same body as any unknown API path), so
 * production shows nothing. State is one row in `fake_provider_state` (platform_ops only, provider `scaleway`), changed under a row lock. The key is the `X-Auth-Token`
 * header, as Scaleway's: it is judged before the store is opened and never stored, logged or echoed.
 */
/** A request body larger than this is refused before it is read in full or parsed. */
export const MAX_BODY_BYTES = 64 * 1024;

export interface FakeRouteDeps {
  env: Readonly<Record<string, string | undefined>>;
  run: <T>(fn: (state: FakeState) => T) => Promise<T>;
}

let pool: Pool | undefined;
const defaultDeps = (): FakeRouteDeps => ({
  env: process.env,
  run: (fn) => {
    const url = process.env.DATABASE_URL_PLATFORM_OPS;
    if (!url) throw new Error("fake provider: no platform_ops login");
    pool ??= createPool(url);
    return withFakeProviderState(pool, "scaleway", emptyFakeState, fn);
  },
});

const json = (r: FakeReply): Response => new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status, headers: { "Cache-Control": "no-store", ...(r.headers ?? {}), ...(r.body === undefined ? {} : { "Content-Type": "application/json" }) } });
const tooLarge = (): Response => json({ status: 413, body: { type: "request_entity_too_large", message: "the request body is too large" } });
const notFound = (): Response => json({ status: 404, body: { error: { code: "not_found", message: "not found" } } });

export async function fakeScalewayHandler(req: Request, deps: FakeRouteDeps = defaultDeps()): Promise<Response> {
  if (!fakeProviderAllowed(deps.env)) return notFound();
  const token = req.headers.get("x-auth-token");
  if (!fakeAuthOk(token)) return json({ status: 401, body: { type: "denied_authentication", message: "authentication required" } });
  const url = new URL(req.url);
  const at = url.pathname.indexOf("/api/_fake/scaleway/");
  if (at < 0) return notFound();
  const target = new URL(url.pathname.slice(at + "/api/_fake/scaleway".length) + url.search, "https://fake.invalid");
  let body: Record<string, unknown> = {};
  if (req.method === "POST" || req.method === "PUT" || req.method === "PATCH") {
    if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return tooLarge();
    try {
      if (!/^application\/json/i.test(req.headers.get("content-type") ?? "")) throw new Error("content type");
      const text = await req.text();
      if (Buffer.byteLength(text) > MAX_BODY_BYTES) return tooLarge();
      const parsed: unknown = JSON.parse(text || "{}");
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("shape");
      body = parsed as Record<string, unknown>;
    } catch {
      // fx-swallow-ok: the fake's own answer to an unreadable body; nothing about the body is kept
      return json({ status: 400, body: { type: "invalid_request_error", message: "invalid JSON input" } });
    }
  }
  try {
    return json(await deps.run((state) => handleFake(state, req.method, target, body, token)));
  } catch (e) {
    // The stored document is at its size limit: a write that would grow it is refused as a full quota. Reads and deletes still work.
    if (e instanceof FakeProviderStateFull) return json({ status: 403, body: { type: "quota_exceeded", message: "the fake provider is full; delete something first" } });
    // fx-swallow-ok: the fake's store is down; the caller sees a plain server error and never the cause
    return json({ status: 500, body: { type: "internal_server_error", message: "the fake provider is unavailable" } });
  }
}
