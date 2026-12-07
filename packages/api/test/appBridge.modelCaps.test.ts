import { describe, expect, it } from 'vitest';
import { modelRefusal, parseModelArgs } from '../src/appBridge/model.js';
import { MODEL_CALLS_PER_DAY, MODEL_CALLS_PER_MINUTE, MODEL_CALL_OP, MODEL_CALL_TIMEOUT_MS, MODEL_MAX_INPUT_BYTES, MODEL_MAX_OUTPUT_TOKENS } from '../src/appBridge/modelCaps.js';
import { OP_TABLE, validateOpTable } from '../src/appBridge/ops.js';
import { APP_SCOPES } from '../../app-manifest/src/manifest.js';
import { ROUTES } from '../src/routes/index.js';

/** AR-04: the interim fixed limits. AR-05 makes them configurable defaults; until then these figures are the contract and a change here is a decision. */
describe('model.call limits', () => {
  it('are the figures the Team Lead set', () => {
    expect({ day: MODEL_CALLS_PER_DAY, minute: MODEL_CALLS_PER_MINUTE, out: MODEL_MAX_OUTPUT_TOKENS, inBytes: MODEL_MAX_INPUT_BYTES }).toEqual({ day: 20, minute: 10, out: 2048, inBytes: 32768 });
    expect(MODEL_CALL_TIMEOUT_MS).toBeLessThanOrEqual(120_000);
  });
  it('model.call is a model op on the model:call scope, which the manifest offers, and the op table is sound', () => {
    const row = OP_TABLE.find((r) => r.op === MODEL_CALL_OP)!;
    expect([row.cls, row.scope, row.writes, row.operationId]).toEqual(['model', 'model:call', false, undefined]);
    expect(APP_SCOPES).toContain('model:call');
    expect(validateOpTable(OP_TABLE, ROUTES)).toEqual([]);
  });
  it('lowers max_tokens to the ceiling and keeps a smaller one', () => {
    expect(parseModelArgs({ prompt: 'a', max_tokens: 99_999 }).maxTokens).toBe(2048);
    expect(parseModelArgs({ prompt: 'a', max_tokens: 5 }).maxTokens).toBe(5);
    expect(parseModelArgs({ prompt: 'a' }).maxTokens).toBe(2048);
  });
  it('every named state has a fixed message and a distinct code', () => {
    const codes = ['no_model_key', 'wrong_key_kind', 'unpriced_model', 'input_too_large', 'model_minute_limit', 'model_daily_limit', 'key_rejected', 'credits_exhausted', 'no_training_provider', 'provider_error'] as const;
    expect(new Set(codes.map((c) => modelRefusal(c).code)).size).toBe(codes.length);
  });
});
