// apps/workspace/e2e/surfaces-shell.spec.ts
//
// D#893 PR-8a: the shell shows only the product areas the server says an account has. Two accounts, mocked at
// /api/entitlements/me, on every project (desktop, phone, tablet):
//   - engine-only: no cloud app is on the desktop, the dock, the Ctrl+K launcher, or reachable through
//     FULCWM.open() / the app registry, and no "locked" or upgrade prompt stands in for it;
//   - all-on: the same cloud apps are all still there.
// The shell reads the answer; it never decides which apps a surface owns (the mock carries the denials).

import { test, expect, type Page } from "@playwright/test";
import { waitForDesktop } from "./helpers/boot";

const ENGINE_APPS = ["runners", "team", "repos", "themes"];
/** id -> title for every cloud-only app of the cloud profile. */
const CLOUD_APPS: Record<string, string> = {
  pipeline: "Pipeline",
  "needs-you": "Needs you",
  runs: "Runs",
  roles: "Roles",
  memory: "Memory",
  "site-review": "Site review",
  vercel: "Vercel",
  developer: "Developer",
};
const SURFACE_OF: Record<string, string> = {
  pipeline: "pipeline",
  "needs-you": "pipeline",
  runs: "pipeline",
  roles: "pipeline",
  memory: "memory",
  "site-review": "sitekit",
  vercel: "vercel",
  developer: "developer_api",
};

const ENGINE_ONLY = {
  default: "allow",
  surfaces: { engine: true, pipeline: false, assistant: false, memory: false, sitekit: false, partners: false, vercel: false, developer_api: false, hosted_plans: false, compute: false },
  entitlements: Object.fromEntries(Object.keys(CLOUD_APPS).map((id) => [`app.${id}`, { type: "Deny", reason: "surface_off", surface: SURFACE_OF[id] }])),
};
const ALL_ON = {
  default: "allow",
  surfaces: { engine: true, pipeline: true, assistant: true, memory: true, sitekit: true, partners: true, vercel: true, developer_api: true, hosted_plans: true, compute: true },
  entitlements: {},
};

async function boot(page: Page, answer: unknown) {
  await page.route("**/api/v1/events", () => new Promise<void>(() => {}));
  await page.route((u) => u.pathname === "/api/entitlements/me", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(answer) }));
  await page.route((u) => u.pathname === "/api/machines", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ machines: [] }) }));
  await page.goto("/");
  await waitForDesktop(page);
}

const registered = (page: Page) => page.evaluate(() => (window as unknown as { FULCApps: { ids(): string[] } }).FULCApps.ids());

test.describe("D#893 PR-8a: engine-only account", () => {
  test("no cloud app is in the registry, on the desktop or in the dock", async ({ page }) => {
    await boot(page, ENGINE_ONLY);
    const ids = await registered(page);
    for (const id of Object.keys(CLOUD_APPS)) expect(ids, `${id} registered`).not.toContain(id);
    for (const id of ENGINE_APPS) expect(ids, `${id} registered`).toContain(id);
    for (const id of Object.keys(CLOUD_APPS)) {
      await expect(page.locator(`[data-app-id="${id}"]`), `${id} anywhere in the DOM`).toHaveCount(0);
    }
    await expect(page.locator(".fulc-entitlement-locked")).toHaveCount(0);
  });

  test("the Ctrl+K launcher finds no cloud app by its title", async ({ page }) => {
    await boot(page, ENGINE_ONLY);
    for (const [id, title] of Object.entries(CLOUD_APPS)) {
      await page.keyboard.press("Control+k");
      await expect(page.locator("#command-palette")).toBeVisible();
      await page.locator("#command-palette-input").fill(title);
      await expect(page.locator(`.command-palette-app[data-app-id="${id}"]`), `${id} in the launcher`).toHaveCount(0);
      await page.keyboard.press("Escape");
    }
    // An engine app is still found.
    await page.keyboard.press("Control+k");
    await page.locator("#command-palette-input").fill("Machines");
    await expect(page.locator('.command-palette-app[data-app-id="runners"]')).toHaveText("Machines");
  });

  test("no path opens a cloud app: FULCWM.open, the registry and a deep link all do nothing", async ({ page }) => {
    await boot(page, ENGINE_ONLY);
    for (const id of Object.keys(CLOUD_APPS)) {
      const reach = await page.evaluate((appId) => {
        const w = window as unknown as { FULCWM: { open(id: string): void }; FULCApps: { get(id: string): unknown; isRegistered(id: string): boolean; visible(): { id: string }[]; launchable(): { id: string }[] } };
        w.FULCWM.open(appId);
        return { got: w.FULCApps.get(appId), registered: w.FULCApps.isRegistered(appId), visible: w.FULCApps.visible().some((a) => a.id === appId), launchable: w.FULCApps.launchable().some((a) => a.id === appId) };
      }, id);
      expect(reach, id).toEqual({ got: null, registered: false, visible: false, launchable: false });
      await expect(page.locator(`.fulc-window[data-app-id="${id}"]`), `${id} window`).toHaveCount(0);
    }
    // The shell reads no URL for an app (no query or hash route), so a deep link is the same page: still nothing.
    for (const id of Object.keys(CLOUD_APPS)) {
      await page.goto(`/?app=${id}#${id}`);
      await waitForDesktop(page);
      await expect(page.locator(`.fulc-window[data-app-id="${id}"]`), `${id} window via URL`).toHaveCount(0);
      expect(await registered(page)).not.toContain(id);
    }
    await expect(page.locator("#fulc-upgrade-modal:not(.hidden)")).toHaveCount(0);
  });

  test("an engine app still opens", async ({ page }) => {
    await boot(page, ENGINE_ONLY);
    await page.evaluate(() => (window as unknown as { FULCWM: { open(id: string): void } }).FULCWM.open("runners"));
    await expect(page.locator('#windows-container .fulc-window[data-app-id="runners"]')).toBeVisible();
  });
});

