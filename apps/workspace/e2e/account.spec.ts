// apps/workspace/e2e/account.spec.ts
//
// PH-3.13 H6a: the Account window's "Download my data", against the built cloud dist served by fixture-server.mjs. The
// export answer is mocked with page.route(); the document carries the production CSP and Trusted Types directives, so a
// sink in the app fails here for real. Runs under the desktop, phone and tablet projects.

import AxeBuilder from "@axe-core/playwright";
import { test, expect, type Page, type Route } from "@playwright/test";
import { bootToDesktop } from "./helpers/boot";

const CSP = "script-src 'self'; object-src 'none'; base-uri 'self'; require-trusted-types-for 'script'; trusted-types 'none'";
const WIN = `#windows-container .fulc-window[data-app-id="account"]`;
const tid = (page: Page, id: string) => page.locator(`${WIN} [data-testid="${id}"]`);
const json = (route: Route, status: number, body: unknown, headers: Record<string, string> = {}) =>
  route.fulfill({ status, contentType: "application/json", headers, body: JSON.stringify(body) });
const err = (code: string) => ({ error: { code, message: "SECRET-SERVICE-TEXT", request_id: "r1" } });
const FILE = { format_version: 1, exported_at: "2026-12-05T12:00:00.000Z", account_id: "a1", tables: { repos: [{ gh_name: "demo" }] } };

async function boot(page: Page, answer: (route: Route) => Promise<void>): Promise<{ posts: number; errors: string[] }> {
  const seen = { posts: 0, errors: [] as string[] };
  page.on("console", (m) => m.type() === "error" && !m.text().startsWith("Failed to load resource") && seen.errors.push(m.text()));
  page.on("pageerror", (e) => seen.errors.push(`pageerror: ${e.message}`));
  await page.route((u) => u.pathname === "/", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, headers: { ...res.headers(), "content-security-policy": CSP } });
  });
  await page.route("**/api/v1/events", (route) => route.fulfill({ status: 200, contentType: "text/event-stream", body: "event: idle\ndata: {}\n\n" }));
  await page.route("**/api/v1/account/export", (route) => {
    seen.posts++;
    return answer(route);
  });
  await bootToDesktop(page);
  await page.evaluate(() => (window as unknown as { FULCWM: Record<string, (id: string) => void> }).FULCWM.open("account"));
  await expect(page.locator(WIN)).toBeVisible();
  return seen;
}

test.describe("PH-3.13 H6a: Account window", () => {
  test("Download my data saves the file the server sent, once, and says so", async ({ page }) => {
    const seen = await boot(page, (route) => json(route, 200, FILE));
    await expect(tid(page, "ac-export")).toBeVisible();
    const [download] = await Promise.all([page.waitForEvent("download"), tid(page, "ac-export").click()]);
    expect(download.suggestedFilename()).toMatch(/^account-data-\d{4}-\d{2}-\d{2}\.json$/);
    const path = await download.path();
    expect(JSON.parse(await (await import("node:fs/promises")).readFile(path, "utf8"))).toEqual(FILE);
    await expect(tid(page, "ac-notice")).toHaveText("Your file was downloaded.");
    await expect(tid(page, "ac-export")).toBeEnabled();
    expect(seen.posts).toBe(1);
    expect(seen.errors).toEqual([]);
  });

  for (const [name, status, code, headers, words] of [
    ["an old sign-in", 403, "reauth_required", {}, "sign in again"],
    ["a member", 403, "insufficient_role", {}, "Only owners and admins"],
    ["the cap", 429, "rate_limited", { "retry-after": "540" }, "9 minutes"],
    ["too much data", 413, "export_too_large", {}, "too large"],
    ["a server fault", 500, "internal_error", {}, "That didn't work"],
  ] as const) {
    test(`${name} is a fixed sentence, never the server's text, and the button works again`, async ({ page }) => {
      await boot(page, (route) => json(route, status, err(code), { ...headers }));
      await tid(page, "ac-export").click();
      const notice = tid(page, "ac-notice");
      await expect(notice).toContainText(words);
      const text = (await notice.textContent()) ?? "";
      expect(text).not.toMatch(/SECRET-SERVICE-TEXT|undefined|null|NaN|\[object/);
      await expect(tid(page, "ac-export")).toBeEnabled();
      // Only an old sign-in offers the way out: a link to the sign-in page, in a new window.
      const link = tid(page, "ac-signin");
      if (code === "reauth_required") {
        await expect(link).toBeVisible();
        await expect(link).toHaveAttribute("href", "/api/auth/github");
        await expect(link).toHaveAttribute("rel", /noopener/);
      } else {
        await expect(link).toBeHidden();
      }
    });
  }

  test("has no accessibility violations and the button is a full-size touch target", async ({ page }) => {
    await boot(page, (route) => json(route, 200, FILE));
    const results = await new AxeBuilder({ page }).include(WIN).analyze();
    expect(results.violations).toEqual([]);
    const box = await tid(page, "ac-export").boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);
  });
});
