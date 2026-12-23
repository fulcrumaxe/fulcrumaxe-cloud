// apps/workspace/e2e/team-console.spec.ts
//
// The Team app's Console tab on the built dist, at desktop, phone and tablet, engine calls answered by page.route(). The model is in test/team-console.test.mjs; this covers
// the tab and its roles, the lanes, the gap banner, the requests an idle page makes (counted), inert server strings, and axe and contrast.
import { test, expect, type Page, type Route } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { waitForDesktop } from "./helpers/boot";
import { HOSTILE, REPO_A, makeFixtures } from "../test/fixtures/team/fixtures.mjs";

const BASE = "/api/v1/engine";
const WIN = `#windows-container .fulc-window[data-app-id="team"]`;
const THEMES = ["classic-crt", "nord", "cyberpunk"]; // the darkest, the lightest and the lowest-contrast of the eight themes
const t = (page: Page, id: string) => page.locator(`${WIN} [data-testid="${id}"]`);
const json = (route: Route, body: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Opens the Team app on mocked engine reads; the account event stream is one the test writes to (window.__push). `mock.timeline` may be replaced by a test. */
async function setup(page: Page, timeline?: Obj) {
  const F = makeFixtures(Date.now());
  const mock = { timeline: timeline ?? F.timeline(), reads: [] as string[] };
  await page.addInitScript(() => {
    const w = window as unknown as { __push: (s: string) => void; __opened: number };
    const real = window.fetch.bind(window);
    let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
    w.__opened = 0;
    w.__push = (s) => ctrl?.enqueue(new TextEncoder().encode(s));
    window.fetch = (input, init) => {
      const u = new URL(typeof input === "string" ? input : input instanceof Request ? input.url : String(input), location.href);
      if (u.pathname !== "/api/v1/events" || u.searchParams.has("watch")) return real(input, init);
      const body = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; w.__opened += 1; init?.signal?.addEventListener("abort", () => { try { c.error(new DOMException("aborted", "AbortError")); } catch { /* closed */ } }); } });
      return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }));
    };
  });
  await page.route((u) => u.pathname === "/api/v1/events" && u.searchParams.has("watch"), () => new Promise<void>(() => {}));
  await page.route((u) => u.pathname.startsWith("/api/v1/repos/") && u.pathname.includes("/decision-settings"), (r) => json(r, F.dials()));
  await page.route((u) => u.pathname === "/api/runners", (r) => json(r, F.fleet([F.runner()])));
  await page.route((u) => u.pathname.startsWith(BASE), (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p.endsWith("/timeline")) { mock.reads.push(p); return json(route, mock.timeline); }
    const panels: Obj = { agents: F.envelope([F.agent()]), lanes: F.envelope([F.lane()]), gates: F.envelope([]), log: F.envelope([F.logLine()]), stats: F.stats(), usage: F.usage(), plan: F.plan(), commands: { commands: [] } };
    const body = p === `${BASE}/settings` ? F.settings() : p === `${BASE}/repos` ? { items: [F.repo()] } : panels[p.split("/").pop()!];
    return body ? json(route, body) : route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: { code: "not_found", message: "x", request_id: "r" } }) });
  });
  await page.goto("/");
  await waitForDesktop(page);
  await page.locator('.dock-icon[data-app-id="team"]').click();
  await expect(t(page, "tm-loading")).toHaveCount(0);
  await expect(t(page, "tm-tab-console")).toBeVisible();
  return { mock, F };
}
const openConsole = async (page: Page) => { await t(page, "tm-tab-console").click(); await expect(t(page, "tc-lanes")).toBeVisible(); };
const notice = (panels: string[]) => `event: engine.changed\ndata: ${JSON.stringify({ id: "e" + Math.random(), type: "engine.changed", created_at: new Date().toISOString(), data: { repo_id: REPO_A, session_id: "s", last_seq: 9, panels } })}\n\n`;
/** Writes a frame to the account stream once the shell has opened it (an idle shell closes it; a pointer event wakes it). */
const push = (page: Page, frame: string) => expect.poll(() => page.evaluate((f) => { window.dispatchEvent(new Event("pointerdown")); const w = window as unknown as { __opened: number; __push: (s: string) => void }; if (w.__opened < 1) return false; w.__push(f); return true; }, frame), { timeout: 30_000 }).toBe(true);

