import { loadAppTokenSigner } from "../../../lib/appToken/signer";

export const runtime = "nodejs";
/** Read at request time: a static route would judge the build's environment, not the running one. */
export const dynamic = "force-dynamic";

/**
 * Forge workspace apps (FA-09): the public keys that verify app tokens, at most the current one and the previous one. Public by design. With the signer off (not set,
 * half set, or the same as another signer) it answers 404 with no body, so it tells nothing about why.
 */
export function GET(): Response {
  const setup = loadAppTokenSigner(process.env);
  if (!setup.ok) return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
  return new Response(JSON.stringify(setup.signer.jwks), { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=300" } });
}
