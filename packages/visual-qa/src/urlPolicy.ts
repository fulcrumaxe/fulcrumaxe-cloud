import net from 'node:net';
import { NetGuardError, resolveChecked, type HostLookup } from '@fx/net-guard';

/**
 * Which pages Visual QA may open. Version 1 is an allowlist: https only, the allowlisted hosts only, no credentials, no port but 443, no address literals, and
 * every host (including the target of a redirect) must resolve only to public addresses. The reasons are fixed words; no address or input text is carried.
 */
export type UrlRefusal = 'unparseable' | 'not_https' | 'has_credentials' | 'bad_port' | 'ip_literal' | 'not_allowlisted' | 'unresolvable' | 'resolves_private' | 'too_long';
export type UrlVerdict = { ok: true; url: URL } | { ok: false; reason: UrlRefusal };

export interface UrlPolicy {
  /** Exact host names, or `*.example.com` for any subdomain of example.com (not example.com itself). Compared lower-case without a trailing dot. */
  allowedHosts: readonly string[];
  /** Tests inject a fake resolver; production leaves it unset (the real DNS lookup). */
  lookup?: HostLookup;
}

const MAX_URL_CHARS = 2048;
const canon = (host: string): string => (host.endsWith('.') ? host.slice(0, -1) : host).toLowerCase();

function listed(host: string, allowed: readonly string[]): boolean {
  for (const entry of allowed) {
    const e = canon(entry);
    if (e.startsWith('*.') ? host.length > e.length - 1 && host.endsWith(e.slice(1)) : host === e) return true;
  }
  return false;
}

/** The checks that need no network, in the order a hostile URL is most likely to trip them. */
function checkShape(raw: string, policy: UrlPolicy): UrlVerdict {
  if (raw.length > MAX_URL_CHARS) return { ok: false, reason: 'too_long' };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    // fx-swallow-ok: an unparseable URL is refused with a fixed word
    return { ok: false, reason: 'unparseable' };
  }
  if (url.protocol !== 'https:') return { ok: false, reason: 'not_https' };
  if (url.username !== '' || url.password !== '') return { ok: false, reason: 'has_credentials' };
  if (url.port !== '') return { ok: false, reason: 'bad_port' };
  // URL() has already turned every numeric spelling (decimal, hex, octal, short forms) into a dotted address, and an IPv6 host keeps its brackets.
  if (url.hostname.startsWith('[') || net.isIP(url.hostname) !== 0) return { ok: false, reason: 'ip_literal' };
  if (!listed(canon(url.hostname), policy.allowedHosts)) return { ok: false, reason: 'not_allowlisted' };
  return { ok: true, url };
}

/** The full check: the shape rules, then DNS, refusing when ANY resolved address is non-public (so a rebinding name is refused at every call). */
export async function checkUrl(raw: string, policy: UrlPolicy): Promise<UrlVerdict> {
  const shaped = checkShape(raw, policy);
  if (!shaped.ok) return shaped;
  try {
    await resolveChecked(canon(shaped.url.hostname), policy.lookup);
  } catch (e) {
    // fx-swallow-ok: a failed lookup is refused with a fixed word and no address
    return { ok: false, reason: e instanceof NetGuardError && e.code === 'blocked_address' ? 'resolves_private' : 'unresolvable' };
  }
  return shaped;
}

/**
 * A redirect (or any later navigation) is judged exactly like a first URL, against the page it came from: a relative Location is resolved first, and
 * anything that leaves the allowlist or resolves private is refused.
 */
export async function checkRedirect(location: string, from: URL, policy: UrlPolicy): Promise<UrlVerdict> {
  let target: string;
  try {
    target = new URL(location, from).href;
  } catch {
    // fx-swallow-ok: an unparseable redirect target is refused with a fixed word
    return { ok: false, reason: 'unparseable' };
  }
  return checkUrl(target, policy);
}
