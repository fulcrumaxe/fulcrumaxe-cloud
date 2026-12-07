import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';

const turn = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock('@fx/model-call', async (orig) => ({ ...(await orig<typeof import('@fx/model-call')>()), artifactTurn: turn.fn }));
vi.mock('@fx/model-connection', async (orig) => ({ ...(await orig<typeof import('@fx/model-connection')>()), envKekSource: () => ({}) }));
vi.mock('../src/sse/pools.js', () => ({ platformOpsPool: () => ({}) }));

const { runModelCall } = await import('../src/appBridge/model.js');
const { ModelCallError } = await import('@fx/model-call');

/** AR-04: whether a request may have left decides whether the call is recorded as sent (an `error` row) or refused. */
describe('runModelCall: sent or not', () => {
  const run = () => runModelCall({} as Pool, 'acct', 'user', { prompt: 'p', system: 's', maxTokens: 10 });
  it('no_training_provider thrown before any request (no HTTP status) is not sent; the gateway\'s own answer (with a status) is', async () => {
    turn.fn.mockRejectedValueOnce(new ModelCallError('no_training_provider', 'guard'));
    expect(await run()).toMatchObject({ ok: false, sent: false, error: { code: 'no_training_provider' } });
    turn.fn.mockRejectedValueOnce(new ModelCallError('no_training_provider', 'gateway', 400, undefined, 'text'));
    expect(await run()).toMatchObject({ ok: false, sent: true, error: { code: 'no_training_provider' } });
  });
  it('a wrong key kind and an unpriced model are not sent; a provider failure is', async () => {
    turn.fn.mockRejectedValueOnce(new ModelCallError('unsupported_provider', 'x'));
    expect(await run()).toMatchObject({ sent: false, error: { code: 'wrong_key_kind' } });
    turn.fn.mockRejectedValueOnce(new ModelCallError('unpriced_model', 'x'));
    expect(await run()).toMatchObject({ sent: false, error: { code: 'unpriced_model' } });
    turn.fn.mockRejectedValueOnce(new ModelCallError('http_error', 'x', 500));
    expect(await run()).toMatchObject({ sent: true, error: { code: 'provider_error' } });
  });
});
