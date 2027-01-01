// apps/workspace/e2e/account-deletion.spec.ts
//
// PH-3.13 H6c-2: the shell-wide deletion banner and the Account window's deletion section, against the built cloud dist.
// Each state does the action, reloads, checks what the server now says, and undoes it with Cancel deletion.
// The page clock is the real one: the shell banner starts on the boot:desktop-ready performance mark, which a fake clock replaces.
// The API is mocked with page.route(); the document carries the production CSP and Trusted Types directives.
// States: not pending, pending, cancelled, API error, re-auth needed, and a member who may not cancel.

import { test, expect, type Page, type Route } from "@playwright/test";
import { waitForDesktop } from "./helpers/boot";

const CSP = "script-src 'self'; object-src 'none'; base-uri 'self'; require-trusted-types-for 'script'; trusted-types 'none'";
const WIN = `#windows-container .fulc-window[data-app-id="account"]`;
const DUE = "2027-01-19T12:00:00.000Z";
const json = (route: Route, status: number, body: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
const err = (code: string) => ({ error: { code, message: "SECRET-SERVICE-TEXT", request_id: "r1" } });
const bar = (page: Page, id = "deletion-banner") => page.locator(`[data-testid="${id}"]`);
const win = (page: Page, id: string) => page.locator(`${WIN} [data-testid="${id}"]`);

const server = { due: null as string | null, role: "owner", deletes: [] as unknown[], cancels: 0, cancelAnswer: null as null | ((r: Route) => Promise<void>), deleteAnswer: null as null | ((r: Route) => Promise<void>) };

async function boot(page: Page, role = "owner") {
  Object.assign(server, { due: null, role, deletes: [], cancels: 0, cancelAnswer: null, deleteAnswer: null });
  const errors: string[] = [];
  page.on("console", (m) => m.type() === "error" && !m.text().startsWith("Failed to load resource") && errors.push(m.text()));
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  await page.route((u) => u.pathname === "/", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, headers: { ...res.headers(), "content-security-policy": CSP } });
  });
  await page.route("**/api/v1/events", (route) => route.fulfill({ status: 200, contentType: "text/event-stream", body: "event: idle\ndata: {}\n\n" }));
  await page.route("**/api/v1/account", (route) => json(route, 200, { deletion_due_at: server.due, deletion_confirm_text: "delete my account", your_role: server.role }));
  await page.route("**/api/v1/account/delete", async (route) => {
    server.deletes.push(route.request().postDataJSON());
    if (server.deleteAnswer) return server.deleteAnswer(route);
    server.due = DUE;
    return json(route, 200, { due_at: DUE, subscription: "ends_with_period", parts: [], installations: [] });
  });
  await page.route("**/api/v1/account/delete/cancel", async (route) => {
    server.cancels++;
    if (server.cancelAnswer) return server.cancelAnswer(route);
    server.due = null;
    return json(route, 200, { subscription: "none", still_paused: false });
  });
  const fetched: string[] = [];
  page.on("request", (r) => /deletion-banner/.test(r.url()) && fetched.push(r.url()));
  await page.goto("/");
  await waitForDesktop(page);
  // Lazy: once the desktop is up the shell import()s the banner module; it is never a boot file.
  await expect.poll(() => fetched.some((u) => u.endsWith("deletion-banner.js"))).toBe(true);
  return errors;
}
const openAccount = async (page: Page) => {
  await page.evaluate(() => (window as unknown as { FULCWM: Record<string, (id: string) => void> }).FULCWM.open("account"));
  await expect(page.locator(WIN)).toBeVisible();
};

