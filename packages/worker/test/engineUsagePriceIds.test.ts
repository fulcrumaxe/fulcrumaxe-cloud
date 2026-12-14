import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readEngineUsage } from "@fx/core/src/engine/read.js";
import { RUNNER_USAGE_NOTE } from "@fx/core/src/runs/runnerUsage.js";
import { loadPlanData, resetPlanDataCache } from "@fx/plan-data";
import { computeUsd, priceFor, pricingFetchedAt } from "@fx/spend";
import { recordEngineUsage, type EngineUsageSubject } from "../src/engineUsage.js";
import { priceUsageTotals } from "../src/runnerUsage.js";

const tokens = { input_tokens: "1000", output_tokens: "200", cache_read_tokens: "5000", cache_write_tokens: "300" };
const totals = (model: string | null) => ({ model, ...tokens });

describe("engine usage is priced from the model id the CLI reports", () => {
  // The public test plan data has no sonnet-5.5 row (it is optional), so this suite adds one, priced at twice sonnet-5's so a wrong key shows in the figure.
  const saved = process.env.FX_PLAN_DATA;
  beforeAll(() => {
    const data = JSON.parse(saved!) as { pricing: { claude: Record<string, Record<string, number>> } };
    const base = data.pricing.claude["sonnet-5"]!;
    data.pricing.claude["sonnet-5.5"] = Object.fromEntries(Object.entries(base).map(([k, v]) => [k, typeof v === "number" ? v * 2 : v]));
    data.pricing.claude["opus-5.5"] = Object.fromEntries(Object.entries(data.pricing.claude["opus-5"]!).map(([k, v]) => [k, typeof v === "number" ? v * 3 : v]));
    delete data.pricing.claude["opus-4.8"];
    process.env.FX_PLAN_DATA = JSON.stringify(data);
    resetPlanDataCache();
  });
  afterAll(() => {
    process.env.FX_PLAN_DATA = saved;
    resetPlanDataCache();
  });

  it("prices claude-sonnet-5-5 with the sonnet-5.5 row", () => {
    const rate = priceFor("claude-code", "sonnet-5.5");
    expect(rate, "the test plan data carries a sonnet-5.5 row").toBeDefined();
    const want = computeUsd(rate!, { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 5000, cacheWriteTokens: 300 });
    expect(priceUsageTotals(totals("claude-sonnet-5-5"))).toEqual({ usd: want, version: pricingFetchedAt() });
    expect(priceUsageTotals(totals("sonnet-5.5"))?.usd).toBe(want);
    expect(want).not.toBe(priceUsageTotals(totals("claude-sonnet-5"))!.usd);
  });

  it("D#587 bug 109: prices claude-opus-5-5 with the opus-5.5 row, never with opus-5's, and a model with no row stays unpriced", () => {
    const rate = priceFor("claude-code", "opus-5.5");
    expect(rate, "the test plan data carries an opus-5.5 row").toBeDefined();
    const want = computeUsd(rate!, { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 5000, cacheWriteTokens: 300 });
    expect(priceUsageTotals(totals("claude-opus-5-5"))).toEqual({ usd: want, version: pricingFetchedAt() });
    expect(want).not.toBe(priceUsageTotals(totals("claude-opus-5"))!.usd);
    expect(priceUsageTotals(totals("claude-haiku-5-5"))).toBeNull(); // no haiku-5.5 row in this data
  });

  it("leaves an id with no price row unpriced, and never prices it as a sibling", () => {
    const claude = loadPlanData().pricing.claude as Record<string, unknown>;
    expect(claude["opus-4.8"]).toBeUndefined();
    expect(priceUsageTotals(totals("claude-opus-4-8"))).toBeNull();
    expect(priceUsageTotals(totals("claude-mystery-1"))).toBeNull();
    expect(priceUsageTotals(totals(null))).toBeNull();
  });

  it("recordEngineUsage stores a figure for a CLI id and skips an unpriced one", async () => {
    const calls: unknown[][] = [];
    const client = { query: async (_sql: string, args: unknown[]) => void calls.push(args) } as unknown as PoolClient;
    const subjects: EngineUsageSubject[] = [
      { subject_kind: "agent", subject_id: "a1", ...totals("claude-sonnet-5-5") },
      { subject_kind: "tick", subject_id: "t1", ...totals("claude-opus-4-8") },
    ];
    await recordEngineUsage(client, { accountId: "acc", sessionId: "sess", subjects });
    expect(calls).toHaveLength(1);
    expect(calls[0]![3]).toBe("a1");
    expect(typeof calls[0]![4]).toBe("number");
  });

  it("the Cost read shows a priced row as a figure and an unpriced one with the honest note", async () => {
    const priced = priceUsageTotals(totals("claude-sonnet-5-5"))!;
    const row = (id: string, model: string, figure: number | null) => ({
      subject_kind: "agent", subject_id: id, session_id: "s", model, credential_mode: "subscription", source_seqs: ["1"],
      input: "1000", output: "200", cache_read: "5000", cache_write: "300", usd: figure === null ? null : String(figure), price_table_version: figure === null ? null : priced.version,
    });
    const client = {
      query: async (sql: string) => ({ rows: sql.includes("engine_agent_usage u") ? [row("a1", "claude-sonnet-5-5", priced.usd), row("t1", "claude-opus-4-8", null)] : [] }),
    } as unknown as PoolClient;
    const out = await readEngineUsage(client, { from: new Date(0), to: new Date(), repoId: null });
    expect(out.rows[0]).toMatchObject({ state: "recorded", note: null, api_equivalent_usd: priced.usd });
    expect(out.rows[1]).toMatchObject({ state: "not_priced", note: RUNNER_USAGE_NOTE.not_priced, api_equivalent_usd: null });
    expect(out.total_api_equivalent_usd).toBeGreaterThan(0);
  });
});
