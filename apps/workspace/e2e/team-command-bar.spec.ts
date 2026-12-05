// apps/workspace/e2e/team-command-bar.spec.ts
//
// The Console's command bar on the built dist, at desktop, phone and tablet, engine calls answered by page.route(). The parser and the card model are in test/team-command-bar.test.mjs;
// this covers typing a phrase, the card, Approve (one POST, once), Cancel (none), unknown text (none), and the card following the command to applied and refused on notices.
import { test, expect, type Page, type Route } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { waitForDesktop } from "./helpers/boot";
import { REPO_A, makeFixtures } from "../test/fixtures/team/fixtures.mjs";

const BASE = "/api/v1/engine";
const WIN = `#windows-container .fulc-window[data-app-id="team"]`;
const t = (page: Page, id: string) => page.locator(`${WIN} [data-testid="${id}"]`);
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Opens the Team app (operate on, an owner) on mocked reads and the Console tab. The account event stream is one the test writes to (window.__push). */
async function setup(page: Page, repo: Obj = {}) {
  const F = makeFixtures(Date.now());
  const mock = { posts: [] as Obj[], commands: [] as Obj[], postStatus: 201 };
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
  await page.route((u) => u.pathname.startsWith(BASE), async (route) => {
    const req = route.request(), p = new URL(req.url()).pathname;
    if (p === `${BASE}/repos/${REPO_A}/commands`) {
      if (req.method() === "POST") {
        mock.posts.push(req.postDataJSON());
        return mock.postStatus === 201 ? json(route, { command_id: "c0000000-0000-4000-8000-000000000001", state: "pending", expires_at: new Date(Date.now() + 540000).toISOString() }, 201)
          : json(route, { error: { code: "halted", message: "x", request_id: "r" } }, mock.postStatus);
      }
      return json(route, { commands: mock.commands });
    }
    if (p.endsWith("/timeline")) return json(route, F.timeline());
    const panels: Obj = { agents: F.envelope([F.agent()]), lanes: F.envelope([F.lane()]), gates: F.envelope([]), log: F.envelope([F.logLine()]), stats: F.stats(), usage: F.usage(), plan: F.plan() };
    const body = p === `${BASE}/settings` ? F.settings({ operate_enabled: true }) : p === `${BASE}/repos` ? { items: [F.repo({ operate_enabled: true, ...repo })] } : panels[p.split("/").pop()!];
    return body ? json(route, body) : route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: { code: "not_found", message: "x", request_id: "r" } }) });
  });
  await page.goto("/");
  await waitForDesktop(page);
  await page.locator('.dock-icon[data-app-id="team"]').click();
  await expect(t(page, "tm-loading")).toHaveCount(0);
  await t(page, "tm-tab-console").click();
  await expect(t(page, "tcb-input")).toBeVisible();
  return { mock, F };
}
const say = async (page: Page, phrase: string) => { await t(page, "tcb-input").fill(phrase); await t(page, "tcb-go").click(); };
const notice = (panels: string[]) => `event: engine.changed\ndata: ${JSON.stringify({ id: "e" + Math.random(), type: "engine.changed", created_at: new Date().toISOString(), data: { repo_id: REPO_A, session_id: "s", last_seq: 9, panels } })}\n\n`;
const push = (page: Page, frame: string) => expect.poll(() => page.evaluate((f) => { window.dispatchEvent(new Event("pointerdown")); const w = window as unknown as { __opened: number; __push: (s: string) => void }; if (w.__opened < 1) return false; w.__push(f); return true; }, frame), { timeout: 30_000 }).toBe(true);

