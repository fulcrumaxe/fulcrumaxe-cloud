// apps/workspace/e2e/onboarding-finish-still.spec.ts
//
// D#845 FU-486, on the built cloud dist behind fixture-server.mjs. The "Still finishing" status line belongs to the engine track's Go live step: once that step is done the line goes, and after a reload it is
// not there. Every API answer is a page.route() mock; nothing reaches GitHub. Desktop, tablet and phone all run every test.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { bootToDesktop } from "./helpers/boot";
import { engineTrack, withEngine } from "./helpers/onboarding-body";

const DIR = dirname(fileURLToPath(import.meta.url));
const fx = (...p: string[]) => JSON.parse(readFileSync(join(DIR, "..", "..", "..", "packages", "api", "fixtures", "v1", ...p), "utf8"));
const PLANS = JSON.parse(readFileSync(join(DIR, "plans-fixture.json"), "utf8"));
const SETUP = "3c1c0b7e-5f0a-4c1e-9b1f-0a1b2c3d4e5f";
const REPO = "7d1c0b7e-5f0a-4c1e-9b1f-0a1b2c3d4e5f";
const UP_TO = { machine: "done", claude: "done", github_app: "done", project: "done", plan: "done", install: "done" };
const STILL = "Still finishing. If it cannot finish, this step will say why.";
const ENDED = "Finishing ended. The step shows the result.";

interface Mock { liveState: "active" | "done"; retries: number }

async function setup(page: Page, m: Mock) {
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push(e.message));
  await page.route("**/api/cloud/auth/me", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), workspace_access: "no_subscription", is_admin: true } });
  });
  await page.route((u) => u.pathname === "/api/v1/onboarding", (route) => {
    const body = withEngine(fx("getOnboarding", "200-new.json"), engineTrack({ ...UP_TO, live: m.liveState }, { tier: "microvm" }));
    const setupRow = m.liveState === "done" ? null : { id: SETUP, phase: "finish", state: "started", survey_run_id: null, repo_id: REPO, kind: "new" };
    return route.fulfill({ json: { ...body, tracks: [body.tracks[0], { ...body.tracks[1], setup: setupRow }] } });
  });
  await page.route((u) => u.pathname === `/api/v1/repos/${REPO}`, (route) => route.fulfill({ json: { id: REPO, full_name: "acme/shop" } }));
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
const status = (page: Page) => ob(page).locator('[data-testid="ob-live"]');
const retry = (page: Page) => live(page).locator('[data-testid="ob-engine-retry_finish"]');

test.describe("the finishing line while Go live runs (D#845 FU-486)", () => {
  test("it shows while Go live is in progress, goes when the engine track's step is done, and is not there after a reload", async ({ page }) => {
    test.setTimeout(90_000);
    const m: Mock = { liveState: "active", retries: 0 };
    const problems = await setup(page, m);
    await bootToDesktop(page);
    await expect(live(page)).toHaveAttribute("data-state", "active");
    await retry(page).click();
    // Go live is still in progress on the re-read: the sentence stays, on the step and in the status line
    await expect(status(page)).toHaveText(STILL, { timeout: 30_000 });
    await expect(live(page)).toContainText(STILL);
    expect(m.retries).toBe(1);
    // the pass finishes; the next read shows the engine track's Go live done
    m.liveState = "done";
    await retry(page).click();
    await expect(live(page)).toHaveAttribute("data-state", "done", { timeout: 30_000 });
    await expect(status(page)).toHaveText(ENDED);
    await expect(status(page)).not.toContainText("Still finishing");
    await expect(live(page)).not.toContainText("Still finishing");
    // after a reload the line is gone
    await page.reload();
    await bootToDesktop(page, { url: "/" });
    await page.evaluate(() => (window as unknown as { FULCWM: { open(id: string): void } }).FULCWM.open("onboarding"));
    await expect(live(page)).toHaveAttribute("data-state", "done");
    await expect(ob(page)).not.toContainText("Still finishing");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    expect(problems).toEqual([]);
  });
});
