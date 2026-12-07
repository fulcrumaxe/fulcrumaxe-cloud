import { afterEach, describe, expect, it, vi } from 'vitest';
import { ARTIFACT_MODEL, ModelCallError, NO_TRAINING_PROVIDER_OPTIONS, artifactRequestBody, artifactTurn, type ModelCallCtx } from '../src/index.js';

const p = { system: 's', user: 'u', maxOutputTokens: 100 };

describe('artifactRequestBody training opt-out guard', () => {
  it('carries the opt-out on the one body it builds', () => {
    const body = artifactRequestBody(p);
    expect(body.model).toBe(ARTIFACT_MODEL);
    expect(body.providerOptions).toEqual(NO_TRAINING_PROVIDER_OPTIONS);
  });
  // The shipped constant is right, so only a call that supplies other options can show the guard runs: removing the guard call fails these.
  it.each([
    ['an empty options object', {}],
    ['a gateway block without the flag', { gateway: {} }],
    ['the flag false', { gateway: { disallowPromptTraining: false } }],
    ['the flag a string', { gateway: { disallowPromptTraining: 'true' } }],
    ['null options', null],
  ])('throws no_training_provider for %s', (_n, opts) => {
    let err: unknown;
    try {
      artifactRequestBody(p, opts);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ModelCallError);
    expect(err).toMatchObject({ code: 'no_training_provider' });
  });
});

describe('artifactTurn under FX_FORBID_MODEL_CALLS', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('refuses before touching the database or the network when real model calls are forbidden and no transport is injected', async () => {
    vi.stubEnv('FX_FORBID_MODEL_CALLS', '1');
    // No transport is injected; every other part of the context throws if it is read, so a refusal that touched the database would show as a different error.
    const untouchable = (name: string) => ({
      get: () => {
        throw new Error(`the context must not be touched: ${name}`);
      },
    });
    const ctx = Object.defineProperties({}, { pool: untouchable('pool'), platformOpsPool: untouchable('platformOpsPool'), principal: untouchable('principal'), kek: untouchable('kek') }) as ModelCallCtx;
    await expect(artifactTurn(ctx, { role: 'artifact', ...p, timeoutMs: 1000 })).rejects.toMatchObject({ code: 'forbidden' });
  });
});
