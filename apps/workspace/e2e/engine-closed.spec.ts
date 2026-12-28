// While the engine takes nothing new (entitlements say engine_new: false), the screens do not offer it: no "New project" in the launcher, no "Create server".

import { test, expect, type Page } from "@playwright/test";
import { waitForDesktop } from "./helpers/boot";

async function boot(page: Page, engineNew: boolean) {
  await page.route("**/api/v1/events", () => new Promise<void>(() => {}));
  await page.route((u) => u.pathname === "/api/machines", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ machines: [] }) }));
  await page.route((u) => u.pathname === "/api/entitlements/me", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ default: "allow", surfaces: { engine: true, apps: true }, engine_new: engineNew, entitlements: {} }) }));
  await page.goto("/");
  await waitForDesktop(page);
}

async function search(page: Page, text: string) {
  await page.keyboard.press("Control+k");
  await expect(page.locator("#command-palette")).toBeVisible();
  await page.locator("#command-palette-input").fill(text);
}

test.describe("the engine takes nothing new", () => {
  for (const [engineNew, count] of [[false, 0], [true, 1]] as const) {
    test(`"New project" is ${count ? "" : "not "}found when engine_new is ${engineNew}`, async ({ page }) => {
      await boot(page, engineNew);
      await search(page, "New project");
      await expect(page.locator('.command-palette-app[data-app-id="project-interview"]')).toHaveCount(count);
    });
  }
});

test.describe("the engine takes nothing new: Machines", () => {
  for (const [engineNew, count] of [[false, 0], [true, 1]] as const) {
    test(`the servers tab ${count ? "offers" : "does not offer"} "Create server" when engine_new is ${engineNew}`, async ({ page }) => {
      await boot(page, engineNew);
      await search(page, "Machines");
      await page.locator('.command-palette-app[data-app-id="runners"]').click();
      const win = page.locator('#windows-container .fulc-window[data-app-id="runners"]');
      await win.getByTestId("runners-tab-servers").click();
      await expect(win.getByTestId("runners-servers-refresh")).toBeVisible();
      await expect(win.getByTestId("runners-srv-create")).toHaveCount(count);
      await expect(win.getByTestId("runners-srv-closed")).toHaveCount(1 - count);
    });
  }
});
