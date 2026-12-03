// apps/workspace/e2e/window-raise.spec.ts
//
// FU-425: a press anywhere inside a window brings it to the front, and a dock tap on an open window that something
// covers brings it forward (it does not minimize it).

import { test, expect } from "@playwright/test";
import { bootToDesktop } from "./helpers/boot";

test.beforeEach(async ({}, testInfo) => {
  test.skip(testInfo.project.name === "phone", "a phone shows one window at a time");
});

const z = (page: import("@playwright/test").Page, id: string) =>
  page.evaluate((app) => Number((document.querySelector(`.fulc-window[data-app-id="${app}"]`) as HTMLElement).style.zIndex || 0), id);

test.describe("FU-425 window raise", () => {
  test("a press inside a covered window raises it", async ({ page }) => {
    await bootToDesktop(page);
    await page.locator('.dock-icon[data-app-id="themes"]').click();
    await page.locator('.dock-icon[data-app-id="repos"]').click();
    const themes = page.locator('.fulc-window[data-app-id="themes"]');
    await expect(themes).toBeVisible();
    await expect(page.locator('.fulc-window[data-app-id="repos"]')).toBeVisible();
    // A press inside the window's own content, with the app swallowing mousedown as some apps do.
    await page.evaluate(() => {
      const win = document.querySelector('.fulc-window[data-app-id="themes"]') as HTMLElement;
      const body = (win.querySelector(".window-content") as HTMLElement | null) ?? win;
      body.addEventListener("mousedown", (e) => e.stopPropagation());
      body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    expect(await z(page, "themes")).toBeGreaterThan(await z(page, "repos"));
    await expect(themes).toHaveClass(/active/);
  });

  test("a dock tap on a covered open window raises it, and a second tap on the top one minimizes it", async ({ page }) => {
    await bootToDesktop(page);
    await page.locator('.dock-icon[data-app-id="themes"]').click();
    await page.locator('.dock-icon[data-app-id="repos"]').click();
    // Themes focused yet covered: the state a swallowed press leaves behind.
    await page.evaluate(() => {
      const t = document.querySelector('.fulc-window[data-app-id="themes"]') as HTMLElement;
      const r = document.querySelector('.fulc-window[data-app-id="repos"]') as HTMLElement;
      r.classList.remove("active");
      t.classList.add("active");
      t.style.zIndex = "101";
      r.style.zIndex = "102";
    });
    await page.locator('.dock-icon[data-app-id="themes"]').click();
    expect(await z(page, "themes")).toBeGreaterThan(await z(page, "repos"));
    await expect(page.locator('.fulc-window[data-app-id="themes"]')).not.toHaveClass(/minimized/);
    await page.locator('.dock-icon[data-app-id="themes"]').click();
    await expect(page.locator('.fulc-window[data-app-id="themes"]')).toHaveClass(/minimized/);
  });
});
