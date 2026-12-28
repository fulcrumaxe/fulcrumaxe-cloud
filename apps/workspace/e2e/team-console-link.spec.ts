// apps/workspace/e2e/team-console-link.spec.ts
//
// The Console deep link of an engine email (`#/team/console?repo=<uuid>&item=<kind>:<uuid>`) on the built dist: at 360 and 390 px on the phone project and at desktop width on the
// desktop project, engine calls answered by page.route(). The parser, the shell's keep-and-restore and the item lookup are in test/team-link.test.mjs; this covers the app opening
// on the card, an unknown or other-account item, a settled card read-only, the halt clear that asks for a new sign-in (once, never retried) and returns to the card, and the link
// surviving the sign-in redirect.
import { test, expect, type Page, type Route } from "@playwright/test";
import { waitForDesktop } from "./helpers/boot";
import { REPO_A, REPO_B, makeFixtures } from "../test/fixtures/team/fixtures.mjs";

const BASE = "/api/v1/engine";
const WIN = `#windows-container .fulc-window[data-app-id="team"]`;
const DEC = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const SETTLED = "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const CMD = "11111111-2222-4333-8444-555555555555";
const NYDEC = "cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const UNKNOWN = "dddddddd-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const t = (page: Page, id: string) => page.locator(`${WIN} [data-testid="${id}"]`);
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const ask = (over: Obj = {}) => ({ ask_id: "fedcba9876543210", ask_kind: "decision", source: "decide", decision_id: DEC, decision_type: "engine_merge", discussion: null, pr: 7, raised_at: ago(30), cleared_at: null, how: null, ...over });
const link = (item = "") => `/#/team/console?repo=${REPO_A}${item ? "&item=" + item : ""}`;

// A test can end while a pass-through route is still waiting for the fixture server ("route.fetch: Test ended"), which would fail the whole shard. What a handler
// throws after the test is over is dropped here; a failure during the test still fails it.
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

