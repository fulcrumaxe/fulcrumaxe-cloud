import { describe, expect, it } from 'vitest';
import { STRIPE_PRICE_ID_ENV_VAR, assertStripePriceIdsConfigured } from '../src/env.js';

const good = { STRIPE_PRICE_ID_STARTER: 'price_s', STRIPE_PRICE_ID_TEAM: 'price_t', STRIPE_PRICE_ID_SCALE: 'price_c' };
const names = Object.values(STRIPE_PRICE_ID_ENV_VAR);

function bootError(env: NodeJS.ProcessEnv): string {
  try {
    assertStripePriceIdsConfigured(env);
  } catch (e) {
    return (e as Error).message;
  }
  return '';
}

describe('D#69 B5 boot check for STRIPE_PRICE_ID_*', () => {
  it('boots when every price id is present', () => {
    expect(() => assertStripePriceIdsConfigured(good)).not.toThrow();
  });

  for (const name of names) {
    it(`${name} missing, empty, whitespace-only or an empty list throws naming only it`, () => {
      for (const bad of [undefined, '', '   ', ' \t\n', ' , ']) {
        const env: NodeJS.ProcessEnv = { ...good, [name]: bad };
        if (bad === undefined) delete env[name];
        const message = bootError(env);
        expect(message, `value ${JSON.stringify(bad)}`).toContain(name);
        for (const other of names.filter((n) => n !== name)) expect(message).not.toContain(other);
      }
    });
  }

  it('names every empty variable at once and never prints a configured value', () => {
    const message = bootError({ STRIPE_PRICE_ID_STARTER: 'price_secretvalue', STRIPE_PRICE_ID_TEAM: '' });
    expect(message).toContain('STRIPE_PRICE_ID_TEAM');
    expect(message).toContain('STRIPE_PRICE_ID_SCALE');
    expect(message).not.toContain('price_secretvalue');
  });
});

describe('D#3 K09b boot check for STRIPE_PRICE_ID_SITEKIT_*', () => {
  const on = { ...good, STRIPE_PRICE_ID_SITEKIT_SETUP: 'p_setup, p_setup_old', STRIPE_PRICE_ID_SITEKIT_SYNC: 'p_sync' };

  it('boots with site kit off (both unset or empty) and with both configured', () => {
    expect(bootError(good)).toBe('');
    expect(bootError({ ...good, STRIPE_PRICE_ID_SITEKIT_SETUP: '', STRIPE_PRICE_ID_SITEKIT_SYNC: '' })).toBe('');
    expect(bootError(on)).toBe('');
  });

  it('one configured without the other, or a blank list, throws naming only the bad variable', () => {
    for (const bad of [undefined, '', '   ', ' , ']) {
      const env: NodeJS.ProcessEnv = { ...on, STRIPE_PRICE_ID_SITEKIT_SYNC: bad };
      if (bad === undefined) delete env.STRIPE_PRICE_ID_SITEKIT_SYNC;
      const message = bootError(env);
      expect(message, `value ${JSON.stringify(bad)}`).toContain('STRIPE_PRICE_ID_SITEKIT_SYNC');
      expect(message).not.toContain('STRIPE_PRICE_ID_SITEKIT_SETUP');
    }
  });

  it('a price id under both site-kit products, or under a site-kit product and a hosted plan, throws naming both', () => {
    expect(bootError({ ...on, STRIPE_PRICE_ID_SITEKIT_SYNC: 'p_setup' })).toMatch(/STRIPE_PRICE_ID_SITEKIT_SETUP and STRIPE_PRICE_ID_SITEKIT_SYNC/);
    const message = bootError({ ...on, STRIPE_PRICE_ID_SITEKIT_SYNC: 'price_t' });
    expect(message).toContain('STRIPE_PRICE_ID_TEAM');
    expect(message).toContain('STRIPE_PRICE_ID_SITEKIT_SYNC');
    expect(message).not.toContain('price_t');
  });
});

