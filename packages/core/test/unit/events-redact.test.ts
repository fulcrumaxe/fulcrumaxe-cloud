import { describe, expect, it } from 'vitest';
import { redactEventPayload, redactEventText } from '../../src/events/redact.js';

/**
 * D#2 H11 criterion 2 (redaction at source, corrected by D#31 comment
 * 18494573 C5 to add `fxat_…` and `whsec_…`): "events are redacted
 * before insert into run_events for injected fake secrets (gateway key,
 * installation token pattern `ghs_…`, Stripe `sk_…`/`whsec_…`,
 * JWT-shaped strings). A test inserts events containing each and asserts
 * the stored payload and the stream both lack them." This file proves
 * the pure redaction function fires on every one of those shapes; the
 * "stored payload and the stream both lack them" half is
 * `packages/runner/test/runStatusWriter.redaction.pg.test.ts` (the
 * writer + `listRunEvents` end to end, against real Postgres).
 */

const FAKE_SECRETS: Record<string, string> = {
  'AI Gateway key (vck_)': 'vck_deadbeefCAFEBABE1234567890',
  'GitHub installation token (ghs_)': 'ghs_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij',
  'Stripe live secret key (sk_live_)': 'sk_live_ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  'Stripe test secret key (sk_test_)': 'sk_test_ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  'webhook signing secret (whsec_)': 'whsec_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefgh',
  'D#31 API token (fxat_)': 'fxat_' + 'a'.repeat(49),
  'GitHub personal token (ghp_)': 'ghp_' + 'A1b2C3d4E5'.repeat(4),
  'GitHub OAuth token (gho_)': 'gho_' + 'A1b2C3d4E5'.repeat(4),
  'GitHub fine-grained PAT (github_pat_)': 'github_pat_11ABCDEFG0' + 'a1B2c3D4e5_'.repeat(5),
  'Anthropic API key (sk-ant-api03-)': 'sk-ant-api03-' + 'aB1-_cD2eF'.repeat(5),
  'Anthropic key (bare sk-ant-)': 'sk-ant-' + 'aB1cD2eF3g'.repeat(3),
  'AWS access key id (AKIA)': 'AKIAABCDEFGHIJKLMNOP',
  'Hetzner Cloud token (64 letters and digits, D#845 MC-2)': 'Zk3Qm9Xv1Lp7Rt5Wy2Hn8Bc4Fd6Gs0JaTe1Ui3Ov5Pw7Yq9Mr2Nx4Cz6Ab8Dh0Kj',
  'JWT-shaped string': 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
};