test.describe("Console tab", () => {
  test("a tablist with the Console as a second tab; the lanes show start, stop, verdict and tokens, and each panel its data age", async ({ page }) => {
    const { mock } = await setup(page);
    await expect(page.locator(`${WIN} [role="tablist"] [role="tab"]`)).toHaveCount(2);
    await expect(t(page, "tm-tab-team")).toHaveAttribute("aria-selected", "true");
    expect(mock.reads).toEqual([]); // not chosen: nothing read
    await openConsole(page);
    await expect(t(page, "tm-tab-console")).toHaveAttribute("aria-selected", "true");
    await expect(t(page, "tm-console")).toHaveAttribute("role", "tabpanel");
    await expect(t(page, "tc-lane")).toHaveCount(2);
    const done = t(page, "tc-lane").filter({ hasText: "executor" });
    await expect(done).toContainText("stopped · passed");
    await expect(done.getByTestId("tc-lane-tokens")).toHaveText("Tokens: in 1,200 · out 340 · cache read 9,000 · cache write 150");
    await expect(done.getByTestId("tc-lane-when")).toContainText(/^started \d\d:\d\d · stopped \d\d:\d\d · 10 min$/);
    await expect(t(page, "tc-lane").filter({ hasText: "code-reviewer" }).getByTestId("tc-lane-tokens")).toHaveText("Tokens: no figure");
    await expect(t(page, "tc-event")).toHaveCount(2);
    for (const id of ["tc-lanes", "tc-events"]) await expect(t(page, id + "-asof")).toHaveText(/^As of \d\d:\d\d \(\d+ min ago\)$/);
    await expect(t(page, "tc-gap")).toBeHidden();
    await t(page, "tm-tab-console").focus(); // arrows move between the tabs and focus follows; the Team tab brings the panels back
    await page.keyboard.press("ArrowLeft");
    await expect(t(page, "tm-tab-team")).toBeFocused();
    await expect(t(page, "tm-console")).toBeHidden();
    await expect(t(page, "tm-agents")).toBeVisible();
    expect(await page.evaluate(() => { const a = document.querySelector(".tm-app") as HTMLElement; return a.scrollWidth <= a.clientWidth + 1; })).toBe(true); // no sideways scroll
  });

  test("a gap shows a banner that has no way to be dismissed and stays through the next read", async ({ page }) => {
    const F = makeFixtures(Date.now());
    const { mock } = await setup(page, F.timeline(undefined, { missing_events: 4, gaps: [{ from_seq: 3, to_seq: 6, before_ts: F.iso(500) }], withheld_events: 1 }));
    await openConsole(page);
    await expect(t(page, "tc-gap")).toContainText(/Events missing since \d\d:\d\d \(4 events\)\. 1 event on this page could not be shown/);
    await expect(t(page, "tc-gap").locator("button, a")).toHaveCount(0);
    await push(page, notice(["log"]));
    await expect.poll(() => mock.reads.length, { timeout: 30_000 }).toBe(2);
    await expect(t(page, "tc-gap")).toBeVisible();
  });

  test("an idle page makes no timeline read; a notice makes one, several inside the 10 s gate make one more; leaving the tab stops them", async ({ page }) => {
    const { mock } = await setup(page);
    await page.waitForTimeout(3000);
    expect(mock.reads.length).toBe(0);
    await openConsole(page);
    await expect.poll(() => mock.reads.length).toBe(1);
    await page.waitForTimeout(4000);
    expect(mock.reads.length).toBe(1); // no timer poll
    await push(page, notice(["lanes"]));
    await expect.poll(() => mock.reads.length, { timeout: 30_000 }).toBe(2);
    for (let i = 0; i < 4; i++) await push(page, notice(["agents"]));
    await page.waitForTimeout(3000);
    expect(mock.reads.length).toBe(2); // inside 10 s of the last read: held
    await expect.poll(() => mock.reads.length, { timeout: 30_000 }).toBe(3);
    await t(page, "tm-tab-team").click();
    await push(page, notice(["lanes"]));
    await page.waitForTimeout(14_000);
    expect(mock.reads.length).toBe(3);
  });

  test("every server string is a text node: a hostile role and reason render inert", async ({ page }) => {
    const F = makeFixtures(Date.now());
    const items = F.timelineItems().map((i: Obj) => (i.kind === "agent_started" ? { ...i, detail: { ...i.detail, role: HOSTILE } } : i.kind === "spawn_blocked" ? { ...i, detail: { ...i.detail, role: HOSTILE, reason: HOSTILE } } : i));
    await setup(page, F.timeline(items));
    await openConsole(page);
    await expect(t(page, "tc-lane").first()).toContainText(HOSTILE);
    await expect(t(page, "tc-event").filter({ hasText: "blocked" })).toContainText(HOSTILE);
    await expect(t(page, "tc-lane").first().locator(".tm-role bdi")).toHaveCount(1);
    await expect(page.locator(`${WIN} #tm-console :is(img, script, iframe, b, a, svg)`)).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  });

  test("a Why? link on a blocked spawn, a stopped engine and a gate opens one sentence and a next step; an unknown reason gets the neutral line; all text nodes", async ({ page }) => {
    const F = makeFixtures(Date.now());
    const SID = "0b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8", row = (seq: number, ago: number, kind: string, detail: Obj) => ({ session_id: SID, seq, ts: F.iso(ago), kind, detail });
    await setup(page, F.timeline([
      row(5, 10, "spawn_blocked", { role: "executor", discussion: 9, reason: "planned_prs" }), row(4, 20, "host_stopped", { reason: "crash_loop" }),
      row(3, 30, "gate_receipt", { pr: 7, gate: "security_review", result: "fail", head_sha: "a".repeat(40) }), row(2, 40, "spawn_blocked", { role: "executor", reason: HOSTILE }), row(1, 50, "merged", { pr: 7 }),
    ]));
    await openConsole(page);
    await expect(t(page, "tc-event")).toHaveCount(5);
    await expect(t(page, "tc-why")).toHaveCount(4); // the merge has none
    const row0 = t(page, "tc-event").nth(0);
    await expect(row0.getByTestId("tc-why")).toHaveAttribute("aria-expanded", "false");
    await expect(row0.getByTestId("tc-why-text")).toBeHidden();
    await row0.getByTestId("tc-why").click();
    await expect(row0.getByTestId("tc-why")).toHaveAttribute("aria-expanded", "true");
    await expect(row0.getByTestId("tc-why-text")).toContainText("The Spec does not say how many pull requests it needs");
    await expect(row0.getByTestId("tc-why-text")).toContainText("Next: Add a planned_prs: N line");
    await t(page, "tc-event").nth(1).getByTestId("tc-why").click();
    await expect(t(page, "tc-event").nth(1).getByTestId("tc-why-text")).toContainText("The engine kept crashing");
    await t(page, "tc-event").nth(2).getByTestId("tc-why").click();
    await expect(t(page, "tc-event").nth(2).getByTestId("tc-why-text")).toContainText("The security review failed.");
    await t(page, "tc-event").nth(3).getByTestId("tc-why").click();
    const unknown = t(page, "tc-event").nth(3).getByTestId("tc-why-text");
    await expect(unknown).toContainText("this page does not know");
    await expect(unknown).not.toContainText(HOSTILE);
    await row0.getByTestId("tc-why").click(); // a second click closes it
    await expect(row0.getByTestId("tc-why-text")).toBeHidden();
    await expect(page.locator(`${WIN} #tm-console :is(img, script, iframe, b, a, svg)`)).toHaveCount(0);
    expect(await page.evaluate(() => { const a = document.querySelector(".tm-app") as HTMLElement; return a.scrollWidth <= a.clientWidth + 1; })).toBe(true); // no sideways scroll at any width
    const box = await row0.getByTestId("tc-why").boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44); // a touch target
  });

  test("an open Why? and the focus on its button survive a rebuild of the list; a table that cannot be fetched says so", async ({ page }) => {
    const F = makeFixtures(Date.now());
    const SID = "0b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8", row = (seq: number, ago: number, kind: string, detail: Obj) => ({ session_id: SID, seq, ts: F.iso(ago), kind, detail });
    const first = [row(2, 20, "spawn_blocked", { role: "executor", discussion: 9, reason: "planned_prs" }), row(1, 30, "host_stopped", { reason: "crash_loop" })];
    const { mock } = await setup(page, F.timeline(first));
    await openConsole(page);
    const why = t(page, "tc-event").nth(0).getByTestId("tc-why");
    await why.click();
    await expect(t(page, "tc-why-text").first()).toContainText("The Spec does not say how many pull requests it needs");
    await why.focus();
    mock.timeline = F.timeline([row(3, 5, "merged", { pr: 7 }), ...first]); // a new row on top: the list is drawn again
    await push(page, notice(["log"]));
    await expect.poll(() => mock.reads.length, { timeout: 30_000 }).toBe(2);
    await expect(t(page, "tc-event")).toHaveCount(3);
    const again = t(page, "tc-event").nth(1).getByTestId("tc-why");
    await expect(again).toHaveAttribute("aria-expanded", "true");
    await expect(t(page, "tc-event").nth(1).getByTestId("tc-why-text")).toBeVisible();
    await expect(again).toBeFocused();
  });

  test("a Why? whose table cannot be fetched shows a plain line instead of a dead button", async ({ page }) => {
    await page.route((u) => u.pathname.endsWith("/team-why.js"), (r) => r.abort());
    await setup(page);
    await openConsole(page);
    const why = t(page, "tc-event").filter({ hasText: "blocked" }).getByTestId("tc-why");
    await why.click();
    await expect(t(page, "tc-event").filter({ hasText: "blocked" }).getByTestId("tc-why-text")).toHaveText("The explanation could not be loaded. Reload the page to see it.");
  });

  test("axe finds nothing serious (its contrast rule holds 4.5 for the text) and the tab shows a focus ring of 2 px or more, in three themes", async ({ page }) => {
    await setup(page);
    await openConsole(page);
    for (const theme of THEMES) {
      await page.evaluate(async (id) => { const m = await import(new URL("core/theme-manager.js", document.baseURI).href); await m.FULCTheme.apply(id); }, theme);
      const res = await new AxeBuilder({ page }).include(WIN).exclude(`${WIN} .window-titlebar`).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa", "best-practice"]).analyze();
      expect(res.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id), theme).toEqual([]);
      await t(page, "tm-tab-console").focus();
      await page.keyboard.press("Shift+Tab"); await page.keyboard.press("Tab"); // :focus-visible holds only for the keyboard
      expect(await t(page, "tm-tab-console").evaluate((el) => { const c = getComputedStyle(el); return el.matches(":focus-visible") && c.outlineStyle !== "none" && parseFloat(c.outlineWidth) >= 2; }), theme).toBe(true);
    }
  });
});
