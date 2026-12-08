import type { VercelOAuthClient } from "@fx/model-connection";

/** The one callback address, registered with Vercel. It is built from FX_APP_ORIGIN and this fixed path, never from a request header. */
export const VERCEL_CALLBACK_PATH = "/api/vercel-connection/callback";

/**
 * AR-06: the platform's "Sign in with Vercel" client, from FX_VERCEL_OAUTH_CLIENT_ID, FX_VERCEL_OAUTH_CLIENT_SECRET and FX_APP_ORIGIN.
 * Null unless all three are usable: the screen then says "not set up" and /api/health names the two client settings (env-manifest, feature
 * "Sign in with Vercel"). The pasted-token path does not read any of them.
 */
export function vercelOAuthClientFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): VercelOAuthClient | null {
  const clientId = env.FX_VERCEL_OAUTH_CLIENT_ID?.trim();
  const clientSecret = env.FX_VERCEL_OAUTH_CLIENT_SECRET?.trim();
  const origin = env.FX_APP_ORIGIN?.trim();
  if (!clientId || !clientSecret || !origin) return null;
  try {
    const url = new URL(origin);
    if (url.origin !== origin || (url.protocol !== "https:" && url.hostname !== "localhost")) return null;
    return { clientId, clientSecret, redirectUri: `${url.origin}${VERCEL_CALLBACK_PATH}` };
  } catch {
    // fx-swallow-ok: an origin setting that does not parse means the sign-in cannot build its callback address; reported as not set up
    return null;
  }
}