test.describe("D#893 PR-8a: all-on account is unchanged", () => {
  test("every cloud app is registered and found by the launcher", async ({ page }) => {
    await boot(page, ALL_ON);
    const ids = await registered(page);
    for (const id of [...Object.keys(CLOUD_APPS), ...ENGINE_APPS]) expect(ids, id).toContain(id);
    for (const [id, title] of Object.entries(CLOUD_APPS)) {
      await page.keyboard.press("Control+k");
      await page.locator("#command-palette-input").fill(title);
      await expect(page.locator(`.command-palette-app[data-app-id="${id}"]`), `${id} in the launcher`).not.toHaveCount(0);
      await page.keyboard.press("Escape");
    }
  });

  test("a later answer without a surfaces map reads every non-engine surface as off", async ({ page }) => {
    await boot(page, ALL_ON);
    const on = (key: string) => page.evaluate((k) => (window as unknown as { FULCSurfaces: { on(k: string): boolean } }).FULCSurfaces.on(k), key);
    expect(await on("pipeline")).toBe(true);
    await page.route((u) => u.pathname === "/api/entitlements/me", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ default: "allow", entitlements: {} }) }));
    await page.evaluate(() => (window as unknown as { FULCEntitlements: { _refetch(): Promise<void> } }).FULCEntitlements._refetch());
    expect(await on("pipeline")).toBe(false);
    expect(await on("hosted_plans")).toBe(false);
    expect(await on("engine")).toBe(true);
  });

  test("a refetch that returns 500 leaves gated surfaces hidden", async ({ page }) => {
    await boot(page, ALL_ON);
    const on = (key: string) => page.evaluate((k) => (window as unknown as { FULCSurfaces: { on(k: string): boolean } }).FULCSurfaces.on(k), key);
    expect(await on("pipeline")).toBe(true);
    await page.route((u) => u.pathname === "/api/entitlements/me", (route) => route.fulfill({ status: 500, contentType: "application/json", body: "{}" }));
    await page.evaluate(() => (window as unknown as { FULCEntitlements: { _refetch(): Promise<void> } }).FULCEntitlements._refetch());
    expect(await on("pipeline")).toBe(false);
    expect(await on("hosted_plans")).toBe(false);
    expect(await on("engine")).toBe(true);
  });

  test("a cloud app still opens", async ({ page }) => {
    await page.route((u) => u.pathname.startsWith("/api/v1/"), (route) => route.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
    await boot(page, ALL_ON);
    await page.evaluate(() => (window as unknown as { FULCWM: { open(id: string): void } }).FULCWM.open("memory"));
    await expect(page.locator('#windows-container .fulc-window[data-app-id="memory"]')).toBeVisible();
  });
});
