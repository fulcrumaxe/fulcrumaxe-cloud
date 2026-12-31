// apps/workspace/e2e/team-console-asks.spec.ts
//
// The Team app's Console tab pins the repo's open asks as cards with the Needs you app's own controls, on the built dist at desktop and phone (and tablet), engine calls answered
// by page.route(). The controller is the Needs you one narrowed to a repo (unit tests: test/team-console-asks.test.mjs); this covers Approve, Decline and Defer with the cleaned
// note, a decision ask through the decision route, an answered ask leaving, the Console and Needs you agreeing, a member seeing no control, a hostile ask drawing inert, and
// that nothing reads on a timer.
import { test, expect, type Page, type Route } from "@playwright/test";
import { waitForDesktop } from "./helpers/boot";
import { HOSTILE, REPO_A, makeFixtures } from "../test/fixtures/team/fixtures.mjs";

const BASE = "/api/v1/engine";
const WIN = `#windows-container .fulc-window[data-app-id="team"]`;
const NY = `#windows-container .fulc-window[data-app-id="needs-you"]`;
const DEC = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const CMD = "11111111-2222-4333-8444-555555555555";
const t = (page: Page, id: string) => page.locator(`${WIN} [data-testid="${id}"]`);
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const ask = (over: Obj = {}) => ({ ask_id: "0123456789abcdef", ask_kind: "owner_decision", source: "team_log", discussion: 42, pr: null, raised_at: ago(30), cleared_at: null, how: null, ...over });
const decisionAsk = (over: Obj = {}) => ask({ ask_id: "fedcba9876543210", ask_kind: "decision", source: "decide", decision_id: DEC, decision_type: "merge_pr", discussion: null, pr: 7, ...over });
const notice = (panels: string[]) => `event: engine.changed\ndata: ${JSON.stringify({ id: "e" + Math.random(), type: "engine.changed", created_at: new Date().toISOString(), data: { repo_id: REPO_A, session_id: "s", last_seq: 9, panels } })}\n\n`;

async function setup(page: Page, tweak: Obj = {}) {
  const F = makeFixtures(Date.now());
  const mock = { asks: [ask(), decisionAsk()] as Obj[], admin: true, reads: [] as string[], posts: [] as Obj[], commands: [] as Obj[], ...tweak };
  await page.addInitScript(() => {
    const w = window as unknown as { __push: (s: string) => void; __opened: number; __pwned?: number };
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
  await page.route((u) => u.pathname === "/api/cloud/auth/me", async (route) => { const res = await route.fetch(); await route.fulfill({ response: res, json: { ...(await res.json()), is_admin: mock.admin } }); });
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
    if (req.method() === "POST" && p.endsWith("/watch")) return json(route, { ok: true });
    if (req.method() === "POST") {
      mock.posts.push({ path: p, body: req.postDataJSON(), key: req.headers()["idempotency-key"] });
      if (p.endsWith("/answer")) { mock.asks = mock.asks.filter((a) => a.decision_id !== DEC); return json(route, { decision_id: DEC, choice: (req.postDataJSON() as Obj).choice }); }
      const body = req.postDataJSON() as Obj;
      mock.commands = [{ id: CMD, state: "pending", refusal: null, kind: "answer_ask", args: body.args, expires_at: new Date(Date.now() + 600_000).toISOString(), acked_at: null }];
      return json(route, { command_id: CMD, state: "pending", expires_at: mock.commands[0]!.expires_at }, 201);
    }
    if (p.endsWith("/asks")) { mock.reads.push(p); return json(route, { items: mock.asks, ...fresh }); }
    if (p.endsWith("/commands")) return json(route, { commands: mock.commands });
    if (p.endsWith("/timeline")) return json(route, F.timeline());
    const panels: Obj = { agents: F.envelope([F.agent()]), lanes: F.envelope([F.lane()]), gates: F.envelope([]), log: F.envelope([F.logLine()]), stats: F.stats(), usage: F.usage(), plan: F.plan() };
    const body = p === `${BASE}/settings` ? F.settings() : p === `${BASE}/repos` ? { items: [repo], ...fresh } : panels[p.split("/").pop()!];
    return body ? json(route, body) : route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: { code: "not_found", message: "x", request_id: "r" } }) });
  });
  await page.goto("/");
  await waitForDesktop(page);
  await page.locator('.dock-icon[data-app-id="team"]').click();
  await expect(t(page, "tm-loading")).toHaveCount(0);
  return { mock, F };
}
const openConsole = async (page: Page) => { await t(page, "tm-tab-console").click(); await expect(t(page, "tc-lanes")).toBeVisible(); };
const card = (page: Page, which: "command" | "decision") => t(page, "tc-ask").nth(which === "command" ? 0 : 1);
/** Writes a frame to the account stream once the shell has opened it (an idle shell closes it; a pointer event wakes it). */
const push = (page: Page, frame: string) => expect.poll(() => page.evaluate((f) => { window.dispatchEvent(new Event("pointerdown")); const w = window as unknown as { __opened: number; __push: (s: string) => void }; if (w.__opened < 1) return false; w.__push(f); return true; }, frame), { timeout: 30_000 }).toBe(true);
const noSideScroll = (page: Page) => page.evaluate(() => { const a = document.querySelector(".tm-app") as HTMLElement; return a.scrollWidth <= a.clientWidth + 1; });