describe('D#845 ON-22a boot check for STRIPE_PRICE_ID_ENGINE', () => {
  it('boots with the Engine plan off (unset or empty) and with a list configured', () => {
    expect(bootError(good)).toBe('');
    expect(bootError({ ...good, STRIPE_PRICE_ID_ENGINE: '' })).toBe('');
    expect(bootError({ ...good, STRIPE_PRICE_ID_ENGINE: ' p_e , p_e_old ' })).toBe('');
  });

  it('a blank list throws naming only the variable', () => {
    for (const bad of ['   ', ' , ']) expect(bootError({ ...good, STRIPE_PRICE_ID_ENGINE: bad })).toBe('STRIPE_PRICE_ID_ENGINE must be set to a non-empty Stripe price id');
  });

  it('a price id shared with a hosted plan or a site-kit product throws, naming the two variables and never the id', () => {
    expect(bootError({ ...good, STRIPE_PRICE_ID_ENGINE: 'price_t' })).toBe('a price id is listed under both STRIPE_PRICE_ID_ENGINE and STRIPE_PRICE_ID_TEAM');
    const kit = { ...good, STRIPE_PRICE_ID_SITEKIT_SETUP: 'p_setup', STRIPE_PRICE_ID_SITEKIT_SYNC: 'p_sync' };
    expect(bootError({ ...kit, STRIPE_PRICE_ID_ENGINE: 'p_sync' })).toBe('a price id is listed under both STRIPE_PRICE_ID_ENGINE and STRIPE_PRICE_ID_SITEKIT_SYNC');
  });
});

describe('Ruling 135: hosted plan ids are required at boot only when hosted plans are on by default', () => {
  const none: NodeJS.ProcessEnv = {};
  const off = { hostedPlansRequired: false };

  function offError(env: NodeJS.ProcessEnv): string {
    try {
      assertStripePriceIdsConfigured(env, off);
    } catch (e) {
      return (e as Error).message;
    }
    return '';
  }

  it('production boot: the three ids may be absent (unset or blank) when hosted plans are off', () => {
    expect(offError(none)).toBe('');
    expect(offError({ STRIPE_PRICE_ID_STARTER: '', STRIPE_PRICE_ID_TEAM: '   ' })).toBe('');
  });

  it('staging boot: absent ids fail naming all three (hosted plans required, the default)', () => {
    const message = bootError(none);
    for (const name of names) expect(message).toContain(name);
    expect(() => assertStripePriceIdsConfigured(none, { hostedPlansRequired: true })).toThrow(/STRIPE_PRICE_ID_STARTER/);
  });

  it('a set but malformed id still fails at boot, with hosted plans off too, naming only that variable', () => {
    for (const bad of [' , ', 'not-a-price', 'price_ok, typo', 'p_t']) {
      const message = offError({ STRIPE_PRICE_ID_TEAM: bad });
      expect(message, `value ${JSON.stringify(bad)}`).toBe('STRIPE_PRICE_ID_TEAM must be set to a non-empty Stripe price id');
      expect(message).not.toContain(bad.trim());
    }
    expect(offError({ STRIPE_PRICE_ID_TEAM: 'price_a, price_b' })).toBe('');
  });

  it('the engine price rules are unchanged with hosted plans off', () => {
    expect(offError({ STRIPE_PRICE_ID_ENGINE: ' , ' })).toBe('STRIPE_PRICE_ID_ENGINE must be set to a non-empty Stripe price id');
    expect(offError({ STRIPE_PRICE_ID_ENGINE: 'price_e' })).toBe('');
    expect(offError({ STRIPE_PRICE_ID_ENGINE: 'price_t', STRIPE_PRICE_ID_TEAM: 'price_t' })).toBe('a price id is listed under both STRIPE_PRICE_ID_ENGINE and STRIPE_PRICE_ID_TEAM');
  });
});