describe('events/redact (D#2 H11 criterion 2)', () => {
  it.each(Object.entries(FAKE_SECRETS))('redactEventText strips a %s', (_label, secret) => {
    const text = `before ${secret} after`;
    const out = redactEventText(text);
    expect(out).not.toContain(secret);
    expect(out).toBe('before [redacted] after');
  });

  it.each(Object.entries(FAKE_SECRETS))('redactEventPayload redacts a %s used as an object KEY (top level and nested)', (_label, secret) => {
    const out = redactEventPayload({ [secret]: 'v', nested: { [`x_${secret}`]: [{ [secret]: 1 }], keep: 'ok' } });
    const json = JSON.stringify(out);
    expect(json).not.toContain(secret);
    expect(json).toContain('[redacted]');
    expect((out as { nested: { keep: string } }).nested.keep).toBe('ok');
  });

  it('two secret keys that collapse to the same redacted text keep both values under distinct names', () => {
    const a = 'ghp_' + 'A1b2C3d4E5'.repeat(4);
    const b = 'gho_' + 'A1b2C3d4E5'.repeat(4);
    const out = redactEventPayload({ [a]: 1, [b]: 2 }) as Record<string, number>;
    expect(Object.keys(out)).toHaveLength(2);
    expect(Object.values(out).sort()).toEqual([1, 2]);
    expect(JSON.stringify(out)).not.toContain(a);
  });

  it('redactEventPayload redacts every string value recursively (objects, arrays, nesting)', () => {
    const secret = FAKE_SECRETS['GitHub installation token (ghs_)']!;
    const payload = {
      message: `token leaked: ${secret}`,
      nested: { deeper: [`also here: ${secret}`, 'clean value'] },
      role: 'executor',
      count: 3,
      ok: true,
      empty: null,
    };
    const redacted = redactEventPayload(payload);
    expect(JSON.stringify(redacted)).not.toContain(secret);
    expect(redacted.role).toBe('executor');
    expect(redacted.count).toBe(3);
    expect(redacted.ok).toBe(true);
    expect(redacted.empty).toBeNull();
    expect(redacted.nested.deeper[1]).toBe('clean value');
  });

  it('redacts a Hetzner token that has no digit at all (the shape is 64 letters and digits, not "at least one of each")', () => {
    const noDigit = 'Zk' + 'QmXvLpRt'.repeat(7) + 'WyHnBc';
    expect(noDigit).toHaveLength(64);
    expect(redactEventText(`id ${noDigit} end`)).toBe('id [redacted] end');
  });

  it('keeps what is not a Hetzner token: a sha-256 digest, a run of the wrong length', () => {
    const token = FAKE_SECRETS['Hetzner Cloud token (64 letters and digits, D#845 MC-2)']!;
    const kept = ['0123456789abcdef'.repeat(4), 'ABCDEF0123456789'.repeat(4), token.slice(0, 63), token + 'a'];
    for (const text of kept) expect(redactEventText(`id ${text}`)).toBe(`id ${text}`);
  });

  // Made-up values, put together here so that no secret scan takes this file for one.
  const run = 'Q7m2Xk9pL4vN8rT1wZ6cY3hBd5Fj0GsA';
  const made = (...parts: string[]): string => parts.join('');

  it.each([
    ['an old-style OpenAI key', made('sk', '-', run)],
    ['an OpenAI project key', made('sk-', 'proj-', run)],
    ['a runner registration code', made('fx', 'rr_', run)],
    ['a runner session token', made('fx', 'rp_', run)],
    ['a short API token', made('fx', 'at_', run.slice(0, 20))],
    ['a Slack token', made('xox', 'b-', run.slice(0, 20))],
    ['a Vercel token', made('vc', 'p_', run)],
    ['a Postgres URL', made('postgres://app:', run.slice(0, 16), '@db.example.net/app')],
    ['a private key block', made('-----BEGIN ', 'PRIVATE KEY-----\n', run, '\n-----END ', 'PRIVATE KEY-----')],
  ])('strips %s', (_label, secret) => {
    expect(redactEventText(`before ${secret} after`)).toBe('before [redacted] after');
  });

  it('masks the password in a URL and leaves the rest readable', () => {
    const password = run.slice(0, 16);
    expect(redactEventText(`clone ${made('https://ci:', password, '@git.example.net/a/b.git')} failed`)).toBe(
      'clone https://ci:[redacted]@git.example.net/a/b.git failed',
    );
  });

  it.each([
    'HEAD is now at 4368e815d0c1b2a3948576e5f4d3c2b1a0987654 (main)',
    `sha256:${'0123456789abcdef'.repeat(4)}`,
    'integrity sha512-uG9dZ3k1bXhq0yQ2f5m8Vd4n7c6b3a1w9e0r2t4y6u8i0o2p4s6d8f0g2h4j6k8l0==',
    'Authorization header missing for https://api.example.net/v1/items?cursor=abc',
    'GET https://user@git.example.net/a/b.git',
    'fetch http://localhost:3000/assets/logo@2x.png',
    'git@github.com:acme/widgets.git',
    'mail to: someone@example.org about task-force-risk-review',
    'set sk-... or fxat_... in the settings',
  ])('leaves an ordinary log line alone: %s', (line) => {
    expect(redactEventText(line)).toBe(line);
  });

  // A run's output can be long and odd, and this runs on every event. The limit is many times what a linear pass takes.
  it.each([
    'eyJ',
    'eyJ.',
    'eyJaaaaa.',
    'eyJaaaaa.aaaaa.',
    '.eyJ',
    '-eyJ',
    'x_eyJ',
    'eyJ eyJ.a.',
  ])('takes time in step with the length of a repeated token start (%#)', (unit) => {
    const text = unit.repeat(Math.ceil(200_000 / unit.length));
    const started = performance.now();
    redactEventText(text);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('many secret keys that collapse to one text are numbered without trying every earlier number again', () => {
    const payload = Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [made('fx', 'rr_', String(i).padStart(30, '0')), i]));
    const started = performance.now();
    const out = redactEventPayload(payload) as Record<string, number>;
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(Object.keys(out)).toHaveLength(5_000);
    expect(Object.keys(out).slice(0, 3)).toEqual(['[redacted]', '[redacted]#2', '[redacted]#3']);
  });

  it('masks a token glued to other text, and one after a very long run', () => {
    const token = made('eyJ', 'hbGciOiJIUzI1NiJ9', '.', run.slice(0, 20), '.', run);
    expect(redactEventText(`x_${token} end`)).toBe('x_[redacted] end');
    const head = 'a'.repeat(4_000_000);
    expect(redactEventText(head + token) === `${head}[redacted]`).toBe(true);
  });

  it('never throws on an enormous unbroken run: it is left as it is, or hidden whole where it cannot be read through', () => {
    for (const head of ['', made('vc', 'k_'), made('eyJ'), 'x_']) {
      const text = head + 'a'.repeat(16_000_000);
      const out = redactEventText(text);
      expect(out === '[redacted]' || (head !== made('vc', 'k_') && out === text)).toBe(true);
    }
  });

  it('masks exactly what the earlier token pattern masked, over many made-up texts', () => {
    const earlier = /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g;
    const pieces = ['eyJ', 'eyJaaaaa.', 'ey', 'J', 'aaaaa', 'aaaaa.', 'Bc3de.', 'Fg6', 'x', '_', '-', '.', ' ', '\n', '=', ':', '"', '/'];
    let seed = 7;
    const next = (n: number): number => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % n;
    };
    let masked = 0;
    const different: string[] = [];
    for (let i = 0; i < 50_000; i++) {
      const text = Array.from({ length: 1 + next(24) }, () => pieces[next(pieces.length)]).join('');
      const before = text.replace(earlier, '[redacted]');
      if (before !== text) masked++;
      if (redactEventText(text) !== before) different.push(text);
    }
    expect(different).toEqual([]);
    expect(masked).toBeGreaterThan(1_000);
  });

  it('a payload with no secret-shaped text is returned unchanged in content', () => {
    const payload = { from: 'pending', to: 'running' };
    expect(redactEventPayload(payload)).toEqual(payload);
  });

  it('a value plainly resembling "Powered by Claude" copy is left alone (not a secret shape)', () => {
    expect(redactEventText('Powered by Claude')).toBe('Powered by Claude');
  });
});
