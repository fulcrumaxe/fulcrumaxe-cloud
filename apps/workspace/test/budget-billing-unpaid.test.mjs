// apps/workspace/test/budget-billing-unpaid.test.mjs
//
// FU-457: an account with no paid hosted plan sees the entry tier's allowances on Budget & billing. The page says so and never shows the stored plan's
// name for it. `hosted_plan_paid` from GET /budgets is the only thing that tells it from a paid Starter account (both report plan "starter").

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

vi.mock("../shell/core/cloud-live.js", () => ({ on: () => () => {}, onRefresh: () => () => {} }));
globalThis.Node = class {};
globalThis.document = {};
globalThis.window = { FULC: { register: () => {} } };
const { unpaidPlanNote, shownPlanId, noPlanWords, UNPAID_NOTE, NO_PLAN_PAID, PLAN_PENDING, PLAN_UNAVAILABLE } = await import("../apps/budget-billing/budget-billing-app.js");

const UNPAID = { plan: "starter", hosted_plan_paid: false, model_usd_month: 0 };
const PAID_STARTER = { plan: "starter", hosted_plan_paid: true, model_usd_month: 0 };

describe("the unpaid-plan note", () => {
  it("shows for an unpaid account: starter figures apply once a plan is paid, hosted runs are off until then", () => {
    const n = unpaidPlanNote(UNPAID, { owner: true, subscribed: false });
    expect(n.text).toContain("starter figures are what this account gets once a plan is paid");
    expect(n.text).toContain("Hosted runs are off until then");
  });
  it("does not show for a paid Starter account, which reports the same plan id", () => {
    expect(unpaidPlanNote(PAID_STARTER, { owner: true, subscribed: true })).toBeNull();
    expect(unpaidPlanNote(PAID_STARTER, { owner: false })).toBeNull();
  });
  it("says nothing while the budgets are unread or lack the field", () => {
    expect(unpaidPlanNote(undefined, { owner: true })).toBeNull();
    expect(unpaidPlanNote({ plan: "starter" }, { owner: true })).toBeNull();
  });
  it("an admin (not an owner) is told to ask an owner, with no control", () => {
    const n = unpaidPlanNote(UNPAID, { owner: false, subscribed: true });
    expect(n.text.endsWith("Ask an owner to choose a plan.")).toBe(true);
    expect(n.portal).toBe(false);
  });
  it("an owner is pointed at the plan list, or at Manage billing (the existing control) when the account holds a subscription", () => {
    const fresh = unpaidPlanNote(UNPAID, { owner: true, subscribed: false });
    expect(fresh.text.endsWith(UNPAID_NOTE.owner)).toBe(true);
    expect(fresh.text).not.toContain("Ask an owner");
    expect(fresh.portal).toBe(false);
    const engineOnly = unpaidPlanNote(UNPAID, { owner: true, subscribed: true });
    expect(engineOnly.text.endsWith(UNPAID_NOTE.ownerPortal)).toBe(true);
    expect(engineOnly.portal).toBe(true);
  });
  it("a partner-billed owner gets no pointer to a control the page does not offer", () => {
    const n = unpaidPlanNote(UNPAID, { owner: true, subscribed: true, partnerBilled: true });
    expect(n.text).toBe(UNPAID_NOTE.base);
    expect(n.portal).toBe(false);
  });
});

describe("the plan name shown", () => {
  it("never names the stored plan for an unpaid account", () => {
    expect(shownPlanId(UNPAID)).toBeNull();
    expect(shownPlanId({ hosted_plan_paid: false, plan: "team" })).toBeNull();
    expect(NO_PLAN_PAID).not.toMatch(/starter|team|scale|engine/i);
  });
  it("names the budgets' plan for a paid account", () => {
    expect(shownPlanId(PAID_STARTER)).toBe("starter");
    expect(shownPlanId({ plan: "team", hosted_plan_paid: true })).toBe("team");
  });
  it("never falls back to the account's stored plan while the budgets are unread or failed", () => {
    expect(shownPlanId(undefined, { plan: "scale" })).toBeNull();
    expect(shownPlanId(null, { plan: "scale" })).toBeNull();
    expect(noPlanWords(undefined, false)).toBe(PLAN_PENDING);
    expect(noPlanWords(undefined, true)).toBe(PLAN_UNAVAILABLE);
    expect(noPlanWords(UNPAID, false)).toBe(NO_PLAN_PAID);
    for (const w of [PLAN_PENDING, PLAN_UNAVAILABLE]) expect(w).not.toMatch(/starter|team|scale|engine/i);
  });
});

describe("the page source", () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "apps", "budget-billing", "budget-billing-app.js"), "utf8");
  it("draws the note as text nodes (h with a string child), never as markup", () => {
    expect(src).not.toMatch(/innerHTML|insertAdjacentHTML/);
    expect(src).toContain('h("p", { "data-testid": "bb-unpaid-text" }, note.text)');
  });
  it("reads the stored plan name in one place only", () => {
    const uses = src.split("\n").filter((l) => /\ba\.plan\b|state\.account\.plan\b/.test(l));
    expect(uses).toEqual([]);
  });
});
