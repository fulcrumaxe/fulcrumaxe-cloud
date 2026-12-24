// apps/workspace/e2e/desktop-side-dock.spec.ts
//
// A theme with its dock at the left or top: no desktop icon may lie under the dock, a dragged icon must land in the cell under the
// pointer, and "arrange" must keep every icon on the screen.

import { expect, test, type Page } from "@playwright/test";
import { bootToDesktop } from "./helpers/boot";

// cyberpunk docks left, corporate docks on top.
const DOCKS = [["cyberpunk", "left"], ["corporate", "top"]] as const;

test.beforeEach(async ({}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "a phone keeps the dock at the bottom");
});

/** The names of the icons that share any pixel with the dock or reach outside the window. */
const hidden = (page: Page) =>
  page.evaluate(() => {
    const dock = document.getElementById("taskbar")!.getBoundingClientRect();
    return Array.from(document.querySelectorAll(".desktop-icon")).filter((icon) => {
      const r = icon.getBoundingClientRect();
      const under = r.left < dock.right && r.right > dock.left && r.top < dock.bottom && r.bottom > dock.top;
      return under || r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight;
    }).map((icon) => icon.textContent);
  });

async function applyTheme(page: Page, id: string) {
  await page.locator('.dock-icon[data-app-id="themes"]').click();
  await page.locator(`.theme-card[data-experience-id="${id}"] .theme-card-apply`).click();
  await expect(page.locator("body")).toHaveAttribute("data-experience", id);
  await page.locator('.fulc-window[data-app-id="themes"] .window-close').click();
  await expect(page.locator(".fulc-window")).toHaveCount(0);
}

for (const [theme, side] of DOCKS) {
  test(`${theme}: no icon lies under the ${side} dock, and a dragged icon lands under the pointer`, async ({ page }) => {
    await bootToDesktop(page);
    await applyTheme(page, theme);
    await expect(page.locator("body")).toHaveAttribute("data-taskbar-position", side);
    await expect.poll(() => hidden(page)).toEqual([]);

    const icon = page.locator('.desktop-icon[data-app-id="themes"]');
    const desktop = (await page.locator("#desktop-surface").boundingBox())!;
    const from = (await icon.boundingBox())!;
    // The cell five across and three down from the desktop's own corner, which no icon starts in.
    const x = desktop.x + 24 + 5 * 108 + 50;
    const y = desktop.y + 24 + 3 * from.height + 3 * 8 + from.height / 2;
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(x, y, { steps: 5 });
    await page.mouse.up();
    const to = (await icon.boundingBox())!;
    expect(x).toBeGreaterThanOrEqual(to.x);
    expect(x).toBeLessThanOrEqual(to.x + to.width);
    expect(y).toBeGreaterThanOrEqual(to.y);
    expect(y).toBeLessThanOrEqual(to.y + to.height);

    await page.mouse.click(desktop.x + desktop.width - 40, desktop.y + desktop.height - 40, { button: "right" });
    await page.getByRole("menuitem", { name: /^Arrange Icons/ }).hover();
    await page.getByRole("menuitem", { name: "By Name" }).click();
    await expect.poll(() => hidden(page)).toEqual([]);
  });
}
