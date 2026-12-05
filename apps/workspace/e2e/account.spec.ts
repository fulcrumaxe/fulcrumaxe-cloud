// apps/workspace/e2e/account.spec.ts
//
// PH-3.13 H6a, H6b, H6c: the Account window's "Download my data", "Disconnect everything" and "Delete this account", against the built cloud dist served by fixture-server.mjs. The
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
const RESULT = {
  parts: [
    { part: "model_key", label: "Model key", result: "disconnected", message: "Disconnected." },
    { part: "vercel", label: "Vercel", result: "not_connected", message: "Nothing was connected." },
    { part: "hetzner", label: "Hetzner", result: "failed", message: "SECRET-SERVICE-TEXT", reason: "credential_in_use" },
  ],
  installations: [
    { name: "acme-org", app_kind: "team", uninstall_url: "https://github.com/organizations/acme-org/settings/installations/123456" },
    { name: "octocat", app_kind: "site_kit", uninstall_url: "https://github.com/settings/installations/654321" },
    { name: "acme-org", app_kind: "team_readonly", uninstall_url: "https://github.com/organizations/acme-org/settings/installations/777777" },
  ],
};
const FILE = { format_version: 1, exported_at: "2026-12-05T12:00:00.000Z", account_id: "a1", tables: { repos: [{ gh_name: "demo" }] } };

/** What GET /api/v1/account answers, and what the delete and cancel routes do, for the H6c tests. Reset by each boot. */
const DUE = "2027-01-19T12:00:00.000Z";
const state = { account: { deletion_due_at: null as string | null, deletion_confirm_text: "octocat", your_role: "owner" }, deletes: [] as unknown[], cancels: 0, deleteAnswer: null as null | ((route: Route) => Promise<void>), cancelAnswer: null as null | ((route: Route) => Promise<void>) };

async function boot(page: Page, answer: (route: Route) => Promise<void>, disconnect: (route: Route) => Promise<void> = (route) => json(route, 200, RESULT)): Promise<{ posts: number; disconnects: number; errors: string[] }> {
  const seen = { posts: 0, disconnects: 0, errors: [] as string[] };
  state.account = { deletion_due_at: null, deletion_confirm_text: "octocat", your_role: "owner" };
  state.deletes = [];
  state.cancels = 0;
  state.deleteAnswer = null;
  state.cancelAnswer = null;
  page.on("console", (m) => m.type() === "error" && !m.text().startsWith("Failed to load resource") && seen.errors.push(m.text()));
  page.on("pageerror", (e) => seen.errors.push(`pageerror: ${e.message}`));
  await page.route((u) => u.pathname === "/", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, headers: { ...res.headers(), "content-security-policy": CSP } });
  });
  await page.route("**/api/v1/events", (route) => route.fulfill({ status: 200, contentType: "text/event-stream", body: "event: idle\ndata: {}\n\n" }));
  await page.route("**/api/v1/account", (route) => json(route, 200, state.account));
  await page.route("**/api/v1/account/delete", async (route) => {
    state.deletes.push(route.request().postDataJSON());
    if (state.deleteAnswer) return state.deleteAnswer(route);
    state.account.deletion_due_at = DUE;
    return json(route, 200, { due_at: DUE, subscription: "ends_with_period", parts: RESULT.parts.map((p) => ({ ...p, result: "disconnected", reason: null })), installations: RESULT.installations });
  });
  await page.route("**/api/v1/account/delete/cancel", async (route) => {
    state.cancels++;
    if (state.cancelAnswer) return state.cancelAnswer(route);
    state.account.deletion_due_at = null;
    return json(route, 200, { subscription: "none", still_paused: false });
  });
  await page.route("**/api/v1/account/export", (route) => {
    seen.posts++;
    return answer(route);
  });
  await page.route("**/api/v1/account/disconnect-all", (route) => {
    seen.disconnects++;
    return disconnect(route);
  });
  await bootToDesktop(page);
  await page.evaluate(() => (window as unknown as { FULCWM: Record<string, (id: string) => void> }).FULCWM.open("account"));
  await expect(page.locator(WIN)).toBeVisible();
  return seen;
}

