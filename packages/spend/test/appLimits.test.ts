import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetPlanDataCache } from '@fx/plan-data';
import { appBackendLimitFor, customAppLimitFor, type AppLimitAccount } from '../src/plans.js';

const paid = (plan: string) => ({ plan, hosted_plan_paid: true });
const unpaid = (plan: string) => ({ plan, hosted_plan_paid: false });
const both = (a: AppLimitAccount) => [customAppLimitFor(a), appBackendLimitFor(a)];

// D#473 FA-01.2: the custom-app caps read 0 when the plan data lacks them, so a missing figure is never an unlimited one.
const fixtureText = readFileSync(new URL('../../plan-data/fixtures/plan-data.fixture.json', import.meta.url), 'utf8');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

const saved = process.env.FX_PLAN_DATA;
beforeEach(() => resetPlanDataCache());
afterEach(() => {
  if (saved === undefined) delete process.env.FX_PLAN_DATA;
  else process.env.FX_PLAN_DATA = saved;
  resetPlanDataCache();
});

function use(mutate: (data: Json) => void): void {
  const data: Json = JSON.parse(fixtureText);
  mutate(data);
  process.env.FX_PLAN_DATA = JSON.stringify(data);
  resetPlanDataCache();
}

describe('custom app limits from the plan data', () => {
  it('paid starter, team and scale each read the figure', () => {
    use((d) => {
      for (const p of ['starter', 'team', 'scale']) {
        d.plans[p].customAppLimit = 7;
        d.plans[p].appBackendLimit = 7;
      }
    });
    for (const plan of ['starter', 'team', 'scale']) expect(both(paid(plan)), plan).toEqual([7, 7]);
  });

  it('an account that is not paid reads 0 with every plan id, whatever the data says', () => {
    use((d) => {
      for (const p of ['starter', 'team', 'scale']) {
        d.plans[p].customAppLimit = 7;
        d.plans[p].appBackendLimit = 7;
      }
    });
    for (const plan of ['starter', 'team', 'scale']) {
      expect(both(unpaid(plan)), plan).toEqual([0, 0]);
      expect(both({ plan, hosted_plan_paid: null }), plan).toEqual([0, 0]);
      expect(both({ plan, hosted_plan_paid: undefined }), plan).toEqual([0, 0]);
    }
  });

  it('a paid account reads 0 when the plan data is not available', () => {
    process.env.FX_PLAN_DATA = 'not json';
    resetPlanDataCache();
    expect(both(paid('starter'))).toEqual([0, 0]);
  });

  it('read 0 when the plan carries neither figure', () => {
    use(() => undefined);
    expect(both(paid('team'))).toEqual([0, 0]);
  });

  it('read 0 when the figure is 0', () => {
    use((d) => {
      d.plans.starter.customAppLimit = 0;
      d.plans.starter.appBackendLimit = 0;
    });
    expect(both(paid('starter'))).toEqual([0, 0]);
  });

  it('read the figure when it is set, per plan and per field', () => {
    use((d) => {
      d.plans.team.customAppLimit = 7;
      d.plans.team.appBackendLimit = 7;
      d.plans.scale.customAppLimit = 5;
    });
    expect(both(paid('team'))).toEqual([7, 7]);
    expect(both(paid('scale'))).toEqual([5, 0]);
    expect(customAppLimitFor(paid('starter'))).toBe(0);
  });

  it('read 0 for a plan the data does not define, including inherited keys', () => {
    use((d) => {
      d.plans.team.customAppLimit = 7;
    });
    for (const plan of ['enterprise', 'constructor', '__proto__', '']) expect(both(paid(plan))).toEqual([0, 0]);
  });

  it('read 0 when the plan data is not available at all', () => {
    process.env.FX_PLAN_DATA = 'not json';
    resetPlanDataCache();
    expect(both(paid('team'))).toEqual([0, 0]);
  });

  it('read 0 when the figure is not a whole number, so a bad figure never loads as a limit', () => {
    use((d) => {
      d.plans.team.customAppLimit = -1;
    });
    expect(customAppLimitFor(paid('team'))).toBe(0);
    use((d) => {
      d.plans.team.appBackendLimit = 1.5;
    });
    expect(appBackendLimitFor(paid('team'))).toBe(0);
  });
});

// FU-571 (owner ruling 12-12): an account paying for the Engine plan with no hosted plan reads the entry tier's figures.
describe('custom app limits: the Engine-only account', () => {
  const engine = (plan: string) => ({ plan, hosted_plan_paid: false, engine_plan_paid: true });
  const setup = () =>
    use((d) => {
      d.plans.starter.customAppLimit = 2;
      d.plans.starter.appBackendLimit = 1;
      d.plans.team.customAppLimit = 9;
      d.plans.team.appBackendLimit = 8;
    });

  it('truth table: unpaid 0, hosted only its plan, Engine only the entry tier, both the hosted plan, a missing fact 0', () => {
    setup();
    expect(both({ plan: 'team', hosted_plan_paid: false, engine_plan_paid: false })).toEqual([0, 0]);
    expect(both({ plan: 'team', hosted_plan_paid: true, engine_plan_paid: false })).toEqual([9, 8]);
    expect(both(engine('team'))).toEqual([2, 1]);
    expect(both({ plan: 'team', hosted_plan_paid: true, engine_plan_paid: true })).toEqual([9, 8]);
    expect(both({ plan: 'team', hosted_plan_paid: false })).toEqual([0, 0]);
    expect(both({ plan: 'team', hosted_plan_paid: null, engine_plan_paid: null })).toEqual([0, 0]);
    expect(both({ plan: 'team', hosted_plan_paid: undefined, engine_plan_paid: undefined })).toEqual([0, 0]);
  });

  it('only a literal true counts as paid', () => {
    setup();
    expect(both({ plan: 'starter', hosted_plan_paid: false, engine_plan_paid: 1 as unknown as boolean })).toEqual([0, 0]);
  });

  it('reads 0 when the entry tier carries no figure, or the plan data is unavailable', () => {
    use((d) => {
      d.plans.team.customAppLimit = 9;
    });
    expect(both(engine('team'))).toEqual([0, 0]);
    process.env.FX_PLAN_DATA = 'not json';
    resetPlanDataCache();
    expect(both(engine('team'))).toEqual([0, 0]);
  });
});