async function setup(page: Page,{ halted = false, signedIn = true }: { halted?: boolean; signedIn?: boolean } = {}) {
  const F = makeFixtures(Date.now());
  const mock = { clears: 0, signIns: 0, signedIn, asks: [ask(), ask({ ask_id: "0123456789abcdef", decision_id: SETTLED, cleared_at: ago(5), how: "answered_cloud" })] as Obj[] };
  await page.route((u) => u.pathname === "/api/v1/events" && u.searchParams.has("watch"), () => new Promise<void>(() => {}));
  await page.route((u) => u.pathname.startsWith("/api/v1/repos/") && u.pathname.includes("/decision-settings"), (r) => json(r, F.dials()));
  await page.route((u) => u.pathname === "/api/runners", (r) => json(r, F.fleet([F.runner()])));
  await page.route((u) => u.pathname === "/api/cloud/auth/me", async (route) => {
    if (!mock.signedIn) return json(route, { error: { code: "unauthenticated", message: "x", request_id: "r" } }, 401);
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), is_admin: true } });
  });
  // The GitHub sign-in: the page is sent back to "/" with a new session and no fragment, as the real redirect does.
  await page.route((u) => u.pathname === "/api/auth/github", (route) => { mock.signIns += 1; mock.signedIn = true; return route.fulfill({ status: 302, headers: { location: "/" } }); });
  await page.route((u) => u.pathname.startsWith("/api/v1/") && !u.pathname.startsWith(BASE) && u.pathname !== "/api/v1/events", (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p === "/api/v1/setup-requests") return json(route, { requests: [], truncated: false });
    if (p === "/api/v1/merge-ready" || p === "/api/v1/stalled-items") return json(route, { items: [], not_shown: 0 });
    if (p === "/api/v1/verify-sign-in") return json(route, { items: [] });
    if (p === "/api/v1/decision-asks") return json(route, { data: [{ id: NYDEC, work_item_id: "w", decision_type: "start_small_item", label: "Start a small item", options: [{ id: "a", label: "Yes" }, { id: "b", label: "No" }], proposed: "a", rationale: "r", answer_due_at: ago(-60), timeout_outcome: "stop_and_flag", state: "open" }], next_cursor: null });
    if (p === "/api/v1/work-items") return json(route, { data: [], next_cursor: null });
    return route.fallback();
  });
  await page.route((u) => u.pathname.startsWith(BASE), (route) => {
    const req = route.request(), p = new URL(req.url()).pathname;
    const fresh = { next_cursor: null, as_of: new Date().toISOString(), heard_age_s: 20, source_ages_s: { team_log: 60 }, gaps: [], missing_events: 0 };
    const repo = F.repo({ operate_enabled: true, halted });
    if (req.method() === "POST" && p.endsWith("/halt/clear")) { mock.clears += 1; return json(route, { error: { code: "reauth_required", message: "sign in again", request_id: "r" } }, 403); }
    if (p.endsWith("/asks")) return json(route, { items: new URL(req.url()).searchParams.get("state") === "all" ? mock.asks : mock.asks.filter((a) => a.cleared_at === null), ...fresh });
    if (p.endsWith("/commands")) return json(route, { commands: [{ id: CMD, kind: "pause_loop", state: "not_confirmed", refusal: null, args: {}, expires_at: ago(-5), acked_at: null }] });
    if (p.endsWith("/timeline")) return json(route, F.timeline());
    const panels: Obj = { agents: F.envelope([F.agent()]), lanes: F.envelope([F.lane()]), gates: F.envelope([]), log: F.envelope([F.logLine()]), stats: F.stats(), usage: F.usage(), plan: F.plan() };
    const body = p === `${BASE}/settings` ? F.settings({ operate_enabled: true }) : p === `${BASE}/repos` ? { items: [repo], ...fresh } : panels[p.split("/").pop()!];
    return body ? json(route, body) : route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: { code: "not_found", message: "x", request_id: "r" } }) });
  });
  return { mock, F };
}
const open = async (page: Page, hash: string) => {
  await page.goto(hash);
  await waitForDesktop(page);
  await expect(t(page, "tm-app")).toBeVisible();
};
const noSideScroll = (page: Page) => page.evaluate(() => { const a = document.querySelector('#windows-container .fulc-window[data-app-id="team"] .tm-app') as HTMLElement; return a.scrollWidth <= a.clientWidth + 1 && document.documentElement.scrollWidth <= window.innerWidth + 1; });
const focusedLinked = (page: Page) => page.evaluate(() => { const e = document.activeElement; return !!e && e.getAttribute("data-testid") === "tc-ask" && e.getAttribute("data-linked") === "true" ? e.getAttribute("data-id") : null; });

