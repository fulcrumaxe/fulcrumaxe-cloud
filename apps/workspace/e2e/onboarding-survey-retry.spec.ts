// apps/workspace/e2e/onboarding-survey-retry.spec.ts
//
// D#845 live bug 6, on the built cloud dist behind fixture-server.mjs. A failed survey says "Try again, or write your own plan", and the plan step now has both: Try again starts the survey again through the survey retry
// route, Write my own plan makes the blank draft. A double click makes one request, a refusal says why beside the buttons (and focus returns to them), a retry that fails again leaves the buttons, and a start moves the step to
// "Reading your code and docs…". The reason in the failure line comes only from `setup.failure_reason`, the closed field the real onboarding read carries (the setup row here is built from the API fixture's own setup shape).
// Every API answer is a page.route() mock; nothing reaches GitHub or a model. Desktop, tablet and phone all run every test.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { bootToDesktop } from "./helpers/boot";
import { engineTrack, withEngine } from "./helpers/onboarding-body";

const DIR = dirname(fileURLToPath(import.meta.url));
const fx = (...p: string[]) => JSON.parse(readFileSync(join(DIR, "..", "..", "..", "packages", "api", "fixtures", "v1", ...p), "utf8"));
const PLANS = JSON.parse(readFileSync(join(DIR, "plans-fixture.json"), "utf8"));
const PLACEHOLDER = /\b(null|undefined|nan)\b/i;
const SETUP = "3c1c0b7e-5f0a-4c1e-9b1f-0a1b2c3d4e5f";
const REPO = "7d1c0b7e-5f0a-4c1e-9b1f-0a1b2c3d4e5f";
const RUN = "9a1c0b7e-5f0a-4c1e-9b1f-0a1b2c3d4e5f";
const UP_TO = { machine: "done", claude: "done", github_app: "done", project: "done" };

type Phase = "failed" | "started";
interface Mock { phase: Phase | "plan"; retries: number; blanks: number; answer: "ok" | "limited" | "slow"; blankAnswer: "ok" | "limited" | "slow"; stillFailed: boolean; reason: string | null; isAdmin: boolean }
const mock = (o: Partial<Mock> = {}): Mock => ({ phase: "failed", retries: 0, blanks: 0, answer: "ok", blankAnswer: "ok", stillFailed: false, reason: "deadline", isAdmin: true, ...o });

async function setup(page: Page, m: Mock) {
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push(e.message));
  await page.route("**/api/cloud/auth/me", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), workspace_access: "no_subscription", is_admin: m.isAdmin } });
  });
  await page.route((u) => u.pathname === "/api/v1/onboarding", (route) => {
    const failed = m.phase === "failed";
    const steps = failed ? engineTrack({ ...UP_TO, plan: "failed" }, { tier: "microvm", code: "survey_failed" }) : engineTrack({ ...UP_TO, plan: "active" }, { tier: "microvm" });
    const body = withEngine(fx("getOnboarding", "200-new.json"), steps);
    // The setup object has exactly the fields the real read returns (the API fixture's own shape, failure_reason included); only values change.
    const real = fx("getOnboarding", "200-setup.json").tracks[1].setup;
    const row = failed
      ? { ...real, id: SETUP, phase: "survey", state: "failed", survey_run_id: RUN, repo_id: REPO, kind: "existing", failure_reason: m.reason }
      : m.phase === "plan"
        ? { ...real, id: SETUP, phase: "plan", state: "ok", survey_run_id: RUN, repo_id: REPO, kind: "existing", failure_reason: null }
        : { ...real, id: SETUP, phase: "survey", state: "started", survey_run_id: RUN, repo_id: REPO, kind: "existing", failure_reason: null };
    return route.fulfill({ json: { ...body, tracks: [body.tracks[0], { ...body.tracks[1], setup: row }] } });
  });
  await page.route((u) => u.pathname === `/api/v1/repos/${REPO}`, (route) => route.fulfill({ json: { id: REPO, full_name: "acme/shop" } }));
  await page.route("**/api/plans", (route) => route.fulfill({ json: { ...PLANS, plans: PLANS.plans, viewer: { is_owner: true, partner_billed: false } } }));
  await page.route((u) => u.pathname === "/api/runners", (route) => route.fulfill({ json: { runners: [] } }));
  await page.route((u) => u.pathname === "/api/machines", (route) => route.fulfill({ json: { machines: [] } }));
  await page.route((u) => u.pathname === `/api/v1/setups/${SETUP}/survey/retry`, async (route) => {
    m.retries++;
    if (m.answer === "limited") return route.fulfill({ status: 429, headers: { "retry-after": "7" }, json: { code: "rate_limited", message: "slow down" } });
    if (m.answer === "slow") await new Promise((r) => setTimeout(r, 600));
    if (!m.stillFailed) m.phase = "started";
    return route.fulfill({ json: { setup_id: SETUP, run_id: RUN } });
  });
  await page.route((u) => u.pathname === `/api/v1/setups/${SETUP}/draft/blank`, async (route) => {
    m.blanks++;
    if (m.blankAnswer === "limited") return route.fulfill({ status: 429, headers: { "retry-after": "7" }, json: { code: "rate_limited", message: "slow down" } });
    if (m.blankAnswer === "slow") await new Promise((r) => setTimeout(r, 600));
    m.phase = "plan";
    return route.fulfill({ json: { discarded: false, blank: true } });
  });
  await page.route((u) => u.pathname === `/api/v1/setups/${SETUP}/draft`, (route) => route.fulfill({ status: 404, json: { code: "not_found", message: "no draft" } }));
  return problems;
}
const ob = (page: Page) => page.locator('.fulc-window[data-app-id="onboarding"]');
const plan = (page: Page) => ob(page).locator('[data-testid="ob-engine-plan"]');
const retry = (page: Page) => plan(page).locator('[data-testid="ob-engine-retry_survey"]');
const blank = (page: Page) => plan(page).locator('[data-testid="ob-engine-blank_survey"]');
const lines = (page: Page) => plan(page).locator('[data-testid="ob-engine-line"]');
const boot = async (page: Page, m: Mock) => { const problems = await setup(page, m); await bootToDesktop(page); return problems; };

