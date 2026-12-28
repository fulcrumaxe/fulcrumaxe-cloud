// What the screens say and offer while the engine takes nothing new (packages/db/src/forgeIntake.ts). The server refuses each of these either way.
import { describe, expect, it, vi } from "vitest";

vi.mock("../shell/core/cloud-live.js", () => ({ on: () => () => {}, onRefresh: () => () => {} }));
const SENTENCE = "New engine projects, engine plans and servers are not offered. What you already have keeps working.";
globalThis.window = { FULC: { register: () => {} }, FULCSurfaces: { engineClosed: () => SENTENCE } };
const { engineModel } = await import("../apps/budget-billing/budget-billing-app.js");
const { placeRefusal } = await import("../apps/onboarding/onboarding-engine.js");

const BODY = { offered: true, price_usd_month: 17, paid_quantity: 3, live_count: 2, min_quantity: 2, max_quantity: 100, ended_at: null, can_change: true };

describe("the engine takes nothing new", () => {
  it("Budget & billing offers neither Choose plan nor +, and keeps lowering and the portal", () => {
    for (const state of ["none", "ended"]) {
      const m = engineModel({ ...BODY, state }, { closed: SENTENCE });
      expect(m.choose).toBeFalsy();
      expect(m.lines).toContain(SENTENCE);
      expect(m.lines.join(" ")).not.toMatch(/Choose plan/);
    }
    const active = engineModel({ ...BODY, state: "active" }, { closed: SENTENCE });
    expect(active.plus).toBeUndefined();
    expect(active.minus).toEqual({ disabled: false });
    const late = engineModel({ ...BODY, state: "past_due" }, { closed: SENTENCE });
    expect(late).toMatchObject({ portal: true, minus: { disabled: false } });
    expect(late.plus).toBeUndefined();
  });

  it("with no sentence the row is as before", () => {
    expect(engineModel({ ...BODY, state: "none" })).toMatchObject({ choose: true });
    expect(engineModel({ ...BODY, state: "active" }).plus).toEqual({ disabled: false });
  });

  it("a refused place or move says the sentence and offers no purchase", () => {
    for (const code of ["engine_quantity", "plan_required", "plan_ended", "forge_closed"]) {
      const r = placeRefusal({ code, status: 402 }, "acme/web");
      expect(r.text).toContain(SENTENCE);
      expect(r.text).not.toMatch(/Add an engine|Pick the Engine plan/);
      expect(r.also).toBeFalsy();
    }
  });
});
