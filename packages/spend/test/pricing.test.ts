import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { resetPlanDataCache } from '@fx/plan-data';
import { computeBackendModelUsd, isPriced } from '../src/tables/index.js';
import {
  claudeModelIds,
  claudePricing,
  computeComputeUsd,
  computeModelUsd,
  isClaudeModelId,
  pricingFetchedAt,
  sandboxRates,
} from '../src/pricing.js';

// The plan data under test is the public scaled fixture (FX_PLAN_DATA, set by the test setup): invented figures.
describe('pricing: model rates read from the plan data', () => {
  it('claudePricing is the fixture table, one entry per model', () => {
    expect(claudeModelIds().sort()).toEqual(['haiku-4.5', 'opus-5', 'sonnet-5']);
    expect(claudePricing()['opus-5']).toMatchObject({
      inputUsdPerMTok: 5.5,
      outputUsdPerMTok: 27.5,
      cacheWriteUsdPerMTok: 6.9,
      cacheReadUsdPerMTok: 0.55,
    });
    expect(pricingFetchedAt()).toBe('2000-01-01');
  });

  it('isClaudeModelId is an own-property check', () => {
    expect(isClaudeModelId('sonnet-5')).toBe(true);
    expect(isClaudeModelId('gpt-5.3-codex')).toBe(false);
    expect(isClaudeModelId('constructor')).toBe(false);
  });

  it('computeModelUsd sums input + output + cache write + cache read at the model rate', () => {
    const usd = computeModelUsd('opus-5', {
      inputTokens: 1_000_000,
      outputTokens: 200_000,
      cacheWriteTokens: 100_000,
      cacheReadTokens: 4_000_000,
    });
    // 1*5.5 + 0.2*27.5 + 0.1*6.9 + 4*0.55 = 5.5 + 5.5 + 0.69 + 2.2
    expect(usd).toBeCloseTo(13.89, 4);
  });

  it('computeModelUsd treats missing cache fields as zero', () => {
    expect(computeModelUsd('haiku-4.5', { inputTokens: 1_000_000, outputTokens: 0 })).toBeCloseTo(1.1, 4);
  });
});

describe('pricing: sandbox compute rates', () => {
  it('sandboxRates is the fixture', () => {
    expect(sandboxRates()).toEqual({ cpuUsdPerHour: 0.36, memUsdPerGbHour: 0.06, dataTransferUsdPerGb: 0.2 });
  });

  it('computeComputeUsd uses the per-hour rates', () => {
    // 1 hour, 2 vCPU, 4 GB = 2*0.36 + 4*0.06 = 0.96
    expect(computeComputeUsd(3600, 2, 4)).toBeCloseTo(0.96, 4);
  });

  it('scales linearly with seconds', () => {
    const full = computeComputeUsd(3600, 2, 4);
    expect(computeComputeUsd(1800, 2, 4)).toBeCloseTo(full / 2, 4);
  });
});

describe("a pricing-only 'sonnet-5.5' row is not a model id", () => {
  const saved = process.env.FX_PLAN_DATA;
  afterEach(() => {
    if (saved === undefined) delete process.env.FX_PLAN_DATA;
    else process.env.FX_PLAN_DATA = saved;
    resetPlanDataCache();
  });
  const withRow = (): void => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const d: any = JSON.parse(readFileSync(new URL('../../plan-data/fixtures/plan-data.fixture.json', import.meta.url), 'utf8'));
    d.pricing.claude['sonnet-5.5'] = { ...d.pricing.claude['opus-5'], inputUsdPerMTok: 900, outputUsdPerMTok: 900, cacheWriteUsdPerMTok: 900, cacheReadUsdPerMTok: 900 };
    process.env.FX_PLAN_DATA = JSON.stringify(d);
    resetPlanDataCache();
  };

  it('claudeModelIds stays the three ids and isClaudeModelId refuses the key', () => {
    withRow();
    expect(claudePricing()).toHaveProperty(['sonnet-5.5']);
    expect(claudeModelIds().sort()).toEqual(['haiku-4.5', 'opus-5', 'sonnet-5']);
    expect(isClaudeModelId('sonnet-5.5')).toBe(false);
    expect(isClaudeModelId('opus-5')).toBe(true);
  });

  it('the dearest-model pick (the sandbox target reduce over claudeModelIds) is unchanged, even with a dearer 5.5 row', () => {
    const usage = { inputTokens: 1e6, outputTokens: 1e6, cacheWriteTokens: 1e6, cacheReadTokens: 1e6 };
    const dearest = (): string => claudeModelIds().reduce((a, b) => (computeModelUsd(b, usage) > computeModelUsd(a, usage) ? b : a));
    const before = dearest();
    withRow();
    expect(dearest()).toBe(before);
  });
});

describe("the Visual QA vision model's pricing-only row", () => {
  const saved = process.env.FX_PLAN_DATA;
  afterEach(() => {
    if (saved === undefined) delete process.env.FX_PLAN_DATA;
    else process.env.FX_PLAN_DATA = saved;
    resetPlanDataCache();
  });
  const withRow = (): void => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const d: any = JSON.parse(readFileSync(new URL('../../plan-data/fixtures/plan-data.fixture.json', import.meta.url), 'utf8'));
    d.pricing.claude['deepseek-v4-flash-vision'] = { inputUsdPerMTok: 0.22, outputUsdPerMTok: 0.65, cacheWriteUsdPerMTok: 0.22, cacheReadUsdPerMTok: 0.22, cacheRatesProvisional: true };
    process.env.FX_PLAN_DATA = JSON.stringify(d);
    resetPlanDataCache();
  };

  it('is unpriced until the plan data carries the row, and an unknown id stays unpriced', () => {
    expect(isPriced('claude-code', 'deepseek-v4-flash-vision')).toBe(false);
    withRow();
    expect(isPriced('claude-code', 'deepseek-v4-flash-vision')).toBe(true);
    expect(isPriced('claude-code', 'deepseek-v4-flash-vision-x')).toBe(false);
    expect(isPriced('claude-code', 'constructor')).toBe(false);
  });

  it('costs 0.22 USD per million input tokens and 0.65 per million output tokens, and is not a selectable model id', () => {
    withRow();
    expect(computeBackendModelUsd('claude-code', 'deepseek-v4-flash-vision', { inputTokens: 1_000_000, outputTokens: 0 })).toBeCloseTo(0.22, 4);
    expect(computeBackendModelUsd('claude-code', 'deepseek-v4-flash-vision', { inputTokens: 0, outputTokens: 1_000_000 })).toBeCloseTo(0.65, 4);
    expect(claudeModelIds().sort()).toEqual(['haiku-4.5', 'opus-5', 'sonnet-5']);
    expect(isClaudeModelId('deepseek-v4-flash-vision')).toBe(false);
  });
});