test.describe("Console: asks and decisions", () => {
  test("open asks are pinned as cards with Approve, Decline and Defer and a note; a decision ask has Approve and Decline and no note; the tab fits the window", async ({ page }) => {
    await setup(page);
    await openConsole(page);
    await expect(t(page, "tc-ask")).toHaveCount(2);
    await expect(page.locator(`${WIN} #tc-asks-h`)).toHaveText("Needs you (2 open asks)");
    const c = card(page, "command"), d = card(page, "decision");
    await expect(c.locator("[data-testid='tc-ask-means']")).toHaveText("The engine needs your decision. Approve tells the engine yes and Decline tells it no. The engine decides how, and nothing is forced. Defer leaves it open for now.");
    await expect(d.locator("[data-testid='tc-ask-means']")).toHaveText("Approve tells the engine yes and Decline tells it no. The engine decides how, and nothing is forced.");
    await expect(c.locator("[data-act^='choice-']")).toHaveText(["Approve", "Decline", "Defer"]);
    await expect(c.locator("input.ny-note")).toHaveCount(1);
    await expect(d.locator("[data-act^='choice-']")).toHaveText(["Approve", "Decline"]);
    await expect(d.locator("input.ny-note")).toHaveCount(0);
    expect(await noSideScroll(page)).toBe(true);
  });

  for (const [choice, label] of [["approve", "Approve"], ["decline", "Decline"], ["defer", "Defer"]] as const) {
    test(`${label} sends one answer_ask through the commands route with the typed note, and the card says it was sent`, async ({ page }) => {
      const { mock } = await setup(page);
      await openConsole(page);
      const c = card(page, "command");
      await c.locator("input.ny-note").fill("  ship it after lunch  ");
      await c.locator(`[data-act="choice-${choice}"]`).click();
      await expect.poll(() => mock.posts.length).toBe(1);
      expect(mock.posts[0]).toMatchObject({ body: { kind: "answer_ask", args: { ask_id: "0123456789abcdef", choice, note: "ship it after lunch" } } });
      expect(mock.posts[0]!.path).toBe(`${BASE}/repos/${REPO_A}/commands`);
      await expect(c.locator('[data-testid="ny-sent"]')).toContainText(`Sent: ${label}`);
      await expect(c.locator('[data-testid="ny-note-sent"] q')).toHaveText("ship it after lunch");
      await c.locator(`[data-act="choice-${choice}"]`).click({ force: true }); // a second press is ignored
      expect(mock.posts.length).toBe(1);
    });
  }

  test("a note with markup or control words is refused before anything is sent", async ({ page }) => {
    const { mock } = await setup(page);
    await openConsole(page);
    const c = card(page, "command");
    await c.locator("input.ny-note").fill("<img src=x onerror=alert(1)>");
    await c.locator('[data-act="choice-approve"]').click();
    await expect(t(page, "tc-asks")).toContainText("can't hold square or angle brackets");
    expect(mock.posts).toEqual([]);
  });

  test("a decision ask is answered through the decision route and leaves the list once the engine clears it", async ({ page }) => {
    const { mock } = await setup(page);
    await openConsole(page);
    await card(page, "decision").locator('[data-act="choice-approve"]').click();
    await expect.poll(() => mock.posts.length).toBe(1);
    expect(mock.posts[0]).toMatchObject({ path: `${BASE}/decisions/${DEC}/answer`, body: { choice: "approve" } });
    await expect(card(page, "decision").locator('[data-testid="ny-sent"]')).toContainText("Answered: Approve");
    await push(page, notice(["asks"]));
    await expect(t(page, "tc-ask")).toHaveCount(1, { timeout: 30_000 });
    await expect(t(page, "tc-ask")).not.toContainText("approve or decline a step");
    await expect(page.locator(`${WIN} #tc-asks-h`)).toHaveText("Needs you (1 open ask)");
  });

  test("the Console and the Needs you app list the same asks, and an answer in one is gone from the other", async ({ page }) => {
    const { mock } = await setup(page);
    await openConsole(page);
    await expect(t(page, "tc-ask")).toHaveCount(2);
    const ids = await t(page, "tc-ask").evaluateAll((els) => els.map((e) => e.getAttribute("data-id")));
    await page.locator('.dock-icon[data-app-id="needs-you"]').click();
    await expect(page.locator(`${NY} h2`)).toHaveText("Needs you (2)");
    expect(await page.locator(`${NY} [data-testid="ny-row"]`).evaluateAll((els) => els.map((e) => e.getAttribute("data-id")))).toEqual(ids);
    await page.locator(`${NY} [data-testid="ny-row"][data-id="${ids[1]}"] [data-act="choice-decline"]`).click();
    await expect.poll(() => mock.posts.length).toBe(1);
    await push(page, notice(["asks"]));
    await expect(page.locator(`${NY} h2`)).toHaveText("Needs you (1)", { timeout: 30_000 });
    await expect(t(page, "tc-ask")).toHaveCount(1, { timeout: 30_000 });
    expect(await t(page, "tc-ask").first().getAttribute("data-id")).toBe(ids[0]);
  });

  test("a member sees the cards and one sentence, and no control, no note and no way to send", async ({ page }) => {
    const { mock } = await setup(page, { admin: false });
    await openConsole(page);
    await expect(t(page, "tc-ask")).toHaveCount(2);
    await expect(t(page, "tc-asks").locator("button, input")).toHaveCount(0);
    await expect(t(page, "tc-asks").locator('[data-testid="ny-readonly"]')).toHaveCount(2);
    await expect(t(page, "tc-asks")).toContainText("Only owners and admins can answer this");
    expect(mock.posts).toEqual([]);
  });

  test("a hostile ask renders inert: no element, no script, no link out of what the cloud sent", async ({ page }) => {
    await setup(page, { asks: [ask({ ask_kind: HOSTILE, discussion: HOSTILE, how: HOSTILE }), ask({ ask_id: HOSTILE, pr: HOSTILE }), decisionAsk({ decision_type: HOSTILE, pr: HOSTILE })] });
    await openConsole(page);
    await expect(t(page, "tc-ask").first()).toBeVisible();
    await expect(page.locator(`${WIN} #tm-console :is(img, script, iframe, svg, b)`)).toHaveCount(0);
    await expect(page.locator(`${WIN} #tc-asks a[href*="javascript"], ${WIN} #tc-asks [onerror]`)).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
    await expect(t(page, "tc-asks")).not.toContainText(HOSTILE);
  });

  test("a refresh while a note is being typed redraws the card and keeps the focus, the caret and the text in the same field", async ({ page }) => {
    const { mock } = await setup(page);
    await openConsole(page);
    const note = card(page, "command").locator("input.ny-note");
    await expect.poll(() => mock.reads.length).toBe(1);
    await note.click();
    await page.keyboard.type("hello world");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft");
    await note.evaluate((el) => { (el as HTMLInputElement & { __old?: boolean }).__old = true; });
    await push(page, notice(["asks"]));
    await expect.poll(() => mock.reads.length, { timeout: 30_000 }).toBe(2);
    // The card was redrawn (the marked element is gone) and the new field holds the focus, the text and the caret.
    await expect.poll(() => page.evaluate(() => {
      const a = document.activeElement as (HTMLInputElement & { __old?: boolean }) | null;
      if (!a || a.getAttribute("data-act") !== "note") return "no-note-focus:" + (a?.tagName ?? "none");
      const row = a.closest("[data-id]");
      return [a.__old === true ? "same-element" : "redrawn", (row?.getAttribute("data-id") ?? "").endsWith("-0123456789abcdef") ? "same-ask" : "other-ask", a.value, a.selectionStart, a.selectionEnd].join("|");
    }), { timeout: 10_000 }).toBe("redrawn|same-ask|hello world|9|9");
    await page.keyboard.type("!");
    await expect(note).toHaveValue("hello wor!ld");
  });

  test("no timer poll: an idle open Console reads the asks once, a notice reads them again, leaving the tab stops it", async ({ page }) => {
    const { mock } = await setup(page);
    await page.waitForTimeout(2000);
    expect(mock.reads.length).toBe(0); // the tab is not chosen
    await openConsole(page);
    await expect.poll(() => mock.reads.length).toBe(1);
    await page.waitForTimeout(5000);
    expect(mock.reads.length).toBe(1);
    await push(page, notice(["asks"]));
    await expect.poll(() => mock.reads.length, { timeout: 30_000 }).toBe(2);
    await t(page, "tm-tab-team").click();
    await push(page, notice(["asks"]));
    await page.waitForTimeout(4000);
    expect(mock.reads.length).toBe(2);
  });
});
