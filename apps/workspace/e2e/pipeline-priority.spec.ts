// apps/workspace/e2e/pipeline-priority.spec.ts
//
// D#1023: the Priority choice and its Move up / Move down buttons in the Pipeline item pane (pipeline-priority.js,
// loaded with import() from pipeline-insight.js). Routes are mocked as e2e/pipeline.spec.ts mocks them:
// /api/v1/work-items, /repos and the per-item routes answered by page.route() from the repo's contract fixtures,
// with PATCH .../priority added (including `move`, simulated by splicing the mock's own list -- see `moveBefore`
// below). The comparator, the board's chip and its queue order are e2e/pipeline.spec.ts's own tests; this file
// covers only what the item pane's choice, its buttons, their save and their refusal sentences add.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { test, expect, type Page, type Route } from "@playwright/test";
import { bootToDesktop, stepToDesktop } from "./helpers/boot";

// Mirrors pipeline-priority.js's own fixed sentences (not imported: that file's import chain reaches into the shell's
// core/ modules, which only the vitest config -- not this spec's own Node-side collection -- knows how to resolve).
const PRIORITY_FORBIDDEN_SENTENCE = "Only an owner or an admin can change the priority.";
const MOVE_UP_FIRST_SENTENCE = "This is already the first card of this priority in the column.";
const MOVE_DOWN_LAST_SENTENCE = "This is already the last card of this priority in the column.";
const MOVE_STALE_SENTENCE = "The list hasn't been read again since a change, so moving is off until it has.";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const V1 = join(SCRIPT_DIR, "..", "..", "..", "packages", "api", "fixtures", "v1");
const fx = (...p: string[]) => JSON.parse(readFileSync(join(V1, ...p), "utf8"));
const LIST = fx("listWorkItems", "200-page.json");
const REPOS = fx("listRepos", "200-page.json");
const ACTIVITY = fx("getWorkItemActivity", "200-empty.json");
const TIMELINE = fx("getWorkItemTimeline", "200-ok.json");

const ID = LIST.data[0].id as string;
const ID2 = "55555555-5555-4555-8555-555555555571";
const WIN = `#windows-container .fulc-window[data-app-id="pipeline"]`;
const tid = (page: Page, id: string) => page.locator(`${WIN} [data-testid="${id}"]`);
const item = (over: Record<string, unknown>) => ({ ...LIST.data[0], priority: "normal", queue_rank: null, ...over });

interface Mock {
  requests: string[];
  list: { data: Record<string, unknown>[]; next_cursor: string | null };
  patchBodies: Record<string, unknown>[];
  /** Overridable per test: what a PATCH .../priority answers. Default: success, applied onto `list`. */
  patchReply: (id: string, body: Record<string, unknown>) => { status: number; json: unknown } | null;
}

function err(code: string) {
  return { error: { code, message: "server text that must never be shown", request_id: "req_1" } };
}

/**
 * D#1023: a stand-in for the server's `move: { before }`: splices `movedId` to just in front of `beforeId` (to the
 * end when `beforeId` is not found) and gives every waiting-column item a fresh, sequential `queue_rank` within its
 * own stage and priority band, in the array's new order -- enough for the real compareBoardOrder (pipeline-storage.js)
 * to sort the board into exactly that order on the next read, without this mock having to reimplement the server's
 * own rank arithmetic.
 */
function moveBefore(list: { data: Record<string, unknown>[] }, movedId: string, beforeId: string) {
  const arr = list.data;
  const from = arr.findIndex((it) => it.id === movedId);
  if (from === -1) return;
  const [moved] = arr.splice(from, 1);
  const to = arr.findIndex((it) => it.id === beforeId);
  if (to === -1) arr.push(moved);
  else arr.splice(to, 0, moved);
  const bands = new Map<string, number>();
  for (const it of arr) {
    if (!["triaged", "discussing", "spec_ready"].includes(it.stage as string)) continue;
    const key = it.stage + ":" + ((it.priority as string) || "normal");
    const rank = (bands.get(key) ?? 0) + 10;
    bands.set(key, rank);
    it.queue_rank = rank;
  }
}

