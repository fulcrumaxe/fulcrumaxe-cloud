// apps/workspace/e2e/wallpaper-account-menu.spec.ts
//
// "My wallpapers" from the taskbar's account menu. The desktop's own entry is in its right-click menu, which a keyboard and an
// iPhone do not have, so this is the other way in: reached with the keyboard alone, and by tapping on touch sizes.

import { test, expect, type Page } from "@playwright/test";
import { bootToDesktop } from "./helpers/boot";

async function boot(page: Page) {
  await page.route((u) => u.pathname === "/api/v1/account/wallpapers", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ wallpapers: [], limit: 10 }) }));
  await bootToDesktop(page);
}

const user = (page: Page) => page.locator("#taskbar-user");
const menu = (page: Page) => page.locator("#taskbar-user-menu");
const entry = (page: Page) => menu(page).getByRole("menuitem", { name: "My wallpapers", exact: true });
const dialog = (page: Page) => page.getByRole("dialog", { name: "My wallpapers" });

test("My wallpapers opens from the account menu with the keyboard alone, and focus comes back", async ({ page }) => {
  await boot(page);
  for (let i = 0; i < 60 && !(await user(page).evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press("Tab");
  await expect(user(page)).toBeFocused();

  await page.keyboard.press("Enter");
  // The fixture server sets a support page, so Help is the first item.
  await expect(menu(page).getByRole("menuitem", { name: "Help" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(entry(page)).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(menu(page).getByRole("menuitem", { name: "Sign out" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(menu(page).getByRole("menuitem", { name: "Help" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);
  await expect(user(page)).toBeFocused();

  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await expect(menu(page)).toHaveCount(0);

  await user(page).focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(menu(page)).toHaveCount(0);
  await expect(dialog(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);
  await expect(user(page)).toBeFocused();
});

test("My wallpapers opens from the account menu by tapping", async ({ page, hasTouch }) => {
  test.skip(!hasTouch, "a tap needs a touch screen");
  await boot(page);
  await user(page).tap();
  await entry(page).tap();
  await expect(menu(page)).toHaveCount(0);
  await expect(dialog(page)).toBeVisible();
  const box = (await dialog(page).boundingBox())!;
  const view = page.viewportSize()!;
  expect(box.x).toBeGreaterThanOrEqual(-0.5);
  expect(box.x + box.width).toBeLessThanOrEqual(view.width + 0.5);
});
