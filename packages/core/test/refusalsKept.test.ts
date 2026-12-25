import { secretShaped } from '@fulcrumaxe/runner-protocol/planePush';
import type { PoolClient } from 'pg';
import { describe, expect, it } from 'vitest';
import { storedTextHoldsSecret } from '../src/memory/index.js';
import { proposeSetupRequest } from '../src/setup-requests/store.js';

/** Made-up values, built from parts so that no secret scan takes this file for one. */
const TAIL = ['Q7m2Xk9p', 'L4vN8rT1', 'wZ6cY3hB', 'd5Fj0GsA', 'e2Ku9MnP'].join('');
const AIZA = ['AIza', TAIL.slice(0, 35)].join('');

/** What these three refused before a Google key was masked. None of it may get through now that the mask and the refusal are two lists. */
const REFUSED_BEFORE: readonly (readonly [string, string])[] = [
  ['a code host token', `use ${['ghp', TAIL.slice(0, 36)].join('_')} here`],
  ['a model key', `use ${['sk-ant', 'api03', TAIL.slice(0, 30)].join('-')} here`],
  ['a payment key', `use ${['sk', 'live', TAIL.slice(0, 24)].join('_')} here`],
  ['a cloud access key', `use ${['AKIA', 'QX7M2K9PL4VN8RT1'].join('')} here`],
  ['a private key block', ['-----BEGIN PRIVATE', ' KEY----- MIIEvQIBADANBgkqhkiG9w0BAQ -----END PRIVATE', ' KEY-----'].join('')],
  ['a database address', ['postgres://app:', TAIL.slice(0, 12), '@db.internal:5432/app'].join('')],
  ['a credential by its name', `API_TOKEN=${TAIL.slice(0, 24)}`],
  ['a Google key under a credential name', `apiKey: "${AIZA}"`],
];

/** Setup requests refuse before they read anything: a client that is reached has let the text through. */
const reached = new Error('reached the database');
const client = { query: () => Promise.reject(reached) } as unknown as PoolClient;
const propose = (reason: string): Promise<unknown> =>
  proposeSetupRequest(client, { userId: '00000000-0000-4000-8000-000000000001', repoId: '00000000-0000-4000-8000-000000000002', kind: 'env_var', target: 'Set the variable', envName: 'APP_SETTING', reason });

describe('what was refused is still refused, and a Google key alone refuses nothing', () => {
  it.each(REFUSED_BEFORE)('plane push, memory and setup requests refuse %s', async (_name, text) => {
    expect(secretShaped(text)).toBe(true);
    expect(storedTextHoldsSecret(text, [])).toBe(true);
    await expect(propose(text)).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('lets a Google key in running text through all three', async () => {
    const text = `The Maps browser key is ${AIZA} and is limited to our domain.`;
    expect(secretShaped(text)).toBe(false);
    expect(storedTextHoldsSecret(text, [])).toBe(false);
    await expect(propose(text)).rejects.toBe(reached);
  });
});
