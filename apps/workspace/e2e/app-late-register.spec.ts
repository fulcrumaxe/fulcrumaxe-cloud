// apps/workspace/e2e/app-late-register.spec.ts
//
// An app module can execute after boot has already shown the desktop. The dock and the desktop icons are built from the
// registry at that moment, so before the fix an app that registered late had no icon until some window event happened to
// rebuild the dock. Here the Team module is held back until the desktop is up (a gate the test opens, not a timer),
// then released, and its dock icon and desktop icon must appear with no other interaction. Runs on every project.

import { test, expect } from "@playwright/test";
import { waitForDesktop } from "./helpers/boot";

test("an app whose module loads after the desktop is up still gets its dock icon and desktop icon", async ({ page }) => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/apps/team/team-app.js", async (route) => {
    await gate;
    await route.continue();
  });

  await page.goto("/", { waitUntil: "commit" }); // the held module would keep the load event from firing
  await waitForDesktop(page);

  // Not registered yet: the module is still held, so neither icon exists.
  await expect(page.locator('.dock-icon[data-app-id="team"]')).toHaveCount(0);
  await expect(page.locator('.desktop-icon[data-app-id="team"]')).toHaveCount(0);

  release();

  await expect(page.locator('.dock-icon[data-app-id="team"]')).toBeVisible();
  await expect(page.locator('.desktop-icon[data-app-id="team"]')).toHaveCount(1);
});