async function mockApi(page: Page): Promise<Mock> {
  const mock: Mock = { requests: [], list: { data: [item({ id: ID })], next_cursor: null }, patchBodies: [], patchReply: () => null };
  const json = (route: Route, status: number, body: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  await page.route((u) => u.pathname.startsWith("/api/v1/work-items") || u.pathname === "/api/v1/repos", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const p = url.pathname;
    if (p === "/api/v1/work-items" && url.searchParams.get("stage") === "needs_human") return json(route, 200, { data: [], next_cursor: null });
    mock.requests.push(`${req.method()} ${p}`);
    if (p === "/api/v1/repos") return json(route, 200, REPOS);
    if (p === "/api/v1/work-items") return json(route, 200, mock.list);
    const priorityMatch = /^\/api\/v1\/work-items\/([^/]+)\/priority$/.exec(p);
    if (priorityMatch && req.method() === "PATCH") {
      const id = priorityMatch[1];
      const body = JSON.parse(req.postData() || "{}");
      mock.patchBodies.push(body);
      const forced = mock.patchReply(id, body);
      if (forced) return json(route, forced.status, forced.json);
      const idx = mock.list.data.findIndex((it) => it.id === id);
      if (idx === -1) return json(route, 404, err("not_found"));
      if (typeof body.priority === "string") mock.list.data[idx] = { ...mock.list.data[idx], priority: body.priority, queue_rank: null };
      if (body.move && typeof body.move.before === "string") moveBefore(mock.list, id, body.move.before);
      const final = mock.list.data.find((it) => it.id === id);
      return json(route, 200, final);
    }
    if (p.endsWith("/activity")) return json(route, 200, ACTIVITY);
    if (p.endsWith("/timeline")) return json(route, 200, TIMELINE);
    const idMatch = /^\/api\/v1\/work-items\/([^/]+)$/.exec(p);
    const found = idMatch && mock.list.data.find((it) => it.id === idMatch[1]);
    return found ? json(route, 200, found) : json(route, 404, err("not_found"));
  });
  await page.route("**/api/v1/events", (route) => route.fulfill({ status: 200, contentType: "text/event-stream", headers: { "cache-control": "no-store" }, body: "event: idle\ndata: {}\n\n" }));
  return mock;
}

/** Opens the Pipeline app (first boot or after a reload, where no window survives) and waits for its board. */
async function openPipeline(page: Page) {
  await page.evaluate(async () => (await import(new URL("core/cloud-live.js", document.baseURI).href)).default.start());
  await page.evaluate(() => (window as unknown as { FULCWM: Record<string, (id: string) => void> }).FULCWM.open("pipeline"));
  await expect(page.locator(WIN)).toBeVisible();
  await expect(page.locator(WIN)).not.toHaveClass(/opening/);
}

async function setup(page: Page, tweak?: (m: Mock) => void) {
  const errors: string[] = [];
  page.on("console", (m) => { if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) errors.push(m.text()); });
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  const mock = await mockApi(page);
  tweak?.(mock);
  await bootToDesktop(page);
  await openPipeline(page);
  return { errors, mock };
}

async function reload(page: Page) {
  await page.reload();
  await stepToDesktop(page);
  await openPipeline(page);
}

async function openCard(page: Page, id: string) {
  // The detail is an absolute overlay on the right of the board (pipeline-app.css): closing it first keeps a card
  // further down a column, which it could otherwise sit over, clickable.
  const back = tid(page, "pl-back");
  if (await back.count()) await back.click();
  await page.locator(`${WIN} [data-testid="pl-card"][data-id="${id}"]`).click();
  await expect(tid(page, "pl-live")).toBeVisible();
}

const select = (page: Page) => tid(page, "pl-priority-select");
const upBtn = (page: Page) => tid(page, "pl-priority-move-up");
const downBtn = (page: Page) => tid(page, "pl-priority-move-down");

