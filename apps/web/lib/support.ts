/**
 * The support channel: a web page, not an email. `FX_SUPPORT_URL` is required in production (apps/web/env-manifest.ts, https only).
 * Elsewhere it defaults to the same help site, so a dev or staging screen never shows a dead end. A set value that is not an
 * https URL (the build gate refuses one in production) is ignored in favour of the default rather than served to a page as a link.
 */
export const DEFAULT_SUPPORT_URL = "https://help.formalhosting.com";

export function supportUrlFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const raw = env.FX_SUPPORT_URL?.trim();
  if (!raw) return DEFAULT_SUPPORT_URL;
  try {
    const url = new URL(raw);
    if (url.protocol === "https:" && !url.username && !url.password && url.hostname) return url.toString();
  } catch {
    // fx-swallow-ok: a value that does not parse is not a usable link; the default answers instead
  }
  return DEFAULT_SUPPORT_URL;
}
