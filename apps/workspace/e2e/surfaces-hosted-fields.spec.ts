// apps/workspace/e2e/surfaces-hosted-fields.spec.ts
//
// D#893 PR-8b: the hosted parts inside the engine apps are there only for an account that has the product area behind them. Two accounts, answered at
// /api/entitlements/me, on every project (desktop, phone, tablet):
//   - engine-only: no Fleet tab in Machines, no auto-merge rows in a repo's settings, no plan row, plan list, model or compute budgets or public-figures switch in
//     Budget & Billing (and neither the budgets nor the plan list is even asked for), and no assistant panel on a run. What the engine has stays: the Machines and
//     Servers tabs, the repo's other settings, the engine row and the engine's own figure in Budget & Billing, the run itself;
//   - all-on: the same parts are all there.
// The shell reads the answer; the apps never decide a surface themselves.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { test, expect, type Page, type Route } from "@playwright/test";
import { bootToDesktop } from "./helpers/boot";

const DIR = dirname(fileURLToPath(import.meta.url));
const V1 = join(DIR, "..", "..", "..", "packages", "api", "fixtures", "v1");
const fixture = (...p: string[]) => JSON.parse(readFileSync(join(V1, ...p), "utf8"));
const PLANS = JSON.parse(readFileSync(join(DIR, "plans-fixture.json"), "utf8"));
const CSP = "script-src 'self'; object-src 'none'; base-uri 'self'; require-trusted-types-for 'script'; trusted-types 'none'";

const ALL_KEYS = ["engine", "pipeline", "assistant", "memory", "sitekit", "partners", "vercel", "developer_api", "hosted_plans", "compute"];
const surfaces = (on: string[]) => Object.fromEntries(ALL_KEYS.map((k) => [k, k === "engine" || on.includes(k)]));
const ENGINE_ONLY = surfaces([]);
const ALL_ON = surfaces(ALL_KEYS);
const json = (route: Route, status: number, body: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
const win = (id: string) => `#windows-container .fulc-window[data-app-id="${id}"]`;
const wm = (page: Page, id: string) => page.evaluate((i) => (window as unknown as { FULCWM: Record<string, (id: string) => void> }).FULCWM.open(i), id);

/** Boot with the entitlements answer given, and count the requests the hosted parts would make. */
async function boot(page: Page, answer: Record<string, boolean>, mock: (page: Page) => Promise<void> = async () => {}): Promise<{ asked: string[]; errors: string[] }> {
  const asked: string[] = [];
  const errors: string[] = [];
  page.on("console", (m) => m.type() === "error" && !m.text().startsWith("Failed to load resource") && errors.push(m.text()));
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  await page.route((u) => u.pathname === "/", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, headers: { ...res.headers(), "content-security-policy": CSP } });
  });
  await page.route("**/api/v1/events", (route) => route.fulfill({ status: 200, contentType: "text/event-stream", body: "event: idle\ndata: {}\n\n" }));
  await page.route((u) => u.pathname === "/api/entitlements/me", (route) => json(route, 200, { default: "allow", entitlements: {}, surfaces: answer }));
  await page.route((u) => u.pathname === "/api/machines", (route) => json(route, 200, { machines: [] }));
  await page.route((u) => u.pathname === "/api/cloud/auth/me", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), is_admin: true } });
  });
  page.on("request", (r) => asked.push(new URL(r.url()).pathname));
  await mock(page);
  await bootToDesktop(page);
  return { asked, errors };
}

test.describe("D#893 PR-8b: Machines Fleet tab", () => {
  const mock = async (page: Page) => {
    await page.route((u) => u.pathname === "/api/runners", (route) => json(route, 500, { error: { code: "boom", message: "x", request_id: "r" } }));
  };

  test("engine-only: Machines and Servers tabs only, and the arrow keys wrap between those two", async ({ page }) => {
    await boot(page, ENGINE_ONLY, mock);
    await wm(page, "runners");
    const w = page.locator(win("runners"));
    await expect(w.locator('[data-testid="runners-tab-machines"]')).toBeVisible();
    await expect(w.locator('[data-testid="runners-tab-servers"]')).toBeVisible();
    await expect(w.locator('[data-testid="runners-tab-fleet"]')).toHaveCount(0);
    await w.locator('[data-testid="runners-tab-servers"]').focus();
    await page.keyboard.press("ArrowRight");
    await expect(w.locator('[data-testid="runners-tab-machines"]')).toHaveAttribute("aria-selected", "true");
  });

  test("all-on: the Fleet tab is there and opens", async ({ page }) => {
    await boot(page, ALL_ON, mock);
    await wm(page, "runners");
    const w = page.locator(win("runners"));
    await expect(w.locator('[data-testid="runners-tab-fleet"]')).toBeVisible();
    await w.locator('[data-testid="runners-tab-fleet"]').click();
    await expect(w.locator('[data-testid="runners-tab-fleet"]')).toHaveAttribute("aria-selected", "true");
  });
});