test.describe("Console command bar", () => {
  test("a phrase becomes a card in plain words; Approve posts the commands route once, and a notice carries it to applied", async ({ page }) => {
    const { mock, F } = await setup(page);
    await say(page, "set merge standard to 3 until I change it");
    await expect(t(page, "tcb-words")).toHaveText("Set Standard merges to level 3, until I change it.");
    await expect(t(page, "tcb-approve")).toBeFocused(); // focus moves to the card's first control
    expect(mock.posts).toEqual([]); // typing sends nothing
    await t(page, "tcb-approve").evaluate((b) => { (b as HTMLElement).click(); (b as HTMLElement).click(); }); // two presses in one tick are one send
    await expect(t(page, "tcb-state")).toHaveText(/Sent\. Waiting/);
    expect(mock.posts).toEqual([{ kind: "set_dial", args: { dial_class: "merge.standard", level: 3, ttl: "none" } }]);
    await expect(t(page, "tcb-approve")).toHaveCount(0);
    await expect(t(page, "tcb-state")).toBeFocused(); // focus follows the card, not the removed button
    await expect(t(page, "tcb-live")).toContainText("Sent. Waiting");
    mock.commands = [F.command({ id: "c0000000-0000-4000-8000-000000000001", kind: "set_dial", state: "applied", acked_at: new Date().toISOString() })];
    await push(page, notice(["log"]));
    await expect(t(page, "tcb-state")).toHaveText("Applied. The engine did it.", { timeout: 30_000 });
    expect(mock.posts).toHaveLength(1);
  });

  test("the card follows a refusal in words, and a command the machine never confirmed", async ({ page }) => {
    const { mock, F } = await setup(page);
    await say(page, "stop agent a1b2c3d4e5f60718");
    await t(page, "tcb-approve").click();
    await expect(t(page, "tcb-state")).toContainText("Sent");
    mock.commands = [F.command({ id: "c0000000-0000-4000-8000-000000000001", kind: "stop_agent", state: "refused", refusal: "unknown_agent" })];
    await push(page, notice(["agents"]));
    await expect(t(page, "tcb-state")).toHaveText("Refused. That agent is not running.", { timeout: 30_000 });
    await say(page, "pause the loop");
    await t(page, "tcb-approve").click();
    await expect(t(page, "tcb-card").first().getByTestId("tcb-state")).toContainText("Sent"); // the card waits before the notice comes
    mock.commands = [F.command({ id: "c0000000-0000-4000-8000-000000000001", kind: "pause_loop", state: "not_confirmed" })];
    await push(page, notice(["log"]));
    await expect(t(page, "tcb-card").first().getByTestId("tcb-state")).toContainText("Not confirmed", { timeout: 30_000 });
  });

  test("Cancel and unknown text send nothing; unknown text shows the help", async ({ page }) => {
    const { mock } = await setup(page);
    await say(page, "start the day");
    await t(page, "tcb-cancel").click();
    await expect(t(page, "tcb-state")).toHaveText("Cancelled. Nothing was sent.");
    await expect(t(page, "tcb-input")).toBeFocused();
    await say(page, "<img src=x onerror=window.__pwned=1> make tea");
    await expect(t(page, "tcb-help")).toContainText("nothing was sent");
    await expect(t(page, "tcb-help").locator("li")).toHaveCount(7);
    await expect(page.locator(`${WIN} .tcb :is(img, script, b)`)).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
    await page.waitForTimeout(1500);
    expect(mock.posts).toEqual([]);
  });

  test("a halted repo locks the kinds the server would refuse, with the reason, and keeps pause open; a refusal from the server shows in words", async ({ page }) => {
    const { mock } = await setup(page, { halted: true });
    await say(page, "start the day");
    await expect(t(page, "tcb-approve")).toHaveAttribute("aria-disabled", "true");
    await expect(t(page, "tcb-why")).toHaveText("The engine is halted.");
    await t(page, "tcb-approve").click({ force: true });
    expect(mock.posts).toEqual([]);
    await say(page, "pause");
    await expect(t(page, "tcb-approve").first()).toHaveAttribute("aria-disabled", "false");
    mock.postStatus = 409;
    await t(page, "tcb-approve").first().click();
    await expect(t(page, "tcb-state").first()).toContainText("Not sent. The engine is halted");
  });

  test("controls are 44 px, the page does not scroll sideways, and axe finds nothing serious", async ({ page }) => {
    await setup(page);
    await say(page, "approve ask 0123456789abcdef");
    for (const id of ["tcb-input", "tcb-go", "tcb-approve", "tcb-cancel"]) {
      const box = await t(page, id).boundingBox();
      expect(box!.height, id).toBeGreaterThanOrEqual(44);
    }
    expect(await page.evaluate(() => { const a = document.querySelector(".tm-app") as HTMLElement; return a.scrollWidth <= a.clientWidth + 1; })).toBe(true);
    const res = await new AxeBuilder({ page }).include(WIN).exclude(`${WIN} .window-titlebar`).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa", "best-practice"]).analyze();
    expect(res.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id)).toEqual([]);
  });
});
