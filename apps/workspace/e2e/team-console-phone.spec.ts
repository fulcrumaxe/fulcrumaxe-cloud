// apps/workspace/e2e/team-console-phone.spec.ts
//
// The Team app and its Console at phone width on the built dist (360 and 390 px on the phone project, and a desktop pass): nothing scrolls sideways, and the controls a person uses
// from a phone (the asks' Approve, Decline and Defer, Halt and Clear halt, Start day, Pause and Resume, the tabs, the repo picker) are touch targets of at least 44 px.
// Engine calls are answered by page.route(); the model is in test/team-console.test.mjs.
import { test, expect, type Page, type Route } from "@playwright/test";
import { waitForDesktop } from "./helpers/boot";
import { makeFixtures } from "../test/fixtures/team/fixtures.mjs";

const BASE = "/api/v1/engine";
const WIN = `#windows-container .fulc-window[data-app-id="team"]`;
const t = (page: Page, id: string) => page.locator(`${WIN} [data-testid="${id}"]`);
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const DEC = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const ask = (over: Obj = {}) => ({ ask_id: "0123456789abcdef", ask_kind: "owner_decision", source: "team_log", discussion: 42, pr: null, raised_at: ago(30), cleared_at: null, how: null, ...over });
const decisionAsk = () => ask({ ask_id: "fedcba9876543210", ask_kind: "decision", source: "decide", decision_id: DEC, decision_type: "engine_merge", discussion: null, pr: 7 });

async function setup(page: Page) {
  const F = makeFixtures(Date.now());
  await page.route((u) => u.pathname === "/api/v1/events" && u.searchParams.has("watch"), () => new Promise<void>(() => {}));
  await page.route((u) => u.pathname.startsWith("/api/v1/repos/") && u.pathname.includes("/decision-settings"), (r) => json(r, F.dials()));
  await page.route((u) => u.pathname === "/api/runners", (r) => json(r, F.fleet([F.runner()])));
  await page.route((u) => u.pathname === "/api/cloud/auth/me", async (route) => { const res = await route.fetch(); await route.fulfill({ response: res, json: { ...(await res.json()), is_admin: true } }); });
  await page.route((u) => u.pathname.startsWith("/api/v1/") && !u.pathname.startsWith(BASE) && u.pathname !== "/api/v1/events", (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p === "/api/v1/setup-requests") return json(route, { requests: [], truncated: false });
    if (p === "/api/v1/merge-ready" || p === "/api/v1/stalled-items") return json(route, { items: [], not_shown: 0 });
    if (p === "/api/v1/verify-sign-in") return json(route, { items: [] });
    if (p === "/api/v1/decision-asks" || p === "/api/v1/work-items") return json(route, { data: [], next_cursor: null });
    return route.fallback();
  });
  await page.route((u) => u.pathname.startsWith(BASE), (route) => {
    const req = route.request(), p = new URL(req.url()).pathname;
    const fresh = { next_cursor: null, as_of: new Date().toISOString(), heard_age_s: 20, source_ages_s: { team_log: 60 }, gaps: [], missing_events: 0 };
    const repo = F.repo({ operate_enabled: true });
    if (p.endsWith("/asks")) return json(route, { items: [ask(), decisionAsk()], ...fresh });
    if (p.endsWith("/commands")) return json(route, { commands: [] });
    if (p.endsWith("/timeline")) return json(route, F.timeline());
    const panels: Obj = { agents: F.envelope([F.agent()]), lanes: F.envelope([F.lane()]), gates: F.envelope([]), log: F.envelope([F.logLine()]), stats: F.stats(), usage: F.usage(), plan: F.plan() };
    const body = p === `${BASE}/settings` ? F.settings({ operate_enabled: true }) : p === `${BASE}/repos` ? { items: [repo], ...fresh } : panels[p.split("/").pop()!];
    return body ? json(route, body) : route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: { code: "not_found", message: "x", request_id: "r" } }) });
  });
  await page.goto("/");
  await waitForDesktop(page);
  await page.locator('.dock-icon[data-app-id="team"]').click();
  await expect(t(page, "tm-loading")).toHaveCount(0);
}
/** Whether anything in the app scrolls sideways: the app, the page, or any visible element wider than the app. */
const sideways = async (page: Page) => { await settled(page); return sidewaysNow(page); };
const sidewaysNow = (page: Page) => page.evaluate((root) => {
  const app = document.querySelector(root + " .tm-app") as HTMLElement; // not the dock's preview copy of the window, which is scaled down
  const box = app.getBoundingClientRect();
  const wide = [...app.querySelectorAll<HTMLElement>("*")].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.right > box.right + 1 && !e.closest("[hidden]"); }).map((e) => (e.getAttribute("data-testid") || e.className || e.tagName).toString());
  return { app: app.scrollWidth - app.clientWidth, page: document.documentElement.scrollWidth - window.innerWidth, wide };
}, WIN);
/** Every control a person presses in the app that is shorter than 44 px (a visible button, select, text or number field, or tab). */
const controls = (page: Page) => page.evaluate((root) => [...document.querySelectorAll<HTMLElement>(`${root} .tm-app :is(button, select, input:not([type=checkbox]):not([type=radio]), [role=tab])`)]
  .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !e.closest("[hidden]"); })
  .map((e) => ({ id: e.getAttribute("data-testid") || e.getAttribute("data-act") || e.className || e.tagName, h: Math.round(e.getBoundingClientRect().height) })), WIN);
