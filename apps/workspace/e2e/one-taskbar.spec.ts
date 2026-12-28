// apps/workspace/e2e/one-taskbar.spec.ts
//
// One bar, always. The heritage themes (Orchard's dock, Crystal's taskbar) hide the plain taskbar with an inline style of their own, so full
// screen must not write that style: it did, and leaving full screen brought the plain taskbar back as a second bar.
//
// Same fixture-server harness as workspace-switcher-heritage.spec.ts.

import { test, expect, type Page } from "@playwright/test";
import { bootToDesktop } from "./helpers/boot";

const APP = "developer";

type WM = Record<"open" | "close" | "minimize" | "restore" | "toggleFullscreen", (id: string) => void> & { switchWorkspace: (n: number) => void };
const wm = (page: Page, fn: keyof WM, arg: string | number) =>
  page.evaluate(([f, a]) => (window as unknown as { FULCWM: Record<string, (x: unknown) => void> }).FULCWM[f as string]!(a), [fn, arg] as const);

async function applyTheme(page: Page, id: string) {
  await wm(page, "open", "themes");
  const themes = page.locator('#windows-container .fulc-window[data-app-id="themes"]');
  await themes.locator(`.theme-card[data-experience-id="${id}"] .theme-card-apply`).click();
  await page.waitForFunction((x) => document.body.dataset.experience === x, id, { timeout: 10_000 });
  await themes.locator(".window-close").click();
  await expect(themes).toHaveCount(0);
}

const BARS = { orchard: "#orchard-dock", crystal: "#crystal-taskbar" } as const;

/** Which bars are on the screen. */
const bars = (page: Page) =>
  page.evaluate(() => ["taskbar", "orchard-dock", "crystal-taskbar"].filter((id) => (document.getElementById(id)?.getClientRects().length ?? 0) > 0));

test.describe("one taskbar", () => {
  test.beforeEach(async ({}, testInfo) => {
    test.skip(testInfo.project.name === "phone", "full screen and workspaces are desktop actions");
  });

  for (const theme of ["orchard", "crystal"] as const) {
    test(`${theme}: exactly one bar through full screen, desktop switches, closing and a reload`, async ({ page }) => {
      const own = [BARS[theme].slice(1)];
      const oneBar = async (when: string) => expect.poll(() => bars(page), { message: when }).toEqual(own);
      const noBar = async (when: string) => expect.poll(() => bars(page), { message: when }).toEqual([]);

      await bootToDesktop(page);
      await applyTheme(page, theme);
      await oneBar("after the theme");

      await wm(page, "open", APP);
      await wm(page, "toggleFullscreen", APP);
      await noBar("in full screen");
      await wm(page, "toggleFullscreen", APP);
      await oneBar("after leaving full screen");

      await wm(page, "switchWorkspace", 2);
      await oneBar("on another desktop");
      await wm(page, "switchWorkspace", 1);
      await oneBar("back again");

      await wm(page, "toggleFullscreen", APP);
      await wm(page, "switchWorkspace", 2);
      await oneBar("on a desktop without the full screen window");
      await wm(page, "switchWorkspace", 1);
      await noBar("back on the full screen window");

      await wm(page, "minimize", APP);
      await oneBar("with the full screen window minimized");
      await wm(page, "restore", APP);
      await noBar("with it restored");

      await wm(page, "close", APP);
      await oneBar("after closing the full screen window");

      await wm(page, "open", APP);
      await wm(page, "toggleFullscreen", APP);
      await page.reload();
      await bootToDesktop(page);
      await expect.poll(() => page.evaluate(() => document.body.dataset.heritage ?? null)).toBe(theme);
      await expect.poll(async () => (await bars(page)).length, { message: "after a reload" }).toBeLessThanOrEqual(1);
      await wm(page, "close", APP);
      await oneBar("after the reload");
    });
  }

  test("the plain theme: full screen takes the taskbar away and gives it back", async ({ page }) => {
    await bootToDesktop(page);
    await wm(page, "open", APP);
    await wm(page, "toggleFullscreen", APP);
    await expect(page.locator("#taskbar")).toBeHidden();
    await wm(page, "close", APP);
    await expect(page.locator("#taskbar")).toBeVisible();
  });
});
