// apps/workspace/e2e/pipeline-notices.spec.ts
//
// FU-562 (D#845): the account notices at the top of the Pipeline Inbox, on the built app with the API mocked from its contract fixtures.
// A notice shows in words the app chose (the server sends a kind, never text), can be dismissed, and its one link (the billing portal) is
// followed only when it is on Stripe's billing portal host or this app's own origin. Each test runs on desktop, phone and tablet.

import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { WIN, fx, expectNoPlaceholders, goTab, newMock, openPipeline, press, refusal, setup, tid, type PlanMock } from "./helpers/plan-mock";

const TAX = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa02";
const ENGINES = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01";
const list = () => fx("listAccountNotices", "200-two-notices.json").notices as NonNullable<PlanMock["notices"]>;

const rows = (page: Page) => tid(page, "pl-notice");
const dismissBtn = (page: Page, n: number) => rows(page).nth(n).locator('[data-testid="pl-notice-dismiss"]');
const dismissCalls = (m: PlanMock) => m.posts.filter((p) => /\/dismiss$/.test(p.path));

async function axeClean(page: Page) {
  const res = await new AxeBuilder({ page }).include(WIN).exclude(`${WIN} [data-tab="board"]`).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"]).analyze();
  expect(res.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.impact} ${v.id} ${v.nodes[0]?.html.slice(0, 120)}`)).toEqual([]);
}

async function start(page: Page, m: PlanMock) {
  const s = await setup(page, m);
  await openPipeline(page);
  await goTab(page, "inbox");
  return s;
}

test.describe("FU-562: account notices in the Inbox", () => {
  test("a notice reads in the app's own words, newest first, with a Dismiss control", async ({ page }) => {
    const m = newMock();
    m.notices = list();
    const { errors } = await start(page, m);
    await expect(rows(page)).toHaveCount(2);
    await expect(rows(page).nth(0)).toContainText("Your billing address needs an update");
    await expect(rows(page).nth(1)).toContainText("You are paying for more engines than are running");
    await expect(rows(page).nth(0).locator('[data-testid="pl-notice-action"]')).toHaveText("Update billing address");
    await expect(rows(page).nth(1).locator('[data-testid="pl-notice-action"]')).toHaveCount(0);
    await expect(dismissBtn(page, 0)).toHaveText("Dismiss");
    await expect(tid(page, "pl-notices")).toBeVisible();
    // The Inbox's own empty state below is untouched.
    await expect(tid(page, "pl-inbox")).toBeVisible();
    expect(errors).toEqual([]);
    await expectNoPlaceholders(page);
    await axeClean(page);
  });

  test("an account with no notices shows no notices section at all", async ({ page }) => {
    const m = newMock();
    m.notices = [];
    await start(page, m);
    await expect(tid(page, "pl-notices")).toBeHidden();
    await expect(tid(page, "pl-inbox")).toBeVisible();
  });

  test("a notice list that cannot be read shows nothing and breaks nothing", async ({ page }) => {
    const m = newMock(); // the route is unanswered: 404
    const { errors } = await start(page, m);
    await expect(tid(page, "pl-notices")).toBeHidden();
    await expect(tid(page, "pl-inbox")).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("a kind this app does not know reads as a plain notice and still dismisses", async ({ page }) => {
    const m = newMock();
    m.notices = [{ id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb01", kind: "future.thing", ref: null, created_at: "2026-12-05T09:30:00.000Z" }];
    await start(page, m);
    await expect(rows(page)).toContainText("There is a notice on your account");
    await expect(rows(page)).not.toContainText("future.thing");
    await press(page, dismissBtn(page, 0));
    await expect(rows(page)).toHaveCount(0);
  });

  test("Dismiss sends one POST for that notice, removes only that row, says so, and keeps focus in the list", async ({ page }) => {
    const m = newMock();
    m.notices = list();
    const { errors } = await start(page, m);
    await press(page, dismissBtn(page, 0));
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).nth(0)).toContainText("You are paying for more engines than are running");
    expect(dismissCalls(m).map((p) => p.path)).toEqual([`/api/v1/account/notices/${TAX}/dismiss`]);
    expect(dismissCalls(m)[0]!.type).toBe("application/json");
    await expect(tid(page, "pl-notices-live")).toHaveText("Notice dismissed.");
    await expect(dismissBtn(page, 0)).toBeFocused();
    // The last one: the section goes away and focus lands on something still on screen.
    await press(page, dismissBtn(page, 0));
    await expect(tid(page, "pl-notices")).toBeHidden();
    expect(dismissCalls(m).map((p) => p.path)).toEqual([`/api/v1/account/notices/${TAX}/dismiss`, `/api/v1/account/notices/${ENGINES}/dismiss`]);
    expect(errors).toEqual([]);
  });

  test("a dismissed notice stays gone when the Inbox is read again", async ({ page }) => {
    const m = newMock();
    m.notices = list();
    await start(page, m);
    await press(page, dismissBtn(page, 0));
    await expect(rows(page)).toHaveCount(1);
    await press(page, tid(page, "pl-tab-plan"));
    await press(page, tid(page, "pl-tab-inbox"));
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).nth(0)).not.toContainText("billing address");
  });

  test("a dismissal that fails keeps the notice and says so in words, never the server's text", async ({ page }) => {
    const m = newMock();
    m.notices = list();
    m.dismiss = [refusal(500, "internal_error")];
    await start(page, m);
    await press(page, dismissBtn(page, 0));
    await expect(tid(page, "pl-notice-note")).toHaveText("That notice couldn't be dismissed. Try again.");
    await expect(rows(page)).toHaveCount(2);
    await expect(page.locator(WIN)).not.toContainText("server text that must never be shown");
    // Trying again works.
    await press(page, dismissBtn(page, 0));
    await expect(rows(page)).toHaveCount(1);
    await expect(tid(page, "pl-notice-note")).toHaveCount(0);
  });

  test("a notice the server says is already gone (404) is removed without an error", async ({ page }) => {
    const m = newMock();
    m.notices = list();
    m.dismiss = [refusal(404, "not_found")];
    await start(page, m);
    await press(page, dismissBtn(page, 0));
    await expect(rows(page)).toHaveCount(1);
    await expect(tid(page, "pl-notice-note")).toHaveCount(0);
  });

  test("the billing link is followed when it is on Stripe's billing portal", async ({ page }) => {
    const m = newMock();
    m.notices = list();
    await start(page, m);
    // Stripe is not reachable from the test; the navigation itself is the evidence.
    await page.route("https://billing.stripe.com/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<title>portal</title>" }));
    const nav = page.waitForURL("https://billing.stripe.com/**");
    await press(page, rows(page).nth(0).locator('[data-testid="pl-notice-action"]'));
    await nav;
    expect(m.posts.filter((p) => p.path === "/api/v1/billing/portal-session")).toHaveLength(1);
    expect(JSON.parse(m.posts.find((p) => p.path === "/api/v1/billing/portal-session")!.body!)).toEqual({ return_path: "/" });
  });

  for (const [name, url] of [
    ["a lookalike host", "https://billing.stripe.com.evil.test/p/x"],
    ["another scheme", "javascript:alert(1)"],
    ["plain http", "http://billing.stripe.com/p/x"],
    ["a link with a username", "https://user@billing.stripe.com/p/x"],
    ["another site", "https://evil.test/"],
    ["no link at all", ""],
  ] as const) {
    test(`a billing link that is ${name} is not followed`, async ({ page }) => {
      const m = newMock();
      m.notices = list();
      m.portal = { status: 200, json: { url } };
      await start(page, m);
      const before = page.url();
      await press(page, rows(page).nth(0).locator('[data-testid="pl-notice-action"]'));
      await expect(tid(page, "pl-notice-note")).toHaveText("The billing page couldn't be opened. Try again.");
      expect(page.url()).toBe(before);
    });
  }

  test("only the owner can open billing: a refusal says so, and the notice stays", async ({ page }) => {
    const m = newMock();
    m.notices = list();
    m.portal = refusal(403, "insufficient_role");
    await start(page, m);
    await press(page, rows(page).nth(0).locator('[data-testid="pl-notice-action"]'));
    await expect(tid(page, "pl-notice-note")).toHaveText("Only the account owner can open billing.");
    await expect(rows(page)).toHaveCount(2);
  });

  test("the notices do not need a repository: they show before one is picked", async ({ page }) => {
    const m = newMock();
    m.notices = list();
    await setup(page, m);
    await openPipeline(page);
    await press(page, tid(page, "pl-tab-inbox"));
    await expect(rows(page)).toHaveCount(2);
    await expect(tid(page, "pl-inbox-empty")).toHaveText("Pick a repository to see its proposals.");
  });
});