test.describe("PH-3.13 H6c-2: account deletion", () => {
  test("not pending: no banner anywhere, the form asks for the fallback phrase and warns about the keys", async ({ page }) => {
    const errors = await boot(page);
    await expect(bar(page)).toHaveCount(0);
    await openAccount(page);
    await expect(win(page, "ac-delete-label")).toHaveText('Type "delete my account" to confirm');
    await expect(win(page, "ac-delete-warning")).toHaveText("Requesting deletion disconnects your model key, Vercel token and Hetzner token now; cancelling will not reconnect them.");
    await expect(win(page, "ac-delete-button")).toBeDisabled();
    expect(errors).toEqual([]);
  });

  test("Machines licences are asked about when the delete confirmation is reached, not when the window opens, and said before it can be confirmed", async ({ page }) => {
    let asked = 0;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const errors = await boot(page);
    await page.route("**/api/v1/machine-licences", async (route) => {
      asked++;
      await held;
      await json(route, 200, { for_sale: { personal: false, business: false }, own_server: false, own_server_ask: false, data: [{ taken_back: false, expires_at: null }] });
    });
    await openAccount(page);
    await expect(win(page, "ac-delete-label")).toBeVisible();
    await page.evaluate(() => new Promise((r) => setTimeout(r, 300)));
    expect(asked).toBe(0);
    await win(page, "ac-delete-confirm").fill("delete my account");
    await expect.poll(() => asked).toBe(1);
    await expect(win(page, "ac-delete-button")).toBeDisabled();
    release();
    await expect(win(page, "ac-delete-licences")).toHaveText("This account has 1 Machines licence. It goes with the account and can't be got back.");
    await expect(win(page, "ac-delete-button")).toBeEnabled();
    await expect(win(page, "ac-delete-confirm")).toBeFocused();
    await win(page, "ac-delete-confirm").blur();
    await win(page, "ac-delete-confirm").focus();
    expect(asked).toBe(1);
    expect(errors).toEqual([]);
  });

  test("pending: the request shows the shell banner with a formatted date; it survives a reload; Cancel in the banner undoes it, also after a reload", async ({ page }) => {
    const errors = await boot(page);
    await openAccount(page);
    await win(page, "ac-delete-confirm").fill("delete my account");
    await win(page, "ac-delete-button").click();
    await expect(bar(page)).toBeVisible();
    const words = (await bar(page, "deletion-banner-text").textContent()) ?? "";
    expect(words).toMatch(/^This account will be deleted on .*2027\.$/);
    expect(words).not.toMatch(/T12:00|2027-01|undefined|null|NaN/);
    expect(server.deletes).toEqual([{ confirm: "delete my account" }]);

    await page.reload();
    await waitForDesktop(page);
    await expect(bar(page)).toBeVisible();
    await expect(bar(page, "deletion-banner-cancel")).toBeVisible();

    await bar(page, "deletion-banner-cancel").click();
    await expect(bar(page)).toHaveCount(0);
    expect(server.cancels).toBe(1);
    await page.reload();
    await waitForDesktop(page);
    await expect(bar(page)).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("cancelled from the Account window: the shell banner goes too", async ({ page }) => {
    await boot(page);
    server.due = DUE;
    await page.reload();
    await waitForDesktop(page);
    await openAccount(page);
    await expect(bar(page)).toBeVisible();
    await win(page, "ac-cancel-delete").click();
    await expect(bar(page)).toHaveCount(0);
    await expect(win(page, "ac-delete-notice")).toContainText("Deletion cancelled.");
  });

  test("API error: a failing cancel keeps the banner and says so in our words; trying again works", async ({ page }) => {
    await boot(page);
    server.due = DUE;
    await page.reload();
    await waitForDesktop(page);
    server.cancelAnswer = (route) => json(route, 502, err("internal_error"));
    await bar(page, "deletion-banner-cancel").click();
    await expect(bar(page, "deletion-banner-note")).toHaveText("We could not cancel the deletion. Try again.");
    await expect(bar(page)).not.toContainText("SECRET");
    server.cancelAnswer = null;
    await bar(page, "deletion-banner-cancel").click();
    await expect(bar(page)).toHaveCount(0);
    expect(server.cancels).toBe(2);
  });

  test("a late Cancel failure after the banner was cleared does not bring it back, also after a reload", async ({ page }) => {
    await boot(page);
    server.due = DUE;
    await page.reload();
    await waitForDesktop(page);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    server.cancelAnswer = async (route) => {
      await held;
      await json(route, 502, err("internal_error"));
    };
    const answered = page.waitForResponse((r) => r.url().endsWith("/api/v1/account/delete/cancel"));
    await bar(page, "deletion-banner-cancel").click();
    await expect.poll(() => server.cancels).toBe(1);
    server.due = null;
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("fulc:account-deletion-changed")));
    await expect(bar(page)).toHaveCount(0);
    release();
    await answered;
    await page.evaluate(() => new Promise((r) => setTimeout(r, 100)));
    await expect(bar(page)).toHaveCount(0);
    await page.reload();
    await waitForDesktop(page);
    await expect(bar(page)).toHaveCount(0);
  });

  test("re-auth needed: the request asks to sign in again, in the window, and nothing is pending", async ({ page }) => {
    await boot(page);
    await openAccount(page);
    server.deleteAnswer = (route) => json(route, 403, err("reauth_required"));
    await win(page, "ac-delete-confirm").fill("delete my account");
    await win(page, "ac-delete-button").click();
    await expect(win(page, "ac-delete-notice")).toContainText("sign in again");
    await expect(win(page, "ac-delete-signin")).toBeVisible();
    await expect(bar(page)).toHaveCount(0);
  });

  test("a member sees the banner and its date but no Cancel button", async ({ page }) => {
    await boot(page, "member");
    server.due = DUE;
    await page.reload();
    await waitForDesktop(page);
    await expect(bar(page, "deletion-banner-text")).toContainText("This account will be deleted on");
    await expect(bar(page, "deletion-banner-cancel")).toHaveCount(0);
  });
});
