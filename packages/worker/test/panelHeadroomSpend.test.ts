import { describe, expect, it } from "vitest";
import { headroomSpendFor } from "../src/panelHeadroom.js";

const spend = { purpose: "run" as const, trigger: "foreground" as const, estimateModelUsd: 5, estimateComputeUsd: 1, plan: "starter" as const, monthlyModelBudgetUsd: 0, perSpawnCapUsd: 5 };

describe("headroomSpendFor follows the seat's rule", () => {
  it("an operator's run reserves no model money", () => {
    expect(headroomSpendFor(spend, true)).toMatchObject({ estimateModelUsd: 0, modelBrokeredBy: "operator_subscription" });
  });
  it("an operator's preview reserves none either, as admit does", () => {
    const preview = { ...spend, purpose: "preview" as const };
    expect(headroomSpendFor(preview, true)).toMatchObject({ estimateModelUsd: 0, modelBrokeredBy: "operator_subscription" });
  });
  it("anyone else is asked as the seat resolved", () => {
    expect(headroomSpendFor(spend, false)).toBe(spend);
  });
});