/** The window opens with a short scale animation, which shrinks every box while it runs: measure once two reads 150 ms apart agree. */
async function settled(page: Page) {
  let last = "";
  for (let i = 0; i < 40; i += 1) {
    const now = JSON.stringify(await controls(page));
    if (now === last) return;
    last = now;
    await page.waitForTimeout(150);
  }
}
const small = async (page: Page) => { await settled(page); return (await controls(page)).filter((c) => c.h < 44); };

function suite(name: string, project: "phone" | "desktop", width: number) {
  test.describe(name, () => {
    test.beforeEach(async ({ page }, info) => {
      test.skip(info.project.name !== project, `${name} runs on the ${project} project`);
      await page.setViewportSize({ width, height: project === "phone" ? 780 : 800 });
    });
    test("the Team tab: nothing scrolls sideways and every control is a touch target", async ({ page }) => {
      await setup(page);
      await expect(t(page, "tm-op-pause")).toBeVisible();
      const s = await sideways(page);
      expect(s.wide).toEqual([]);
      expect(s.app).toBeLessThanOrEqual(1);
      expect(s.page).toBeLessThanOrEqual(1);
      await settled(page);
      const ids = (await controls(page)).map((c) => c.id);
      for (const id of ["tm-tab-console", "tm-halt-btn", "tm-stop", "tm-op-start", "tm-op-pause", "tm-op-resume"]) expect(ids, id + " was measured").toContain(id);
      expect(await small(page)).toEqual([]);
    });
    test("the Console tab with open asks: nothing scrolls sideways, and Approve, Decline, Defer, the note and the tabs are touch targets", async ({ page }) => {
      await setup(page);
      await t(page, "tm-tab-console").click();
      await expect(t(page, "tc-ask")).toHaveCount(2);
      const s = await sideways(page);
      expect(s.wide).toEqual([]);
      expect(s.app).toBeLessThanOrEqual(1);
      expect(s.page).toBeLessThanOrEqual(1);
      await settled(page);
      const acts = await page.evaluate((root) => [...document.querySelectorAll<HTMLElement>(`${root} .tc-ask [data-act]`)].map((e) => Math.round(e.getBoundingClientRect().height)), WIN);
      expect(acts.length, "the asks' controls were measured").toBeGreaterThanOrEqual(5);
      expect(acts.filter((h) => h < 44)).toEqual([]);
      expect(await small(page)).toEqual([]);
    });
    test("Halt and Clear halt are touch targets, and so is the question that asks first", async ({ page }) => {
      await setup(page);
      await expect(t(page, "tm-halt-btn")).toBeVisible();
      await t(page, "tm-halt-btn").click();
      await expect(t(page, "tm-halt-confirm")).toBeVisible();
      expect(await small(page)).toEqual([]);
      expect((await sideways(page)).wide).toEqual([]);
    });
  });
}

suite("phone 360", "phone", 360);
suite("phone 390", "phone", 390);
suite("desktop", "desktop", 1280);
