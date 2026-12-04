// apps/workspace/e2e/onboarding-finish-retry.spec.ts
//
// D#845 FU-484 and FU-485, on the built cloud dist behind fixture-server.mjs. A failed Go live step names the repository in words (never the code), and after "Retry finishing" the step follows the
// setup by itself: it keeps reading while the old failure shows and changes to the result when the pass reports, with no page reload. Every API answer is a page.route() mock; nothing reaches GitHub.
// Desktop, tablet and phone all run every test.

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
const REPO_NAME = "acme/shop";
const FAILURE_WORDS = `The first Discussions couldn't be created. Turn on Discussions in ${REPO_NAME}'s settings, then try again`;
const UP_TO = { machine: "done", claude: "done", github_app: "done", project: "done", plan: "done", install: "done" };

interface Mock { finished: boolean; reads: number; readsAfterRetry: number; retries: number; repoReads: number; finishAfterReads: number }
const mock = (o: Partial<Mock> = {}): Mock => ({ finished: false, reads: 0, readsAfterRetry: 0, retries: 0, repoReads: 0, finishAfterReads: 2, ...o });

async function setup(page: Page, m: Mock) {
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push(e.message));
  await page.route("**/api/cloud/auth/me", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), workspace_access: "no_subscription", is_admin: true } });
  });
  await page.route((u) => u.pathname === "/api/v1/onboarding", (route) => {
    m.reads++;
    if (m.retries > 0) {
      m.readsAfterRetry++;
      // the finish pass reports only some reads after the click: until then the step carries the very failure it had before
      if (m.readsAfterRetry >= m.finishAfterReads) m.finished = true;
    }
    const steps = m.finished ? engineTrack({ ...UP_TO, live: "done" }, { tier: "microvm" }) : engineTrack({ ...UP_TO, live: "failed" }, { tier: "microvm", code: "seed_failed" });
    const body = withEngine(fx("getOnboarding", "200-new.json"), steps);
    const setupRow = m.finished ? null : { id: SETUP, phase: "finish", state: "failed", survey_run_id: null, repo_id: REPO, kind: "new" };
    return route.fulfill({ json: { ...body, tracks: [body.tracks[0], { ...body.tracks[1], setup: setupRow }] } });
  });
  await page.route((u) => u.pathname === `/api/v1/repos/${REPO}`, (route) => {
    m.repoReads++;
    return route.fulfill({ json: { id: REPO, full_name: REPO_NAME } });
  });
  await page.route("**/api/plans", (route) => route.fulfill({ json: { ...PLANS, plans: PLANS.plans, viewer: { is_owner: true, partner_billed: false } } }));
  await page.route((u) => u.pathname === "/api/runners", (route) => route.fulfill({ json: { runners: [] } }));
  await page.route((u) => u.pathname === "/api/machines", (route) => route.fulfill({ json: { machines: [] } }));
  await page.route((u) => u.pathname === `/api/v1/setups/${SETUP}/finish/retry`, (route) => {
    m.retries++;
    return route.fulfill({ status: 202, json: {} });
  });
  return problems;
}
const ob = (page: Page) => page.locator('.fulc-window[data-app-id="onboarding"]');
const live = (page: Page) => ob(page).locator('[data-testid="ob-engine-live"]');
const retry = (page: Page) => live(page).locator('[data-testid="ob-engine-retry_finish"]');
const boot = async (page: Page, m: Mock) => { const problems = await setup(page, m); await bootToDesktop(page); return problems; };

test.describe("a failed Go live step (D#845 FU-484, FU-485)", () => {
  test("the failure words name the repository, as plain text, and never show the code", async ({ page }) => {
    const m = mock();
    const problems = await boot(page, m);
    await expect(live(page)).toHaveAttribute("data-state", "failed");
    await expect(live(page).locator('[data-testid="ob-engine-line"]').first()).toHaveText(FAILURE_WORDS);
    await expect(live(page)).not.toContainText("the repository");
    await expect(live(page)).not.toContainText("seed_failed");
    expect(await live(page).innerText()).not.toMatch(PLACEHOLDER);
    await expect(retry(page)).toBeEnabled();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    expect(problems).toEqual([]);
  });

  test("after Retry finishing the step follows the setup without a reload: the old failure goes when the pass reports", async ({ page }) => {
    test.setTimeout(90_000);
    const m = mock({ finishAfterReads: 2 });
    const problems = await boot(page, m);
    await expect(live(page).locator('[data-testid="ob-engine-line"]').first()).toHaveText(FAILURE_WORDS);
    await retry(page).click();
    expect(m.retries).toBe(1);
    await expect(live(page)).toContainText("Finishing again");
    // the first re-read still shows the same failure; the page reads again by itself and the step turns done
    await expect(live(page)).toHaveAttribute("data-state", "done", { timeout: 40_000 });
    await expect(live(page)).not.toContainText("Turn on Discussions");
    await expect(live(page)).not.toContainText("seed_failed");
    expect(m.readsAfterRetry).toBeGreaterThanOrEqual(2);
    expect(m.retries).toBe(1);
    expect(await live(page).innerText()).not.toMatch(PLACEHOLDER);
    expect(problems).toEqual([]);
  });
});