test.describe("PH-3.13 H6a, H6b: Account window", () => {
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

  test("delete: a pending-but-unconfirmed answer (502 billing_unconfirmed) reloads the account, so the banner and Cancel deletion appear, and says so", async ({ page }) => {
    await boot(page, (route) => json(route, 200, FILE));
    state.deleteAnswer = (route) => {
      state.account.deletion_due_at = DUE;
      return json(route, 502, err("billing_unconfirmed"));
    };
    await tid(page, "ac-delete-confirm").fill("octocat");
    await tid(page, "ac-delete-button").click();
    await expect(tid(page, "ac-delete-notice")).toContainText("pending");
    await expect(tid(page, "ac-banner")).toBeVisible();
    await expect(tid(page, "ac-cancel-delete")).toBeVisible();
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

  test("Disconnect everything waits for the typed word, then shows each part and the installations by name with GitHub's own links", async ({ page }) => {
    const seen = await boot(page, (route) => json(route, 200, FILE));
    const button = tid(page, "ac-disconnect");
    await expect(button).toBeDisabled();
    await tid(page, "ac-confirm").fill("disconn");
    await expect(button).toBeDisabled();
    await button.click({ force: true });
    expect(seen.disconnects).toBe(0);
    await tid(page, "ac-confirm").fill("disconnect");
    await expect(button).toBeEnabled();
    await button.click();
    await expect(tid(page, "ac-part")).toHaveText(["Model key: Disconnected.", "Vercel: Nothing was connected.", "Couldn't disconnect Hetzner: a server is being deleted with this token. Wait for it to finish, then try again."]);
    await expect(tid(page, "ac-disconnect-notice")).toHaveText("Some parts were not disconnected.");
    await expect(tid(page, "ac-install")).toHaveText([/^acme-org \(Team App\)/, /^octocat \(Site kit App\)/, /^acme-org \(Read-only team App\)/]);
    const links = page.locator(`${WIN} [data-testid="ac-install"] a`);
    await expect(links).toHaveCount(3);
    await expect(links.nth(2)).toHaveAttribute("href", "https://github.com/organizations/acme-org/settings/installations/777777");
    await expect(links.first()).toHaveAttribute("href", "https://github.com/organizations/acme-org/settings/installations/123456");
    await expect(links.first()).toHaveAttribute("target", "_blank");
    await expect(links.first()).toHaveAttribute("rel", /noopener/);
    const text = (await tid(page, "ac-results").textContent()) ?? "";
    expect(text).not.toMatch(/SECRET-SERVICE-TEXT|undefined|null|NaN|\[object|123456/);
    // The word is cleared and the button is off again: a second run needs a second confirmation.
    await expect(tid(page, "ac-confirm")).toHaveValue("");
    await expect(button).toBeDisabled();
    expect(seen.disconnects).toBe(1);
    expect(seen.posts).toBe(0);
    expect(seen.errors).toEqual([]);
  });

  test("with nothing to uninstall it says so, and a clean run reads Done", async ({ page }) => {
    await boot(page, (route) => json(route, 200, FILE), (route) => json(route, 200, { parts: RESULT.parts.map((p) => ({ ...p, result: "disconnected" })), installations: [] }));
    await tid(page, "ac-confirm").fill("Disconnect");
    await tid(page, "ac-disconnect").click();
    await expect(tid(page, "ac-disconnect-notice")).toHaveText("Done.");
    await expect(tid(page, "ac-results")).toContainText("No GitHub installations.");
  });

  for (const [name, status, code, headers, words] of [
    ["an old sign-in", 403, "reauth_required", {}, "sign in again"],
    ["a member", 403, "insufficient_role", {}, "Only owners and admins"],
    ["the cap", 429, "rate_limited", { "retry-after": "1800" }, "30 minutes"],
    ["a server fault", 500, "internal_error", {}, "That didn't work"],
  ] as const) {
    test(`disconnect: ${name} is a fixed sentence, never the server's text, and nothing is shown as removed`, async ({ page }) => {
      await boot(page, (route) => json(route, 200, FILE), (route) => json(route, status, err(code), { ...headers }));
      await tid(page, "ac-confirm").fill("disconnect");
      await tid(page, "ac-disconnect").click();
      const notice = tid(page, "ac-disconnect-notice");
      await expect(notice).toContainText(words);
      expect((await notice.textContent()) ?? "").not.toMatch(/SECRET-SERVICE-TEXT|undefined|null|NaN|\[object/);
      await expect(tid(page, "ac-part")).toHaveCount(0);
      const link = tid(page, "ac-disconnect-signin");
      if (code === "reauth_required") {
        await expect(link).toBeVisible();
        await expect(link).toHaveAttribute("href", "/api/auth/github");
        await expect(link).toHaveAttribute("rel", /noopener/);
      } else {
        await expect(link).toBeHidden();
      }
      // The word stays so the person can try again, and the control is live again.
      await expect(tid(page, "ac-disconnect")).toBeEnabled();
    });
  }

  test("the disconnect controls have no accessibility violations and are full-size touch targets", async ({ page }) => {
    await boot(page, (route) => json(route, 200, FILE));
    await tid(page, "ac-confirm").fill("disconnect");
    await tid(page, "ac-disconnect").click();
    await expect(tid(page, "ac-part")).toHaveCount(3);
    const results = await new AxeBuilder({ page }).include(WIN).analyze();
    expect(results.violations).toEqual([]);
    for (const id of ["ac-confirm", "ac-disconnect"]) expect((await tid(page, id).boundingBox())!.height).toBeGreaterThanOrEqual(44);
  });

  test("Delete this account waits for the typed text, asks once, then shows the date in words, each part, and the banner with Cancel deletion", async ({ page }) => {
    const seen = await boot(page, (route) => json(route, 200, FILE));
    const button = tid(page, "ac-delete-button");
    await expect(tid(page, "ac-delete-label")).toHaveText('Type "octocat" to confirm');
    await expect(tid(page, "ac-banner")).toBeHidden();
    await expect(button).toBeDisabled();
    await tid(page, "ac-delete-confirm").fill("octoca");
    await expect(button).toBeDisabled();
    await button.click({ force: true });
    expect(state.deletes).toHaveLength(0);
    await tid(page, "ac-delete-confirm").fill("OctoCat");
    await expect(button).toBeEnabled();
    await button.click();
    await expect(tid(page, "ac-banner")).toBeVisible();
    const banner = (await tid(page, "ac-banner-text").textContent()) ?? "";
    expect(banner).toMatch(/^This account will be deleted on .*2027\.$/);
    expect(banner).not.toMatch(/T12:00|2027-01|undefined|null|NaN/);
    await expect(tid(page, "ac-delete-notice")).toContainText("Your subscription will end with the period you have paid for.");
    await expect(page.locator(`${WIN} [data-testid="ac-delete-results"] [data-testid="ac-part"]`)).toHaveCount(3);
    expect(state.deletes).toEqual([{ confirm: "OctoCat" }]);
    expect(seen.errors).toEqual([]);
  });

  for (const [name, status, code, headers, words] of [
    ["an old sign-in", 403, "reauth_required", {}, "sign in again"],
    ["a non-owner", 403, "insufficient_role", {}, "Only an owner"],
    ["a wrong text", 422, "confirmation_mismatch", {}, "not the text"],
    ["a second request", 409, "deletion_pending", {}, "already waiting"],
    ["the cap", 429, "rate_limited", { "retry-after": "1800" }, "30 minutes"],
    ["billing down", 502, "internal_error", {}, "Nothing was changed"],
    ["a server fault", 500, "internal_error", {}, "That didn't work"],
  ] as const) {
    test(`delete: ${name} is a fixed sentence, never the server's text, no banner appears and the button works again`, async ({ page }) => {
      await boot(page, (route) => json(route, 200, FILE));
      state.deleteAnswer = (route) => json(route, status, err(code), { ...headers });
      await tid(page, "ac-delete-confirm").fill("octocat");
      await tid(page, "ac-delete-button").click();
      const notice = tid(page, "ac-delete-notice");
      await expect(notice).toContainText(words);
      expect((await notice.textContent()) ?? "").not.toMatch(/SECRET-SERVICE-TEXT|undefined|null|NaN|\[object/);
      await expect(tid(page, "ac-banner")).toBeHidden();
      await expect(tid(page, "ac-delete-button")).toBeEnabled();
      const link = tid(page, "ac-delete-signin");
      if (code === "reauth_required") await expect(link).toHaveAttribute("href", "/api/auth/github");
      else await expect(link).toBeHidden();
    });
  }

  test("a window opened while a deletion is open shows the banner at once; Cancel deletion lifts it; a failing cancel keeps it and says so", async ({ page }) => {
    await boot(page, (route) => json(route, 200, FILE));
    // Re-open the window with the server now reporting an open deletion.
    state.account.deletion_due_at = DUE;
    await page.evaluate(() => (window as unknown as { FULCWM: Record<string, (id: string) => void> }).FULCWM.close("account"));
    await page.evaluate(() => (window as unknown as { FULCWM: Record<string, (id: string) => void> }).FULCWM.open("account"));
    await expect(tid(page, "ac-banner")).toBeVisible();
    await expect(tid(page, "ac-delete-button")).toHaveCount(0);
    state.cancelAnswer = (route) => json(route, 502, err("internal_error"));
    await tid(page, "ac-cancel-delete").click();
    await expect(tid(page, "ac-cancel-notice")).toContainText("Nothing was changed");
    await expect(tid(page, "ac-banner")).toBeVisible();
    state.cancelAnswer = null;
    await tid(page, "ac-cancel-delete").click();
    await expect(tid(page, "ac-banner")).toBeHidden();
    await expect(tid(page, "ac-delete-notice")).toHaveText("Deletion cancelled. Your account is running again.");
    await expect(tid(page, "ac-delete-button")).toBeVisible();
    expect(state.cancels).toBe(2);
  });

  test("when the paid period ended during the window the cancel says to subscribe again", async ({ page }) => {
    await boot(page, (route) => json(route, 200, FILE));
    state.account.deletion_due_at = DUE;
    await page.evaluate(() => (window as unknown as { FULCWM: Record<string, (id: string) => void> }).FULCWM.close("account"));
    await page.evaluate(() => (window as unknown as { FULCWM: Record<string, (id: string) => void> }).FULCWM.open("account"));
    state.cancelAnswer = async (route) => {
      state.account.deletion_due_at = null;
      return json(route, 200, { subscription: "ended", still_paused: false });
    };
    await tid(page, "ac-cancel-delete").click();
    await expect(tid(page, "ac-delete-notice")).toContainText("subscribe again");
  });

  test("the delete controls and the banner have no accessibility violations and are full-size touch targets", async ({ page }) => {
    await boot(page, (route) => json(route, 200, FILE));
    await tid(page, "ac-delete-confirm").fill("octocat");
    for (const id of ["ac-delete-confirm", "ac-delete-button"]) await expect.poll(async () => (await tid(page, id).boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect((await new AxeBuilder({ page }).include(WIN).analyze()).violations).toEqual([]);
    await tid(page, "ac-delete-button").click();
    await expect(tid(page, "ac-banner")).toBeVisible();
    await expect.poll(async () => (await tid(page, "ac-cancel-delete").boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect((await new AxeBuilder({ page }).include(WIN).analyze()).violations).toEqual([]);
  });

  test("a member sees the date but is offered neither Cancel deletion nor the delete form; an earlier owner pause is not called running again", async ({ page }) => {
    await boot(page, (route) => json(route, 200, FILE));
    state.account.deletion_due_at = DUE;
    state.account.your_role = "member";
    await page.evaluate(() => (window as unknown as { FULCWM: Record<string, (id: string) => void> }).FULCWM.close("account"));
    await page.evaluate(() => (window as unknown as { FULCWM: Record<string, (id: string) => void> }).FULCWM.open("account"));
    await expect(tid(page, "ac-banner-text")).toContainText("This account will be deleted on");
    await expect(tid(page, "ac-cancel-delete")).toHaveCount(0);
    state.account.deletion_due_at = null;
    await page.evaluate(() => (window as unknown as { FULCWM: Record<string, (id: string) => void> }).FULCWM.close("account"));
    await page.evaluate(() => (window as unknown as { FULCWM: Record<string, (id: string) => void> }).FULCWM.open("account"));
    await expect(tid(page, "ac-delete")).toContainText("Only an owner can ask");
    await expect(tid(page, "ac-delete-button")).toHaveCount(0);

    state.account.your_role = "admin";
    state.account.deletion_due_at = DUE;
    state.cancelAnswer = async (route) => {
      state.account.deletion_due_at = null;
      return json(route, 200, { subscription: "none", still_paused: true });
    };
    await page.evaluate(() => (window as unknown as { FULCWM: Record<string, (id: string) => void> }).FULCWM.close("account"));
    await page.evaluate(() => (window as unknown as { FULCWM: Record<string, (id: string) => void> }).FULCWM.open("account"));
    await tid(page, "ac-cancel-delete").click();
    await expect(tid(page, "ac-delete-notice")).toContainText("still paused");
    await expect(tid(page, "ac-delete-notice")).not.toContainText("running again");
  });
});
