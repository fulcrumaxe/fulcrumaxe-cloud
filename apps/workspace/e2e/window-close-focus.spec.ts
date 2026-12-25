// apps/workspace/e2e/window-close-focus.spec.ts
//
// Closing the window in front passes the focus, and the keyboard, to the last used window that can take it. A phone hides every other
// window behind the one it shows, so without this a close leaves the bare desktop while apps are still open. Same harness as
// phone-model.spec.ts, with synthetic apps a, b and c.

import { test, expect, type Page } from "@playwright/test";
import { bootToDesktop } from "./helpers/boot";

type Shell = {
  FULCApps: { register: (id: string, app: object) => void };
  FULCWM: {
    open: (id: string) => void;
    close: (id: string) => void;
    focus: (id: string) => void;
    minimize: (id: string) => void;
    moveToWorkspace: (id: string, n: number) => void;
  };
};

const windowOf = (page: Page, id: string) => page.locator(`.fulc-window[data-app-id="e2e-${id}"]:not(.closing)`);
const ACTIVE = /\bactive\b/;

/** Opens a, b and c, then uses them in the order given. With `ownFocus`, app a puts the keyboard in its own field whenever it is focused. */
async function openThree(page: Page, used: string[], ownFocus = false) {
  await bootToDesktop(page);
  await page.evaluate(
    ({ order, own }) => {
      const w = window as unknown as Shell;
      for (const id of ["a", "b", "c"]) {
        let field: HTMLInputElement | undefined;
        w.FULCApps.register(`e2e-${id}`, {
          title: `E2E ${id}`,
          icon: id,
          defaultSize: { w: 300, h: 200 },
          onOpen: (content: HTMLElement) => {
            field = document.createElement("input");
            field.setAttribute("aria-label", `field ${id}`);
            content.append(field);
          },
          onFocus: () => {
            if (own && id === "a") field?.focus();
          },
        });
        w.FULCWM.open(`e2e-${id}`);
      }
      for (const id of order) w.FULCWM.focus(`e2e-${id}`);
    },
    { order: used, own: ownFocus },
  );
  await expect(windowOf(page, used[used.length - 1]!)).toHaveClass(ACTIVE);
}

const close = (page: Page, id: string) => page.evaluate((appId) => (window as unknown as Shell).FULCWM.close(appId), `e2e-${id}`);
const isPhone = () => test.info().project.name === "phone";

test("closing the front window brings the last used one forward", async ({ page }) => {
  await openThree(page, ["b", "a", "c"]);
  await close(page, "c");
  await expect(windowOf(page, "a")).toBeVisible();
  await expect(windowOf(page, "a")).toHaveClass(ACTIVE);
  if (isPhone()) await expect(windowOf(page, "b")).toBeHidden();
  await close(page, "a");
  await expect(windowOf(page, "b")).toBeVisible();
  await expect(windowOf(page, "b")).toHaveClass(ACTIVE);
  await close(page, "b");
  await expect(page.locator(".fulc-window:not(.closing)")).toHaveCount(0);
});

test("closing a window in the background changes nothing else", async ({ page }) => {
  await openThree(page, ["a", "b", "c"]);
  await page.evaluate(() => document.querySelector<HTMLInputElement>('input[aria-label="field c"]')!.focus());
  await close(page, "b");
  await expect(windowOf(page, "c")).toHaveClass(ACTIVE);
  await expect(windowOf(page, "a")).not.toHaveClass(ACTIVE);
  await expect(page.getByLabel("field c")).toBeFocused();
});

test("a minimized window is passed over", async ({ page }) => {
  await openThree(page, ["b", "a", "c"]);
  await page.evaluate(() => (window as unknown as Shell).FULCWM.minimize("e2e-a"));
  await expect(windowOf(page, "a")).toHaveClass(/\bminimized\b/);
  await close(page, "c");
  await expect(windowOf(page, "b")).toHaveClass(ACTIVE);
  await expect(windowOf(page, "b")).toBeVisible();
  await expect(windowOf(page, "a")).toBeHidden();
});

test("a window still on its way to the taskbar is passed over", async ({ page }) => {
  await openThree(page, ["b", "a", "c"]);
  await page.evaluate(() => {
    const w = window as unknown as Shell;
    w.FULCWM.minimize("e2e-a");
    w.FULCWM.close("e2e-c");
  });
  await expect(windowOf(page, "b")).toHaveClass(ACTIVE);
  await expect(windowOf(page, "a")).toHaveClass(/\bminimized\b/);
  await expect(windowOf(page, "b")).toHaveClass(ACTIVE);
});

test("a window on another workspace is passed over", async ({ page }) => {
  test.skip(isPhone(), "a phone has one workspace");
  await openThree(page, ["a", "b", "c"]);
  await page.evaluate(() => (window as unknown as Shell).FULCWM.moveToWorkspace("e2e-b", 2));
  await close(page, "c");
  await expect(windowOf(page, "a")).toHaveClass(ACTIVE);
  await expect(windowOf(page, "b")).toBeHidden();
});

test("the keyboard goes into the window that comes forward, and it stays focusable only while it holds it", async ({ page }) => {
  await openThree(page, ["a", "b"]);
  await close(page, "b");
  // a was used just before b.
  await expect(windowOf(page, "a")).toBeFocused();
  await expect(windowOf(page, "a")).toHaveAttribute("tabindex", "-1");
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await expect(windowOf(page, "a")).not.toHaveAttribute("tabindex", "-1");
});

test("an app that takes the keyboard itself keeps it", async ({ page }) => {
  await openThree(page, ["a", "b"], true);
  await close(page, "b");
  await expect(page.getByLabel("field a")).toBeFocused();
  await expect(windowOf(page, "a")).not.toHaveAttribute("tabindex", "-1");
});
