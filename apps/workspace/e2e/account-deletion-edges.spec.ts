// apps/workspace/e2e/account-deletion-edges.spec.ts
//
// FU-612: the three paths of the shell-wide deletion banner (core/deletion-banner.js) that only had unit tests:
//   1. the scheduled deletion date is unreadable or missing,
//   2. the network fails while the banner reads the deletion status,
//   3. Cancel races: a double click, and a cancel that finishes after the banner has already cleared.
// Same harness as account-deletion.spec.ts: the built cloud dist, the production CSP, the API mocked with page.route(),
// and the real page clock. Every test also asserts nothing reached the console as an error and checks the state after a reload.

import { test, expect, type Page, type Request, type Route } from "@playwright/test";
import { waitForDesktop } from "./helpers/boot";

const CSP = "script-src 'self'; object-src 'none'; base-uri 'self'; require-trusted-types-for 'script'; trusted-types 'none'";
const DUE = "2027-01-19T12:00:00.000Z";
const json = (route: Route, status: number, body: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
const err = (code: string) => ({ error: { code, message: "SECRET-SERVICE-TEXT", request_id: "r1" } });
const bar = (page: Page, id = "deletion-banner") => page.locator(`[data-testid="${id}"]`);
// What the shell prints for DUE, computed in the page so it uses the page's own locale.
const dateWords = (page: Page) =>
  page.evaluate((iso) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" }), DUE);

type Answer = (r: Route) => Promise<void>;
const server = {
  due: null as unknown,
  role: "owner",
  // Replaces the whole account read when set (a body that omits the field, a network failure, ...).
  account: null as null | Answer,
  cancels: 0,
  cancelAnswer: null as null | Answer,
};

async function boot(page: Page, role = "owner") {
  Object.assign(server, { due: null, role, account: null, cancels: 0, cancelAnswer: null });
  const errors: string[] = [];
  page.on("console", (m) => m.type() === "error" && !m.text().startsWith("Failed to load resource") && errors.push(m.text()));
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  await page.route((u) => u.pathname === "/", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, headers: { ...res.headers(), "content-security-policy": CSP } });
  });
  await page.route("**/api/v1/events", (route) => route.fulfill({ status: 200, contentType: "text/event-stream", body: "event: idle\ndata: {}\n\n" }));
  await page.route("**/api/v1/account", (route) => {
    if (server.account) return server.account(route);
    return json(route, 200, { deletion_due_at: server.due, deletion_confirm_text: "delete my account", your_role: server.role });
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
  await expect.poll(() => fetched.some((u) => u.endsWith("deletion-banner.js"))).toBe(true);
  return errors;
}
const reload = async (page: Page) => {
  const settled = nextAccountRead(page);
  await page.reload();
  await waitForDesktop(page);
  await afterRead(page, settled); // the banner has read the account again, so "no banner" below means "read and found nothing"
};
// The banner re-reads on focus; this is the same event the browser sends when the tab comes back.
const refocus = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("focus")));
// Resolves once the next read of the account has finished (answered or failed) and the page has had a turn to act on it,
// so "still nothing" means "read and found nothing". Register it before the action that causes the read.
const nextAccountRead = (page: Page) =>
  new Promise<void>((resolve) => {
    const done = (r: Request) => {
      if (new URL(r.url()).pathname !== "/api/v1/account") return;
      page.off("requestfinished", done);
      page.off("requestfailed", done);
      resolve();
    };
    page.on("requestfinished", done);
    page.on("requestfailed", done);
  });
// Waits for that read, then one turn of the page, so its handlers have run.
const afterRead = async (page: Page, read: Promise<void>) => {
  await read;
  await page.evaluate(() => new Promise<void>((r) => setTimeout(r, 0)));
};