test.describe("a failed survey (D#845 live bug 6)", () => {
  test("failed: the failure in words and a Try again button, with no placeholder text and no sideways scroll", async ({ page }) => {
    const m = mock();
    const problems = await boot(page, m);
    await expect(plan(page)).toHaveAttribute("data-state", "failed");
    await expect(lines(page).first()).toHaveText("The survey stopped (it ran past 20 minutes). Try again, or write your own plan");
    await expect(retry(page)).toBeEnabled();
    await expect(blank(page)).toBeEnabled();
    await expect(blank(page)).toHaveText("Write my own plan");
    expect(await plan(page).innerText()).not.toMatch(PLACEHOLDER);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    expect(problems).toEqual([]);
  });

  test("retrying: a double click makes one request, and the step moves on to reading the code", async ({ page }) => {
    const m = mock({ answer: "slow" });
    const problems = await boot(page, m);
    await retry(page).dblclick();
    await expect(plan(page)).toContainText("Reading your code and docs", { timeout: 10_000 });
    expect(m.retries).toBe(1);
    await expect(retry(page)).toHaveCount(0);
    expect(problems).toEqual([]);
  });

  test("retry refused: the wait is said beside the button, which stays, and a later click can succeed", async ({ page }) => {
    const m = mock({ answer: "limited" });
    const problems = await boot(page, m);
    await retry(page).click();
    await expect(lines(page).last()).toHaveText("Just tried. Try again in 7 seconds.");
    await expect(retry(page)).toBeEnabled();
    expect(await plan(page).innerText()).not.toMatch(PLACEHOLDER);
    m.answer = "ok";
    await retry(page).click();
    await expect(plan(page)).toContainText("Reading your code and docs");
    expect(m.retries).toBe(2);
    expect(problems).toEqual([]);
  });

  test("failed again: the step still reads failed after the retry, with the button back", async ({ page }) => {
    const m = mock({ stillFailed: true });
    const problems = await boot(page, m);
    await retry(page).click();
    await expect.poll(() => m.retries).toBe(1);
    await expect(lines(page).first()).toHaveText("The survey stopped (it ran past 20 minutes). Try again, or write your own plan");
    await expect(retry(page)).toBeEnabled();
    expect(m.retries).toBe(1);
    expect(problems).toEqual([]);
  });
  for (const reason of [null, "not_a_known_word"]) {
    test(`reason ${reason === null ? "absent" : "unknown"} reads as plain "The survey stopped." with no placeholder`, async ({ page }) => {
      await boot(page, mock({ reason }));
      await expect(lines(page).first()).toHaveText("The survey stopped. Try again, or write your own plan");
      expect(await plan(page).innerText()).not.toMatch(PLACEHOLDER);
    });
  }

  test("write my own plan: a double click makes one blank draft, and the failed buttons go", async ({ page }) => {
    const m = mock({ blankAnswer: "slow" });
    const problems = await boot(page, m);
    await blank(page).dblclick();
    await expect(blank(page)).toHaveCount(0, { timeout: 10_000 });
    await expect(retry(page)).toHaveCount(0);
    expect(m.blanks).toBe(1);
    expect(m.retries).toBe(0);
    expect(problems).toEqual([]);
  });

  test("write my own plan refused: the wait is said, the buttons stay, and focus returns to a survey button", async ({ page }) => {
    const m = mock({ blankAnswer: "limited" });
    const problems = await boot(page, m);
    await blank(page).click();
    await expect(lines(page).last()).toHaveText("Just tried. Try again in 7 seconds.");
    await expect(blank(page)).toBeEnabled();
    await expect(page.locator(":focus")).toHaveAttribute("data-testid", /^ob-engine-(retry_survey|blank_survey)$/);
    expect(await plan(page).innerText()).not.toMatch(PLACEHOLDER);
    expect(problems).toEqual([]);
  });

  test("retry refused: focus returns to a survey button", async ({ page }) => {
    const m = mock({ answer: "limited" });
    await boot(page, m);
    await retry(page).click();
    await expect(lines(page).last()).toHaveText("Just tried. Try again in 7 seconds.");
    await expect(page.locator(":focus")).toHaveAttribute("data-testid", /^ob-engine-(retry_survey|blank_survey)$/);
  });

  test("a member sees the ask line and neither button", async ({ page }) => {
    const m = mock({ isAdmin: false });
    await boot(page, m);
    await expect(plan(page)).toContainText("Ask an owner or admin to try again");
    await expect(retry(page)).toHaveCount(0);
    await expect(blank(page)).toHaveCount(0);
  });
});
