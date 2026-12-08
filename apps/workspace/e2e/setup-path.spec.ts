// apps/workspace/e2e/setup-path.spec.ts
//
// The finish-setup strip and the Onboarding window agree on the path the person is on. On the real run, an account that chose the engine path (and had earlier pipeline progress) saw
// "1 step left" while two steps said "Up next" (Add your model key, Go live) and the GitHub App (write) step was listed twice. The rules are in test/workspace-ui-fixes.test.mjs; this file draws them.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { bootToDesktop } from "./helpers/boot";
import { engineTrack, pipelineOnly, withChosen, withEngine, withSteps } from "./helpers/onboarding-body";

const DIR = dirname(fileURLToPath(import.meta.url));
const fx = (...p: string[]) => JSON.parse(readFileSync(join(DIR, "..", "..", "..", "packages", "api", "fixtures", "v1", ...p), "utf8"));
const NEW = pipelineOnly(fx("getOnboarding", "200-new.json"));
const T = "2026-09-20T09:00:00.000Z";
/** Only the read-only app step done on the pipeline list (earlier progress), the engine path chosen last. */
const pipelineProgress = withSteps(NEW, NEW.steps.map((s: { step: string }) => (s.step === "readonly_app" ? { ...s, completed_at: T } : s)));
const win = (page: Page) => page.locator('.fulc-window[data-app-id="onboarding"]');

async function setup(page: Page, onboarding: unknown) {
  await page.route("**/api/cloud/auth/me", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), workspace_access: "open", is_admin: true } });
  });
  await page.route((u) => u.pathname === "/api/v1/onboarding", (route) => route.fulfill({ json: onboarding as object }));
}
const openOnboarding = async (page: Page) => {
  await bootToDesktop(page);
  await page.evaluate(() => (window as unknown as { FULCWM: { open(id: string): void } }).FULCWM.open("onboarding"));
  await expect(win(page)).toBeVisible();
};

test.describe("the engine path: one Up next, the strip counts that path, the GitHub App is listed once", () => {
  const engineLast = withChosen(withEngine(pipelineProgress, engineTrack({ machine: "done", claude: "done", github_app: "done", project: "done", plan: "done", install: "done", live: "active" })), { pipeline: null, engine: T });

  test("only Go live is open: the strip says 1 step left and Go live is the only Up next", async ({ page }) => {
    await setup(page, engineLast);
    await openOnboarding(page);
    await expect(page.locator('[data-testid="setup-strip"]')).toContainText("Finish setup: 1 step left");
    await expect(win(page).getByText("Up next", { exact: true })).toHaveCount(1);
    await expect(win(page).locator('[data-testid="ob-engine-live"] [data-testid="ob-engine-state"]')).toHaveText("Up next");
    await expect(win(page).locator('[data-testid="ob-step-model_key"] .ob-state')).toHaveCount(0);
    await expect(win(page).locator('[data-testid="ob-step-model_key"] [data-testid="ob-open-model-key"]')).toHaveCount(0); // no action for a step that is not on this path
  });
  test("the GitHub App (write) step is listed once, in the engine list", async ({ page }) => {
    await setup(page, engineLast);
    await openOnboarding(page);
    await expect(win(page).getByText(/Install the GitHub App \(write\)/)).toHaveCount(1);
    await expect(win(page).locator('[data-testid="ob-step-write_app"]')).toHaveCount(0);
    await expect(win(page).locator('[data-testid="ob-engine-github_app"]')).toHaveCount(1);
  });
  test("with the engine path just begun, the strip counts its seven steps", async ({ page }) => {
    await setup(page, withChosen(withEngine(pipelineProgress, engineTrack({ machine: "active" })), { pipeline: null, engine: T }));
    await openOnboarding(page);
    await expect(page.locator('[data-testid="setup-strip"]')).toContainText("Finish setup: 7 steps left");
    await expect(win(page).getByText("Up next", { exact: true })).toHaveCount(1);
  });
  test("every engine step done: the strip goes, whatever the pipeline list still holds", async ({ page }) => {
    await setup(page, withChosen(withEngine(pipelineProgress, engineTrack({ machine: "done", claude: "done", github_app: "done", project: "done", plan: "done", install: "done", live: "done" })), { pipeline: null, engine: T }));
    await bootToDesktop(page);
    await expect(page.locator('[data-testid="setup-strip"]')).toHaveCount(0);
  });
});

test.describe("the pipeline path keeps its own steps", () => {
  test("the pipeline chosen last: Add your model key is Up next, the engine list marks nothing", async ({ page }) => {
    const both = withChosen(withEngine(NEW, engineTrack({ machine: "active" })), { pipeline: "2026-09-21T09:00:00.000Z", engine: T });
    await setup(page, both);
    await openOnboarding(page);
    await expect(page.locator('[data-testid="setup-strip"]')).toContainText("Finish setup: 6 steps left");
    await expect(win(page).getByText("Up next", { exact: true })).toHaveCount(1);
    await expect(win(page).locator('[data-testid="ob-step-model_key"] .ob-state')).toHaveText("Up next");
    await expect(win(page).locator('[data-testid="ob-engine-github_app"]')).toHaveCount(0);
  });
});