test.describe("D#1023: the Priority choice (mocked API)", () => {
  test("Triaged, Discussing and Spec ready offer the choice and both move buttons; every other column, Done included, offers none of the three", async ({ page }) => {
    const WAITING = [
      item({ id: ID, stage: "triaged" }),
      item({ id: ID2, stage: "discussing" }),
      item({ id: "55555555-5555-4555-8555-555555555572", stage: "spec_ready" }),
    ];
    const OTHER = [
      item({ id: "55555555-5555-4555-8555-555555555573", stage: "in_progress" }),
      item({ id: "55555555-5555-4555-8555-555555555574", stage: "pr_opened" }),
      item({ id: "55555555-5555-4555-8555-555555555575", stage: "changes_requested" }),
      item({ id: "55555555-5555-4555-8555-555555555576", stage: "review_passed" }),
      item({ id: "55555555-5555-4555-8555-555555555577", stage: "needs_human" }),
      item({ id: "55555555-5555-4555-8555-555555555578", stage: "merged" }),
    ];
    const { errors } = await setup(page, (m) => (m.list.data = [...WAITING, ...OTHER]));
    for (const it of WAITING) {
      await openCard(page, it.id as string);
      await expect(select(page)).toBeVisible();
      await expect(upBtn(page)).toBeVisible();
      await expect(downBtn(page)).toBeVisible();
    }
    for (const it of OTHER) {
      await openCard(page, it.id as string);
      await expect(select(page)).toHaveCount(0);
      await expect(upBtn(page)).toHaveCount(0);
      await expect(downBtn(page)).toHaveCount(0);
    }
    expect(errors).toEqual([]);
  });

  test("set to Urgent and save: shown at once with no reload, and after a reload the card and the choice still show Urgent", async ({ page }) => {
    const { errors, mock } = await setup(page, (m) => (m.list.data = [item({ id: ID, stage: "triaged" })]));
    await openCard(page, ID);
    await expect(tid(page, "pl-priority-chip")).toHaveCount(0);
    const itemReads = () => mock.requests.filter((r) => r === `GET /api/v1/work-items/${ID}`).length;
    const readBefore = itemReads();
    await select(page).selectOption("urgent");
    await expect.poll(() => mock.patchBodies).toEqual([{ priority: "urgent" }]);
    // The one item is read again straight away: the board's own poll reads the list, never a single item, and is 20 s off.
    await expect.poll(itemReads, { timeout: 5_000 }).toBeGreaterThan(readBefore);
    await expect(tid(page, "pl-priority-chip")).toHaveText("Urgent", { timeout: 5_000 });
    await expect(tid(page, "pl-priority-error-text")).toHaveCount(0);
    await reload(page);
    await expect(tid(page, "pl-priority-chip")).toHaveText("Urgent");
    await openCard(page, ID);
    await expect(select(page)).toHaveValue("urgent");
    expect(errors).toEqual([]);
  });

  test("a 403 (forbidden or insufficient_role) shows the fixed sentence, the choice reverts, and draws no board change", async ({ page }) => {
    const { errors } = await setup(page, (m) => {
      m.list.data = [item({ id: ID, stage: "triaged", priority: "normal" })];
      m.patchReply = () => ({ status: 403, json: err("insufficient_role") });
    });
    await openCard(page, ID);
    await select(page).selectOption("urgent");
    await expect(tid(page, "pl-priority-error-text")).toHaveText("Only an owner or an admin can change the priority.");
    await expect(select(page)).toHaveValue("normal");
    await expect(tid(page, "pl-priority-chip")).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("any other failure leaves the shown value, says it wasn't saved, and re-reads the list", async ({ page }) => {
    const { errors, mock } = await setup(page, (m) => {
      m.list.data = [item({ id: ID, stage: "triaged", priority: "normal" })];
      m.patchReply = () => ({ status: 409, json: err("not_reorderable") });
    });
    await openCard(page, ID);
    const before = mock.requests.filter((r) => r === "GET /api/v1/work-items").length;
    await select(page).selectOption("urgent");
    await expect(tid(page, "pl-priority-error-text")).toHaveText("The priority wasn't saved. Try again.");
    await expect(select(page)).toHaveValue("normal");
    await expect.poll(() => mock.requests.filter((r) => r === "GET /api/v1/work-items").length).toBeGreaterThan(before);
    expect(errors).toEqual([]);
  });

  test("an open item that advances out of a waiting stage loses the Priority choice and both move buttons at once, with no reload", async ({ page }) => {
    const { errors, mock } = await setup(page, (m) => (m.list.data = [item({ id: ID, stage: "triaged" })]));
    await openCard(page, ID);
    await expect(select(page)).toBeVisible();
    await expect(upBtn(page)).toBeVisible();
    mock.list.data[0] = { ...mock.list.data[0], stage: "in_progress", updated_at: "2026-12-01T00:00:00.000Z" };
    await page.clock.runFor(20_000); // POLL_MS (pipeline-storage.js): the board's fallback re-read while an item is active
    await expect(select(page)).toHaveCount(0);
    await expect(upBtn(page)).toHaveCount(0);
    await expect(downBtn(page)).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("a priority changed elsewhere shows in the open choice, even with the same updated_at", async ({ page }) => {
    const { errors, mock } = await setup(page, (m) => (m.list.data = [item({ id: ID, stage: "triaged" })]));
    await openCard(page, ID);
    await expect(select(page)).toHaveValue("normal");
    mock.list.data[0] = { ...mock.list.data[0], priority: "high" };
    await page.clock.runFor(20_000);
    await expect(select(page)).toHaveValue("high");
    expect(errors).toEqual([]);
  });

  test("a save that was applied but answered an error shows the server's value", async ({ page }) => {
    const { mock } = await setup(page, (m) => (m.list.data = [item({ id: ID, stage: "triaged" })]));
    mock.patchReply = () => {
      mock.list.data[0] = { ...mock.list.data[0], priority: "urgent" };
      return { status: 500, json: err("server_error") };
    };
    await openCard(page, ID);
    await select(page).selectOption("urgent");
    await expect(tid(page, "pl-priority-error-text")).toBeVisible();
    await expect(select(page)).toHaveValue("urgent");
  });

  test("after switching to another item, a change is saved to that item only", async ({ page }) => {
    const { errors, mock } = await setup(page, (m) => (m.list.data = [item({ id: ID, stage: "triaged" }), item({ id: ID2, stage: "triaged", priority: "low" })]));
    await openCard(page, ID);
    await expect(select(page)).toHaveValue("normal");
    // Straight from one open item to the other, with no Back between (the open detail covers the card on a phone).
    await page.locator(`${WIN} [data-testid="pl-card"][data-id="${ID2}"]`).dispatchEvent("click");
    await expect(select(page)).toHaveCount(1);
    await expect(select(page)).toHaveValue("low");
    await select(page).selectOption("high");
    await expect.poll(() => mock.requests.filter((r) => r.startsWith("PATCH "))).toEqual([`PATCH /api/v1/work-items/${ID2}/priority`]);
    expect(errors).toEqual([]);
  });

  test("a redraw for something else keeps the same control and its value", async ({ page }) => {
    const { errors, mock } = await setup(page, (m) => (m.list.data = [item({ id: ID, stage: "triaged", priority: "high" })]));
    await openCard(page, ID);
    await expect(select(page)).toHaveValue("high");
    await select(page).evaluate((el) => ((window as unknown as { __choice: Element }).__choice = el));
    mock.list.data[0] = { ...mock.list.data[0], updated_at: "2026-12-01T00:00:00.000Z" };
    await page.clock.runFor(20_000);
    await expect.poll(() => mock.requests.filter((r) => r === "GET /api/v1/work-items").length).toBeGreaterThan(1);
    await page.clock.runFor(1_000);
    expect(await select(page).evaluate((el) => el === (window as unknown as { __choice: Element }).__choice)).toBe(true);
    await expect(select(page)).toHaveValue("high");
    expect(errors).toEqual([]);
  });

  test("an old error goes away at the next save", async ({ page }) => {
    let fails = true;
    const { mock } = await setup(page, (m) => (m.list.data = [item({ id: ID, stage: "triaged" })]));
    mock.patchReply = () => (fails ? { status: 500, json: err("server_error") } : null);
    await openCard(page, ID);
    await select(page).selectOption("urgent");
    await expect(tid(page, "pl-priority-error-text")).toBeVisible();
    await expect(select(page)).toBeEnabled();
    fails = false;
    await select(page).selectOption("high");
    await expect(select(page)).toHaveValue("high");
    await expect(tid(page, "pl-priority-error-text")).toHaveCount(0);
  });

  test("while the choice is loading it says so, and then shows it", async ({ page }) => {
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    await page.route("**/apps/pipeline/pipeline-priority.js*", async (route) => {
      await held;
      await route.continue();
    });
    await setup(page, (m) => (m.list.data = [item({ id: ID, stage: "triaged" })]));
    await openCard(page, ID);
    await expect(tid(page, "pl-priority-slot")).toHaveText("Priority: loading…");
    release();
    await expect(select(page)).toBeVisible();
  });

  test("when the choice cannot be loaded it says so", async ({ page }) => {
    await page.route("**/apps/pipeline/pipeline-priority.js*", (route) => route.abort());
    await setup(page, (m) => (m.list.data = [item({ id: ID, stage: "triaged" })]));
    await openCard(page, ID);
    await expect(tid(page, "pl-priority-slot")).toHaveText("Priority: could not be loaded. Reload the page to see it.");
    await expect(select(page)).toHaveCount(0);
  });
});

test.describe("D#1023: Move up / Move down (mocked API)", () => {
  const A = ID;
  const B = ID2;
  const C = "55555555-5555-4555-8555-555555555581";
  const D = "55555555-5555-4555-8555-555555555582";
  const queued = (id: string, rank: number) => item({ id, stage: "triaged", priority: "normal", queue_rank: rank });
  const idsIn = (page: Page, colId: string) =>
    page.locator(`${WIN} [data-testid="pl-col-${colId}"] [data-testid="pl-card"]`).evaluateAll((els) => els.map((el) => el.getAttribute("data-id")));
  const patchPaths = (mock: Mock) => mock.requests.filter((r) => r.startsWith("PATCH "));

  test("Move up swaps with the card above, with no reload, and Move down undoes it", async ({ page }) => {
    const { errors, mock } = await setup(page, (m) => (m.list.data = [queued(A, 10), queued(B, 20), queued(C, 30), queued(D, 40)]));
    await expect.poll(() => idsIn(page, "triaged")).toEqual([A, B, C, D]);
    await openCard(page, B);
    await upBtn(page).click();
    await expect.poll(() => patchPaths(mock)).toEqual([`PATCH /api/v1/work-items/${B}/priority`]);
    expect(mock.patchBodies[0]).toEqual({ move: { before: A } });
    await expect.poll(() => idsIn(page, "triaged")).toEqual([B, A, C, D]);
    await downBtn(page).click(); // B is now first (prevId null); its next card is A, so Move down patches A
    await expect.poll(() => patchPaths(mock)).toEqual([`PATCH /api/v1/work-items/${B}/priority`, `PATCH /api/v1/work-items/${A}/priority`]);
    expect(mock.patchBodies[1]).toEqual({ move: { before: B } });
    await expect.poll(() => idsIn(page, "triaged")).toEqual([A, B, C, D]);
    expect(errors).toEqual([]);
  });

  const listReads = (mock: Mock) => mock.requests.filter((r) => r === "GET /api/v1/work-items").length;

  test("by keyboard, the focus stays on the pressed button after the board is read again, and a second Enter moves again", async ({ page }) => {
    const { errors, mock } = await setup(page, (m) => (m.list.data = [queued(A, 10), queued(B, 20), queued(C, 30), queued(D, 40)]));
    await openCard(page, C);
    await upBtn(page).focus();
    let reads = listReads(mock);
    await page.keyboard.press("Enter");
    await expect.poll(() => idsIn(page, "triaged")).toEqual([A, C, B, D]);
    await expect.poll(() => listReads(mock)).toBeGreaterThan(reads);
    await expect(upBtn(page)).toHaveAttribute("aria-disabled", "false");
    await expect(upBtn(page)).toBeFocused();
    reads = listReads(mock);
    await page.keyboard.press("Enter");
    await page.clock.runFor(2_000); // a second re-read inside the board's cooldown is made when it ends
    await expect.poll(() => idsIn(page, "triaged")).toEqual([C, A, B, D]);
    await expect.poll(() => listReads(mock)).toBeGreaterThan(reads);
    await expect(tid(page, "pl-priority-move-up-why")).toHaveText(MOVE_UP_FIRST_SENTENCE);
    await expect(upBtn(page)).toBeFocused();
    expect(errors).toEqual([]);
  });

  test("the priority choice keeps the keyboard focus after a save", async ({ page }) => {
    const { errors, mock } = await setup(page, (m) => (m.list.data = [queued(A, 10), queued(B, 20)]));
    await openCard(page, A);
    await select(page).focus();
    await select(page).selectOption("urgent");
    await expect.poll(() => mock.patchBodies).toEqual([{ priority: "urgent" }]);
    await expect(tid(page, "pl-priority-chip")).toHaveText("Urgent");
    await expect(select(page)).toBeEnabled();
    await expect(select(page)).toBeFocused();
    expect(errors).toEqual([]);
  });

  test("leaving the item while a move is out still shows the new order on the board", async ({ page }) => {
    const { errors, mock } = await setup(page, (m) => (m.list.data = [queued(A, 10), queued(B, 20)]));
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    await page.route("**/api/v1/work-items/*/priority", async (route) => {
      await held;
      await route.fallback();
    });
    await openCard(page, B);
    const sent = page.waitForRequest((r) => r.url().endsWith("/priority"));
    await upBtn(page).click();
    await sent;
    await tid(page, "pl-back").click();
    release();
    await expect.poll(() => mock.patchBodies).toEqual([{ move: { before: A } }]);
    // Sooner than the board's 20 s fallback read, which would show the order whatever the pane did.
    await expect.poll(() => idsIn(page, "triaged"), { timeout: 5_000 }).toEqual([B, A]);
    expect(errors).toEqual([]);
  });

  test("when the list cannot be read after a move, both buttons stay unavailable and say why, until a later read succeeds", async ({ page }) => {
    let down = false;
    const { mock } = await setup(page, (m) => (m.list.data = [queued(A, 10), queued(B, 20), queued(C, 30)]));
    await page.route(
      (u) => u.pathname === "/api/v1/work-items" && u.searchParams.get("stage") !== "needs_human",
      (route) => (down ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify(err("server_error")) }) : route.fallback()),
    );
    await openCard(page, B);
    down = true;
    await upBtn(page).click();
    await expect(tid(page, "pl-priority-move-stale")).toHaveText(MOVE_STALE_SENTENCE);
    await expect(upBtn(page)).toHaveAttribute("aria-disabled", "true");
    await expect(downBtn(page)).toHaveAttribute("aria-disabled", "true");
    await downBtn(page).dispatchEvent("click");
    expect(mock.patchBodies).toEqual([{ move: { before: A } }]);
    down = false;
    await page.clock.runFor(20_000); // POLL_MS: the board reads an out-of-date order again
    await expect(tid(page, "pl-priority-move-stale")).toHaveText("");
    await expect.poll(() => idsIn(page, "triaged")).toEqual([B, A, C]);
    await expect(downBtn(page)).toHaveAttribute("aria-disabled", "false");
  });

  test("a move refused because the order had changed elsewhere shows the server's order", async ({ page }) => {
    const { mock } = await setup(page, (m) => (m.list.data = [queued(A, 10), queued(B, 20)]));
    await openCard(page, B);
    mock.patchReply = () => {
      mock.list.data = [queued(B, 10), queued(A, 20)];
      return { status: 409, json: err("not_reorderable") };
    };
    await upBtn(page).click();
    await expect(tid(page, "pl-priority-error-text")).toBeVisible();
    await expect.poll(() => idsIn(page, "triaged")).toEqual([B, A]);
    await expect(upBtn(page)).toHaveAttribute("aria-disabled", "true");
    await expect(tid(page, "pl-priority-move-up-why")).toHaveText(MOVE_UP_FIRST_SENTENCE);
  });

  test("after a move, a reload still shows the new order", async ({ page }) => {
    const { mock } = await setup(page, (m) => (m.list.data = [queued(A, 10), queued(B, 20)]));
    await openCard(page, B);
    await upBtn(page).click();
    await expect.poll(() => mock.patchBodies).toEqual([{ move: { before: A } }]);
    await expect.poll(() => idsIn(page, "triaged")).toEqual([B, A]);
    await reload(page);
    await expect.poll(() => idsIn(page, "triaged")).toEqual([B, A]);
  });

  test("the first card of its priority has Move up unavailable with a reason; the last has Move down unavailable; either still takes focus and pressing it changes nothing", async ({ page }) => {
    const { errors, mock } = await setup(page, (m) => (m.list.data = [queued(A, 10), queued(B, 20)]));
    await openCard(page, A);
    await expect(upBtn(page)).toHaveAttribute("aria-disabled", "true");
    await expect(downBtn(page)).toHaveAttribute("aria-disabled", "false");
    await expect(tid(page, "pl-priority-move-up-why")).toHaveText(MOVE_UP_FIRST_SENTENCE);
    await upBtn(page).focus();
    // Playwright's click() refuses an aria-disabled button outright; a real mouse press would still fire the event
    // (that is the whole point of aria-disabled over disabled), so dispatchEvent is the fair stand-in for one here.
    await upBtn(page).dispatchEvent("click");
    await expect(upBtn(page)).toBeFocused();
    expect(mock.patchBodies).toEqual([]);
    await openCard(page, B);
    await expect(downBtn(page)).toHaveAttribute("aria-disabled", "true");
    await expect(upBtn(page)).toHaveAttribute("aria-disabled", "false");
    await expect(tid(page, "pl-priority-move-down-why")).toHaveText(MOVE_DOWN_LAST_SENTENCE);
    await downBtn(page).dispatchEvent("click");
    expect(mock.patchBodies).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("a 403 answering Move down shows the fixed sentence in the open item's own pane, even though the request named the card below", async ({ page }) => {
    const { errors, mock } = await setup(page, (m) => {
      m.list.data = [queued(A, 10), queued(B, 20)];
      m.patchReply = () => ({ status: 403, json: err("insufficient_role") });
    });
    await openCard(page, A); // Move down on A patches B, the card below
    await downBtn(page).click();
    await expect(tid(page, "pl-priority-error-text")).toHaveText(PRIORITY_FORBIDDEN_SENTENCE);
    await expect.poll(() => patchPaths(mock)).toEqual([`PATCH /api/v1/work-items/${B}/priority`]);
    await expect.poll(() => idsIn(page, "triaged")).toEqual([A, B]); // no board change drawn
    expect(errors).toEqual([]);
  });

  test("any other failure on a move leaves the board as it was, says it wasn't saved, and re-reads the list", async ({ page }) => {
    const { errors, mock } = await setup(page, (m) => {
      m.list.data = [queued(A, 10), queued(B, 20)];
      m.patchReply = () => ({ status: 409, json: err("not_reorderable") });
    });
    await openCard(page, A); // Move down on A patches B, the card below
    const before = mock.requests.filter((r) => r === "GET /api/v1/work-items").length;
    await downBtn(page).click();
    await expect(tid(page, "pl-priority-error-text")).toBeVisible();
    await expect.poll(() => mock.requests.filter((r) => r === "GET /api/v1/work-items").length).toBeGreaterThan(before);
    await expect.poll(() => idsIn(page, "triaged")).toEqual([A, B]);
    expect(errors).toEqual([]);
  });
});