test.describe("D#893 PR-8b: Repos auto-merge rows", () => {
  const REPOS = fixture("listRepos", "200-page.json");
  const SETTINGS = fixture("getRepoSettings", "200-ok.json");
  const mock = async (page: Page) => {
    await page.route("**/api/v1/repos**", (route) => json(route, 200, new URL(route.request().url()).pathname.endsWith("/settings") ? SETTINGS : REPOS));
  };
  const open = async (page: Page) => {
    await wm(page, "repos");
    const w = page.locator(win("repos"));
    await expect(w.locator('[data-testid="repos-open"]').first()).toBeVisible();
    await w.locator('[data-testid="repos-open"]').first().click();
    await expect(w.locator('[data-testid="repos-remove-open"]')).toBeVisible(); // the settings are drawn
    return w;
  };

  test("engine-only: no auto-merge toggle, no outside-contributor guard and no local-review auto-merge control; the rest of the settings stay", async ({ page }) => {
    const { errors } = await boot(page, ENGINE_ONLY, mock);
    const w = await open(page);
    await expect(w.locator('[data-testid="repos-auto-merge"]')).toHaveCount(0);
    await expect(w.locator('[data-testid="repos-guard"]')).toHaveCount(0);
    await expect(w.locator('[data-testid="repos-automerge"]')).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("all-on: the auto-merge and guard toggles are there", async ({ page }) => {
    await boot(page, ALL_ON, mock);
    const w = await open(page);
    await expect(w.locator('[data-testid="repos-auto-merge"]')).toBeVisible();
    await expect(w.locator('[data-testid="repos-guard"]')).toBeVisible();
  });
});

test.describe("D#893 PR-8b: Budget & Billing hosted parts", () => {
  const ACCOUNT = fixture("getAccount", "200-ok.json");
  /** What GET /api/plans answers an account without hosted plans: no list, the engine plan, and who the viewer is. */
  const enginePlans = (owner: boolean) => ({ plans: [], engine_plan: PLANS.engine_plan ?? { price_usd_month: 17 }, viewer: { is_owner: owner, partner_billed: false } });
  const mock = (usage: unknown, account: Record<string, unknown> = {}, plans: unknown = PLANS) => async (page: Page) => {
    await page.route("**/api/v1/usage", (route) => json(route, 200, usage));
    await page.route("**/api/v1/budgets", (route) => json(route, 200, fixture("getBudgets", "200-ok.json")));
    await page.route("**/api/v1/account", (route) => json(route, 200, { ...ACCOUNT, ...account }));
    await page.route("**/api/v1/billing/engine", (route) => json(route, 200, fixture("getEngineBilling", "200-ok.json")));
    await page.route("**/api/v1/billing/machines", (route) => json(route, 200, fixture("getMachineSpend", "200-ok.json")));
    await page.route("**/api/plans", (route) => json(route, 200, plans));
  };
  const TESTIDS = ["bb-plan", "bb-budget-model", "bb-budget-foreground_compute", "bb-budget-background_compute", "bb-plans", "bb-share", "bb-model-readonly", "bb-reserved-note", "bb-compute-notice"];

  test("engine-only: no plan row, plan list, budgets or public-figures switch, no request for the budgets, and the engine's own figure shows", async ({ page }) => {
    const usage = { ...fixture("getUsage", "200-engine-only.json"), engine_api_equivalent_usd: 12.5 };
    const { asked, errors } = await boot(page, ENGINE_ONLY, mock(usage, {}, enginePlans(true)));
    await wm(page, "budget-billing");
    const w = page.locator(win("budget-billing"));
    await expect(w.locator('[data-testid="bb-engine-value"]')).toHaveText("$12.50");
    await expect(w.locator('[data-testid="bb-status"]')).toBeVisible(); // the billing status stays
    for (const id of TESTIDS) await expect(w.locator(`[data-testid="${id}"]`), id).toHaveCount(0);
    await expect(w.locator('[data-testid="bb-load-error"]')).toBeHidden();
    expect(asked).not.toContain("/api/v1/budgets");
    expect(await w.innerText()).not.toMatch(/undefined|null|NaN|\[object/);
    expect(errors).toEqual([]);
  });

  const engineUsage = () => ({ ...fixture("getUsage", "200-engine-only.json"), engine_api_equivalent_usd: 12.5 });
  const engineOnly = async (page: Page, owner: boolean, account: Record<string, unknown>) => {
    await boot(page, ENGINE_ONLY, mock(engineUsage(), account, enginePlans(owner)));
    await wm(page, "budget-billing");
    const w = page.locator(win("budget-billing"));
    await expect(w.locator('[data-testid="bb-status"]')).toBeVisible();
    return w;
  };

  test("engine-only owner: Manage billing is there (the plan read still says who the viewer is)", async ({ page }) => {
    const w = await engineOnly(page, true, {});
    await expect(w.locator('[data-testid="bb-portal"]')).toBeVisible();
    await expect(w.locator('[data-testid="bb-plans"]')).toHaveCount(0);
  });

  test("engine-only owner: a subscription that ends shows Resume", async ({ page }) => {
    const w = await engineOnly(page, true, { cancel_at_period_end: true });
    await expect(w.locator('[data-testid="bb-resume"]')).toBeVisible();
  });

  test("engine-only owner: a past-due account gets the way to update payment, not 'Ask an owner'; a member is asked to ask an owner", async ({ page }) => {
    const w = await engineOnly(page, true, { status: "past_due" });
    await expect(w.locator('[data-testid="bb-portal"]')).toBeVisible();
    await expect(w.locator('[data-testid="bb-portal-ask"]')).toHaveCount(0);
  });

  test("engine-only member: a past-due account says to ask an owner", async ({ page }) => {
    const w = await engineOnly(page, false, { status: "past_due" });
    await expect(w.locator('[data-testid="bb-portal-ask"]')).toBeVisible();
  });

  test("all-on: the plan row, the three budgets, the plan list and the switch are all there", async ({ page }) => {
    const { asked } = await boot(page, ALL_ON, mock(fixture("getUsage", "200-ok.json")));
    await wm(page, "budget-billing");
    const w = page.locator(win("budget-billing"));
    for (const id of ["bb-plan", "bb-budget-model", "bb-budget-foreground_compute", "bb-budget-background_compute", "bb-plans", "bb-share"]) await expect(w.locator(`[data-testid="${id}"]`), id).toBeVisible();
    expect(asked).toContain("/api/v1/budgets");
    expect(asked).toContain("/api/plans");
  });
});

test.describe("D#893 PR-8b: Runs assistant", () => {
  const RUN = fixture("getRun", "200-running.json");
  const LIST = fixture("listRuns", "200-page.json");
  const mock = async (page: Page) => {
    await page.route((u) => u.pathname.startsWith("/api/v1/runs"), (route) => {
      const p = new URL(route.request().url()).pathname;
      if (p === "/api/v1/runs") return json(route, 200, LIST);
      if (p.endsWith("/events")) return json(route, 200, { data: [], next_cursor: null });
      return json(route, 200, RUN);
    });
    await page.route("**/api/v1/work-items**", (route) => json(route, 200, { data: [], next_cursor: null }));
    await page.route("**/api/v1/assistant/**", (route) => json(route, 200, { data: [], next_cursor: null }));
  };
  const open = async (page: Page) => {
    await wm(page, "runs");
    const w = page.locator(win("runs"));
    await expect(w.locator('[data-testid="runs-row"]').first()).toBeVisible();
    await w.locator('[data-testid="runs-row"]').first().click();
    await expect(w.locator(".runs-back")).toBeVisible();
    return w;
  };

  test("pipeline on, assistant off: the run opens and has no assistant panel", async ({ page }) => {
    const { asked } = await boot(page, surfaces(["pipeline"]), mock);
    const w = await open(page);
    await expect(w.locator('[data-testid="asst"]')).toHaveCount(0);
    expect(asked.filter((p) => p.includes("/assistant"))).toEqual([]);
  });

  test("pipeline and assistant on: the assistant panel is there", async ({ page }) => {
    await boot(page, surfaces(["pipeline", "assistant"]), mock);
    const w = await open(page);
    await expect(w.locator('[data-testid="asst"]')).toBeVisible();
  });
});