function suite(name: string, project: "phone" | "desktop", width: number) {
  test.describe(name, () => {
    test.beforeEach(async ({ page }, info) => {
      test.skip(info.project.name !== project, `${name} runs on the ${project} project`);
      await page.setViewportSize({ width, height: project === "phone" ? 780 : 800 });
    });

    test("an open ask: the Team app opens on the Console and the linked card is focused; nothing scrolls sideways", async ({ page }) => {
      await setup(page);
      await open(page, link("ask:" + DEC));
      await expect(t(page, "tm-tab-console")).toHaveAttribute("aria-selected", "true");
      await expect(t(page, "tc-ask")).toHaveCount(1);
      await expect.poll(() => focusedLinked(page)).toBe(`engine-${REPO_A}-fedcba9876543210`);
      await expect(t(page, "tc-item")).toBeHidden();
      expect(await noSideScroll(page)).toBe(true);
    });

    test("a repo link opens the Console for that repo with no item panel", async ({ page }) => {
      await setup(page);
      await open(page, link());
      await expect(t(page, "tm-tab-console")).toHaveAttribute("aria-selected", "true");
      await expect(t(page, "tc-lanes")).toBeVisible();
      await expect(t(page, "tc-item")).toBeHidden();
      await expect(t(page, "tm-link-missing")).toBeHidden();
    });

    test("a settled ask opens read-only: its sentence, when it was settled, and no control", async ({ page }) => {
      await setup(page);
      await open(page, link("ask:" + SETTLED));
      await expect(t(page, "tc-item-settled")).toContainText("read-only");
      await expect(t(page, "tc-item-settled")).toContainText("Settled at");
      await expect(page.locator(`${WIN} [data-testid="tc-item"] button`)).toHaveCount(0);
      await expect(page.locator(`${WIN} [data-testid="tc-item-heading"]`)).toBeFocused();
      expect(await noSideScroll(page)).toBe(true);
    });

    test("a command and a decision waiting in Needs you open as cards; the decision has the one way on", async ({ page }) => {
      await setup(page);
      await open(page, link("command:" + CMD));
      await expect(t(page, "tc-item-command")).toHaveText("Pause loop");
      await expect(t(page, "tc-item-state")).toContainText("not confirmed by the machine");
      await open(page, link("ask:" + NYDEC));
      await expect(t(page, "tc-item-decision")).toContainText("Start a small item");
      await expect(t(page, "tc-item-open-needs-you")).toBeVisible();
    });

    test("an unknown item, a repo that is not the person's, and a link that is not as documented all say 'This item is not available'", async ({ page }) => {
      await setup(page);
      await open(page, link("ask:" + UNKNOWN));
      await expect(t(page, "tc-item-missing")).toHaveText("This item is not available");
      await page.goto(`/#/team/console?repo=${REPO_B}&item=ask:${DEC}`);
      await page.reload();
      await waitForDesktop(page);
      await expect(t(page, "tm-link-missing")).toHaveText("This item is not available");
      await expect(page.locator(`${WIN} [data-testid="tc-item-body"]`)).toHaveCount(0);
      await page.goto(`/#/team/console?repo=${REPO_A}&item=halt:${DEC}`);
      await page.reload();
      await waitForDesktop(page);
      await expect(t(page, "tm-link-missing")).toHaveText("This item is not available");
    });

    test("an old sign-in: the clear says to sign in again, sends once and never retries; the button signs in and returns to the Console of the repo", async ({ page }) => {
      const { mock } = await setup(page, { halted: true });
      await open(page, link());
      await t(page, "tm-clear-btn").click();
      await t(page, "tm-halt-yes").click();
      await expect(t(page, "tm-halt-note")).toHaveText("Sign in again to clear the halt");
      await expect(t(page, "tm-reauth")).toBeVisible();
      await page.waitForTimeout(1500);
      expect(mock.clears).toBe(1);
      expect(await page.evaluate(() => window.sessionStorage.getItem("fulc.team-link"))).toBeNull();
      await t(page, "tm-reauth").click();
      await expect.poll(() => mock.signIns).toBe(1);
      await waitForDesktop(page);
      await expect(t(page, "tm-tab-console")).toHaveAttribute("aria-selected", "true");
      await expect(page).toHaveURL(new RegExp(`#/team/console\\?repo=${REPO_A}$`));
      expect(mock.clears).toBe(1);
      expect(await page.evaluate(() => window.sessionStorage.getItem("fulc.team-link"))).toBeNull();
    });

    test("signed out: the link is kept across the sign-in and the Team app opens on the card afterwards", async ({ page }) => {
      const { mock } = await setup(page, { signedIn: false });
      await page.goto(link("ask:" + DEC));
      await page.locator("#cloud-login-github").click();
      await expect.poll(() => mock.signIns).toBe(1);
      await waitForDesktop(page);
      await expect(t(page, "tm-tab-console")).toHaveAttribute("aria-selected", "true");
      await expect.poll(() => focusedLinked(page)).toBe(`engine-${REPO_A}-fedcba9876543210`);
    });
  });
}

suite("phone 360", "phone", 360);
suite("phone 390", "phone", 390);
suite("desktop", "desktop", 1280);
