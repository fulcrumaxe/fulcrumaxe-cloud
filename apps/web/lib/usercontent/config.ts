/**
 * Forge workspace apps (FA-04): where an app's files are served from. Pure and edge-safe (the middleware step imports it), so it reads no database.
 *
 * Every install has its own origin, `<installId>.<FX_USERCONTENT_DOMAIN>`: two installs never share an origin, and neither shares one with the app.
 */

const HOST_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DOMAIN_RE = new RegExp(`^${HOST_LABEL}(?:\\.${HOST_LABEL})+$`);

export interface UsercontentConfig {
  /** Lower case, no port. */
  domain: string;
  /** The app's own origin, which alone may frame an install's page. */
  appOrigin: string;
}

/**
 * The app's registrable domain, approximated as its last two labels (no public-suffix list is shipped). An owner whose app sits under a multi-label
 * suffix such as `co.uk` gets the stricter reading of "a subdomain of it" only by choosing a usercontent domain that is not under the same two labels.
 */
function registrableDomain(host: string): string {
  const labels = host.split(".");
  return labels.length <= 2 ? host : labels.slice(-2).join(".");
}

/** True when the usercontent domain could share cookies with the app: it is the app's registrable domain, inside it, or the app's own host sits inside it. */
export function usercontentDomainConflict(domain: string, appOrigin: string): boolean {
  let appHost: string;
  try {
    appHost = new URL(appOrigin).hostname.toLowerCase();
  } catch {
    // fx-swallow-ok: an app origin that does not parse cannot be compared, so the domain is refused
    return true;
  }
  const reg = registrableDomain(appHost);
  return domain === reg || domain.endsWith(`.${reg}`) || appHost === domain || appHost.endsWith(`.${domain}`);
}

/** A well-formed domain that conflicts with the app origin: the case the env report names. A malformed or unset one is reported by the manifest's own checks. */
export function usercontentDomainClashes(env: Record<string, string | undefined>): boolean {
  const domain = env.FX_USERCONTENT_DOMAIN?.trim().toLowerCase();
  const appOrigin = env.FX_APP_ORIGIN?.trim();
  return !!domain && !!appOrigin && DOMAIN_RE.test(domain) && usercontentDomainConflict(domain, appOrigin);
}

/** null when the apps' host is off: the domain is unset, malformed or conflicts with the app's (reported at startup by lib/env/check.ts), or the app origin is unset. */
export function usercontentConfig(env: Record<string, string | undefined>): UsercontentConfig | null {
  const domain = env.FX_USERCONTENT_DOMAIN?.trim().toLowerCase();
  const appOrigin = env.FX_APP_ORIGIN?.trim();
  if (!domain || !appOrigin || !DOMAIN_RE.test(domain) || usercontentDomainConflict(domain, appOrigin)) return null;
  return { domain, appOrigin };
}

/**
 * `host` is the Host header. `null`: not under the usercontent domain at all (the app host, or anything else). `""`: under it, but not an install's origin.
 * Otherwise the install id. The port, if any, is ignored (a local run).
 */
export function installFromHost(host: string | null, domain: string): string | null {
  const name = (host ?? "").toLowerCase().replace(/:\d+$/, "");
  if (!name.endsWith(`.${domain}`)) return null;
  const label = name.slice(0, -(domain.length + 1));
  return UUID.test(label) ? label : "";
}
