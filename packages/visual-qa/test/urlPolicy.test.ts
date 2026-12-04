import { describe, expect, it } from 'vitest';
import type { HostLookup } from '@fx/net-guard';
import { checkRedirect, checkUrl, type UrlPolicy, type UrlRefusal } from '../src/index.js';

const PUBLIC = [{ address: '93.184.216.34', family: 4 }];
/** A resolver that never touches the network: names map to fixed answers, everything else fails. */
const lookup: HostLookup = async (host) => {
  const answers: Record<string, { address: string; family: number }[]> = {
    'forge.fulcrumaxe.dev': PUBLIC,
    'fulcrumaxe.dev': PUBLIC,
    'app.fulcrumaxe.dev': PUBLIC,
    'rebind.fulcrumaxe.dev': [{ address: '93.184.216.34', family: 4 }, { address: '10.1.2.3', family: 4 }],
    'mapped.fulcrumaxe.dev': [{ address: '::ffff:127.0.0.1', family: 6 }],
    'meta.fulcrumaxe.dev': [{ address: '169.254.169.254', family: 4 }],
    'evil.example': PUBLIC,
  };
  const found = answers[host];
  if (!found) throw new Error('ENOTFOUND');
  return found;
};
const policy: UrlPolicy = { allowedHosts: ['forge.fulcrumaxe.dev', 'fulcrumaxe.dev', '*.fulcrumaxe.dev'], lookup };

const OK: string[] = ['https://forge.fulcrumaxe.dev/', 'https://fulcrumaxe.dev/pricing?x=1#top', 'https://FORGE.fulcrumaxe.dev./', 'https://app.fulcrumaxe.dev/a/b', 'https://forge.fulcrumaxe.dev:443/'];
const REFUSED: Array<[string, UrlRefusal]> = [
  ['http://forge.fulcrumaxe.dev/', 'not_https'],
  ['ftp://forge.fulcrumaxe.dev/', 'not_https'],
  ['javascript:alert(1)', 'not_https'],
  ['https://user:p@forge.fulcrumaxe.dev/', 'has_credentials'],
  ['https://user@forge.fulcrumaxe.dev/', 'has_credentials'],
  ['https://forge.fulcrumaxe.dev:8080/', 'bad_port'],
  ['https://169.254.169.254/', 'ip_literal'],
  ['https://127.0.0.1/', 'ip_literal'],
  ['https://[::1]/', 'ip_literal'],
  ['https://10.0.0.5/', 'ip_literal'],
  ['https://2130706433/', 'ip_literal'],
  ['https://0x7f.1/', 'ip_literal'],
  ['https://[::ffff:127.0.0.1]/', 'ip_literal'],
  ['https://evil.example/', 'not_allowlisted'],
  ['https://forge.fulcrumaxe.dev.evil.example/', 'not_allowlisted'],
  ['https://notfulcrumaxe.dev/', 'not_allowlisted'],
  ['https://evil.example/?u=https://forge.fulcrumaxe.dev/', 'not_allowlisted'],
  ['https://rebind.fulcrumaxe.dev/', 'resolves_private'],
  ['https://mapped.fulcrumaxe.dev/', 'resolves_private'],
  ['https://meta.fulcrumaxe.dev/', 'resolves_private'],
  ['https://gone.fulcrumaxe.dev/', 'unresolvable'],
  ['not a url', 'unparseable'],
  ['', 'unparseable'],
  [`https://forge.fulcrumaxe.dev/${'a'.repeat(3000)}`, 'too_long'],
];

describe('urlPolicy.checkUrl', () => {
  it.each(OK)('accepts %s', async (raw) => {
    const v = await checkUrl(raw, policy);
    expect(v.ok).toBe(true);
  });

  it.each(REFUSED)('refuses %s as %s', async (raw, reason) => {
    expect(await checkUrl(raw, policy)).toEqual({ ok: false, reason });
  });

  it('a wildcard entry never matches the bare domain, and an empty allowlist refuses everything', async () => {
    expect(await checkUrl('https://fulcrumaxe.dev/', { allowedHosts: ['*.fulcrumaxe.dev'], lookup })).toEqual({ ok: false, reason: 'not_allowlisted' });
    expect(await checkUrl('https://forge.fulcrumaxe.dev/', { allowedHosts: [], lookup })).toEqual({ ok: false, reason: 'not_allowlisted' });
  });

  it('resolves on every call (a name that turns private later is refused the next time)', async () => {
    let answer = PUBLIC;
    const flip: UrlPolicy = { allowedHosts: ['forge.fulcrumaxe.dev'], lookup: async () => answer };
    expect((await checkUrl('https://forge.fulcrumaxe.dev/', flip)).ok).toBe(true);
    answer = [{ address: '192.168.0.9', family: 4 }];
    expect(await checkUrl('https://forge.fulcrumaxe.dev/', flip)).toEqual({ ok: false, reason: 'resolves_private' });
  });

  it('a refusal carries a fixed word only: no address, no input text', async () => {
    const v = await checkUrl('https://rebind.fulcrumaxe.dev/', policy);
    expect(JSON.stringify(v)).not.toMatch(/10\.1\.2\.3|rebind/);
  });
});

describe('urlPolicy.checkRedirect', () => {
  const from = new URL('https://forge.fulcrumaxe.dev/start');
  it('follows a relative redirect on the same allowlisted host', async () => {
    const v = await checkRedirect('/next?a=1', from, policy);
    expect(v.ok && v.url.href).toBe('https://forge.fulcrumaxe.dev/next?a=1');
  });
  it.each([
    ['https://evil.example/landing', 'not_allowlisted'],
    ['http://forge.fulcrumaxe.dev/downgrade', 'not_https'],
    ['https://10.0.0.5/', 'ip_literal'],
    ['https://rebind.fulcrumaxe.dev/', 'resolves_private'],
    ['//evil.example/x', 'not_allowlisted'],
  ])('refuses a redirect to %s (%s)', async (location, reason) => {
    expect(await checkRedirect(location, from, policy)).toEqual({ ok: false, reason });
  });
});