test.describe("FU-612: deletion banner, unreadable or missing date", () => {
  const unreadable: Array<[string, unknown]> = [
    ["a string that is not a date", "not a date"],
    ["an empty string", ""],
    ["a number instead of a string", 1798000000000],
  ];
  for (const [label, value] of unreadable) {
    test(`${label}: no banner, no error, and none after a reload; a good date later shows the exact sentence`, async ({ page }) => {
      const errors = await boot(page);
      server.due = value;
      await reload(page);
      await expect(bar(page)).toHaveCount(0);
      await expect(page.getByText("This account will be deleted on")).toHaveCount(0);
      await expect(page.locator("body")).not.toContainText(/Invalid Date|undefined|NaN|null/);
      expect(errors).toEqual([]);

      // A later, readable date is picked up on the next read: the bad one did not wedge the banner.
      server.due = DUE;
      await reload(page);
      await expect(bar(page, "deletion-banner-text")).toHaveText(`This account will be deleted on ${await dateWords(page)}.`);
      expect(errors).toEqual([]);
    });
  }

  test("the date field missing or null: no banner, no error, none after a reload", async ({ page }) => {
    const errors = await boot(page);
    server.account = (route) => json(route, 200, { deletion_confirm_text: "delete my account", your_role: "owner" });
    await reload(page);
    await expect(bar(page)).toHaveCount(0);
    server.account = (route) => json(route, 200, { deletion_due_at: null, deletion_confirm_text: "delete my account", your_role: "owner" });
    await reload(page);
    await expect(bar(page)).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("a date that becomes unreadable while the banner is up takes the banner down; after a reload it stays down", async ({ page }) => {
    const errors = await boot(page);
    server.due = DUE;
    await reload(page);
    await expect(bar(page)).toBeVisible();
    server.due = "not a date";
    const read = nextAccountRead(page);
    await refocus(page);
    await afterRead(page, read);
    await expect(bar(page)).toHaveCount(0);
    await reload(page);
    await expect(bar(page)).toHaveCount(0);
    expect(errors).toEqual([]);
  });
});

test.describe("FU-612: deletion banner, network failure while reading the status", () => {
  test("the status read fails on load: no banner, no error; once the network is back the banner appears, also after a reload", async ({ page }) => {
    const errors = await boot(page);
    server.due = DUE;
    server.account = (route) => route.abort("failed");
    await reload(page);
    await expect(bar(page)).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(/Failed to fetch|TypeError|undefined|NaN/);

    server.account = null;
    const read = nextAccountRead(page);
    await refocus(page);
    await afterRead(page, read);
    await expect(bar(page, "deletion-banner-text")).toHaveText(`This account will be deleted on ${await dateWords(page)}.`);
    await expect(bar(page, "deletion-banner-cancel")).toHaveText("Cancel deletion");

    await reload(page);
    await expect(bar(page, "deletion-banner-text")).toHaveText(`This account will be deleted on ${await dateWords(page)}.`);
    expect(errors).toEqual([]);
  });

  test("the status read fails while the banner is up: the banner stays exactly as it was, also after a reload once the network is back", async ({ page }) => {
    const errors = await boot(page);
    server.due = DUE;
    await reload(page);
    const sentence = `This account will be deleted on ${await dateWords(page)}.`;
    await expect(bar(page, "deletion-banner-text")).toHaveText(sentence);

    server.account = (route) => route.abort("failed");
    const read = nextAccountRead(page);
    await refocus(page);
    await afterRead(page, read);
    await expect(bar(page, "deletion-banner-text")).toHaveText(sentence);
    await expect(bar(page, "deletion-banner-cancel")).toBeEnabled();
    await expect(bar(page, "deletion-banner-note")).toHaveCount(0);

    server.account = null;
    await reload(page);
    await expect(bar(page, "deletion-banner-text")).toHaveText(sentence);
    expect(errors).toEqual([]);
  });

  test("a server error on the status read keeps what is on screen and shows no server text", async ({ page }) => {
    const errors = await boot(page);
    server.due = DUE;
    await reload(page);
    await expect(bar(page)).toBeVisible();
    server.account = (route) => json(route, 500, err("internal_error"));
    const read = nextAccountRead(page);
    await refocus(page);
    await afterRead(page, read);
    await expect(bar(page)).toBeVisible();
    await expect(page.locator("body")).not.toContainText("SECRET-SERVICE-TEXT");
    expect(errors).toEqual([]);
  });

  test("Cancel fails on the network: the bar stays, says so in our words, and a retry plus a reload end up cancelled", async ({ page }) => {
    const errors = await boot(page);
    server.due = DUE;
    await reload(page);
    server.cancelAnswer = (route) => route.abort("failed");
    await bar(page, "deletion-banner-cancel").click();
    await expect(bar(page, "deletion-banner-note")).toHaveText("We could not cancel the deletion. Try again.");
    await expect(bar(page, "deletion-banner-cancel")).toBeEnabled();
    await reload(page);
    await expect(bar(page)).toBeVisible();
    server.cancelAnswer = null;
    await bar(page, "deletion-banner-cancel").click();
    await expect(bar(page)).toHaveCount(0);
    await reload(page);
    await expect(bar(page)).toHaveCount(0);
    expect(errors).toEqual([]);
  });
});

test.describe("FU-612: deletion banner, Cancel races", () => {
  test("a double click sends one cancel; the button is disabled meanwhile; the banner goes and stays gone after a reload", async ({ page }) => {
    const errors = await boot(page);
    server.due = DUE;
    await reload(page);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    server.cancelAnswer = async (route) => {
      await gate;
      server.due = null;
      await json(route, 200, { subscription: "none", still_paused: false });
    };
    // force: the second click of a double click lands on a button the first one already disabled.
    await bar(page, "deletion-banner-cancel").click({ clickCount: 2, delay: 20, force: true });
    await expect(bar(page, "deletion-banner-cancel")).toBeDisabled();
    await expect.poll(() => server.cancels).toBe(1);
    release();
    await expect(bar(page)).toHaveCount(0);
    expect(server.cancels).toBe(1);
    await reload(page);
    await expect(bar(page)).toHaveCount(0);
    expect(server.cancels).toBe(1);
    expect(errors).toEqual([]);
  });

  test("the cancel finishes after the banner already cleared (changed elsewhere): the banner stays gone, also after a reload", async ({ page }) => {
    const errors = await boot(page);
    server.due = DUE;
    await reload(page);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    server.cancelAnswer = async (route) => {
      await gate;
      await json(route, 200, { subscription: "none", still_paused: false });
    };
    await bar(page, "deletion-banner-cancel").click();
    await expect.poll(() => server.cancels).toBe(1);
    // Meanwhile the deletion is cancelled elsewhere and the Account window tells the shell.
    server.due = null;
    const read = nextAccountRead(page);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("fulc:account-deletion-changed")));
    await afterRead(page, read);
    await expect(bar(page)).toHaveCount(0);
    // The held cancel is answered now. Whether the shell reads the account again afterwards depends on its version,
    // so wait for the answer itself, then one turn of the page so its handler has run on it.
    const cancelAnswered = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/v1/account/delete/cancel");
    release();
    await cancelAnswered;
    await page.evaluate(() => new Promise<void>((r) => setTimeout(r, 0)));
    await expect(bar(page)).toHaveCount(0);
    await reload(page);
    await expect(bar(page)).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("the server says nothing is pending (cancel raced a cancel elsewhere): the re-read removes the banner; none after a reload", async ({ page }) => {
    const errors = await boot(page);
    server.due = DUE;
    await reload(page);
    server.cancelAnswer = async (route) => {
      server.due = null;
      await json(route, 409, err("no_deletion_pending"));
    };
    await bar(page, "deletion-banner-cancel").click();
    await expect(bar(page)).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText("SECRET-SERVICE-TEXT");
    await reload(page);
    await expect(bar(page)).toHaveCount(0);
    expect(server.cancels).toBe(1);
    expect(errors).toEqual([]);
  });
});
