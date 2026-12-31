// apps/workspace/e2e/pipeline-search.spec.ts
//
// D#1028: the Pipeline board's "Find a work item" field (pipeline-app.js, pipeline-storage.js), matching on title
// and number (the board-field PR) and, once that read comes back, on description too (description-match). Routes
// are mocked the same way e2e/pipeline-priority.spec.ts mocks them. Every `/api/v1/work-items` request that carries
// a `q` gets an empty page by default (mirroring fixture-server.mjs's own rule for every other e2e spec), so
// criteria 1-4, 6-9 below -- which exercise title/number matching only -- are never handed every item as a
// description match once the debounced description read lands; criterion 5 below overrides that default for the one
// request it cares about, to mock the description answer itself.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { test, expect, type Page, type Route } from "@playwright/test";
import { bootToDesktop } from "./helpers/boot";

const MOVE_FILTERED_SENTENCE = "Moving is off while a search is on. Clear the search to move a card.";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const V1 = join(SCRIPT_DIR, "..", "..", "..", "packages", "api", "fixtures", "v1");
const fx = (...p: string[]) => JSON.parse(readFileSync(join(V1, ...p), "utf8"));
const LIST = fx("listWorkItems", "200-page.json");
const REPOS = fx("listRepos", "200-page.json");
const ACTIVITY = fx("getWorkItemActivity", "200-empty.json");
const TIMELINE = fx("getWorkItemTimeline", "200-ok.json");

const BASE = LIST.data[0] as Record<string, unknown>;
const WIN = `#windows-container .fulc-window[data-app-id="pipeline"]`;
const tid = (page: Page, id: string) => page.locator(`${WIN} [data-testid="${id}"]`);
const item = (over: Record<string, unknown>) => ({ ...BASE, priority: "normal", queue_rank: null, ...over });

const A = { ...item({ id: "55555555-5555-4555-8555-555555555591", stage: "triaged", title: "Fix the login timeout", issue_number: 101 }) };
const B = { ...item({ id: "55555555-5555-4555-8555-555555555592", stage: "discussing", title: "Add dark mode support", issue_number: 102 }) };
const C = { ...item({ id: "55555555-5555-4555-8555-555555555593", stage: "in_progress", title: "Refactor the login form", issue_number: 1023 }) };

async function mockApi(page: Page, rows: Record<string, unknown>[]) {
  const json = (route: Route, status: number, body: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  await page.route((u) => u.pathname.startsWith("/api/v1/work-items") || u.pathname === "/api/v1/repos", async (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname;
    if (p === "/api/v1/work-items" && new URL(req.url()).searchParams.get("stage") === "needs_human") return json(route, 200, { data: [], next_cursor: null });
    if (p === "/api/v1/repos") return json(route, 200, REPOS);
    // D#1028: a request carrying `q` is the board's own debounced description read; an empty page by default, as
    // fixture-server.mjs answers every other e2e spec's, so criteria 1-4 and 6-9 (title/number only) are never
    // handed every item as a description match. Criterion 5 overrides this with its own, more specific route.
    if (p === "/api/v1/work-items" && new URL(req.url()).searchParams.has("q")) return json(route, 200, { data: [], next_cursor: null });
    if (p === "/api/v1/work-items") return json(route, 200, { data: rows, next_cursor: null });
    if (p.endsWith("/activity")) return json(route, 200, ACTIVITY);
    if (p.endsWith("/timeline")) return json(route, 200, TIMELINE);
    const idMatch = /^\/api\/v1\/work-items\/([^/]+)$/.exec(p);
    const found = idMatch && rows.find((it) => it.id === idMatch[1]);
    return found ? json(route, 200, found) : json(route, 404, { error: { code: "not_found", message: "x", request_id: "req_1" } });
  });
  await page.route("**/api/v1/events", (route) => route.fulfill({ status: 200, contentType: "text/event-stream", headers: { "cache-control": "no-store" }, body: "event: idle\ndata: {}\n\n" }));
}

async function openPipeline(page: Page) {
  await page.evaluate(async () => (await import(new URL("core/cloud-live.js", document.baseURI).href)).default.start());
  await page.evaluate(() => (window as unknown as { FULCWM: Record<string, (id: string) => void> }).FULCWM.open("pipeline"));
  await expect(page.locator(WIN)).toBeVisible();
  await expect(page.locator(WIN)).not.toHaveClass(/opening/);
}

async function setup(page: Page, rows: Record<string, unknown>[]) {
  const errors: string[] = [];
  page.on("console", (m) => { if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) errors.push(m.text()); });
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  await mockApi(page, rows);
  await bootToDesktop(page);
  await openPipeline(page);
  return { errors };
}

const searchInput = (page: Page) => tid(page, "pl-search-input");
const searchClear = (page: Page) => tid(page, "pl-search-clear");
const searchCount = (page: Page) => tid(page, "pl-search-count");
const idsIn = (page: Page, colId: string) =>
  page.locator(`${WIN} [data-testid="pl-col-${colId}"] [data-testid="pl-card"]`).evaluateAll((els) => els.map((el) => el.getAttribute("data-id")));
const countOf = (page: Page, colId: string) => tid(page, "pl-col-" + colId).locator('[data-testid="pl-count"]').innerText();

test.describe("D#1028: the board search field matches title and number (mocked API, no server q)", () => {
  test("criterion 1: typing a word from a card's title, with no Enter, keeps only matching cards, with per-column counts and a match line", async ({ page }) => {
    const { errors } = await setup(page, [A, B, C]);
    await expect.poll(() => idsIn(page, "triaged")).toEqual([A.id]);
    await searchInput(page).fill("login");
    await expect.poll(() => idsIn(page, "triaged")).toEqual([A.id]);
    await expect.poll(() => idsIn(page, "in_progress")).toEqual([C.id]);
    await expect.poll(() => idsIn(page, "discussing")).toEqual([]);
    await expect(countOf(page, "triaged")).resolves.toBe("1");
    await expect(countOf(page, "discussing")).resolves.toBe("0");
    await expect(searchCount(page)).toHaveText("2 work items match.");
    expect(errors).toEqual([]);
  });

  test("criterion 2: matching is case-insensitive and a part of a word is enough, at every length as it is typed down to a few letters", async ({ page }) => {
    await setup(page, [A, B, C]);
    await searchInput(page).fill("LOGIN");
    await expect.poll(() => idsIn(page, "triaged")).toEqual([A.id]);
    for (const partial of ["log", "lo", "l"]) {
      await searchInput(page).fill(partial);
      await expect.poll(() => idsIn(page, "triaged")).toEqual([A.id]);
    }
  });

  test("criterion 3: a number with a leading # and without both match that item's whole number; a card whose number only starts with those digits does not", async ({ page }) => {
    await setup(page, [A, B, C]); // C is #1023; A is #101
    await searchInput(page).fill("#101");
    await expect.poll(() => idsIn(page, "triaged")).toEqual([A.id]);
    await expect.poll(() => idsIn(page, "in_progress")).toEqual([]);
    await searchInput(page).fill("101");
    await expect.poll(() => idsIn(page, "triaged")).toEqual([A.id]);
    // "102" is a prefix of C's "1023" but must not match it.
    await searchInput(page).fill("102");
    await expect.poll(() => idsIn(page, "discussing")).toEqual([B.id]);
    await expect.poll(() => idsIn(page, "in_progress")).toEqual([]);
  });

  test("criterion 4: two words that both appear in one card's title, typed in the other order, still match; a card with only one does not", async ({ page }) => {
    await setup(page, [A, B, C]); // A: "Fix the login timeout", C: "Refactor the login form"
    await searchInput(page).fill("timeout login");
    await expect.poll(() => idsIn(page, "triaged")).toEqual([A.id]);
    await expect.poll(() => idsIn(page, "in_progress")).toEqual([]); // "timeout" is not in C's title
  });

  test("criterion 6: text no item holds empties every column, says 'No work items match.', and never says 'No work items yet.'", async ({ page }) => {
    const { errors } = await setup(page, [A, B, C]);
    await searchInput(page).fill("nothing matches this at all");
    await expect.poll(() => idsIn(page, "triaged")).toEqual([]);
    await expect.poll(() => idsIn(page, "discussing")).toEqual([]);
    await expect.poll(() => idsIn(page, "in_progress")).toEqual([]);
    await expect(searchCount(page)).toHaveText("No work items match.");
    await expect(tid(page, "pl-status")).not.toHaveText("No work items yet.");
    expect(errors).toEqual([]);
  });

  test("criterion 7: Clear empties the field, restores every card and the original column counts, hides the match line, and returns focus to the field", async ({ page }) => {
    await setup(page, [A, B, C]);
    await searchInput(page).fill("login");
    await expect.poll(() => idsIn(page, "triaged")).toEqual([A.id]);
    await searchClear(page).click();
    await expect(searchInput(page)).toHaveValue("");
    await expect.poll(() => idsIn(page, "triaged")).toEqual([A.id]);
    await expect.poll(() => idsIn(page, "discussing")).toEqual([B.id]);
    await expect.poll(() => idsIn(page, "in_progress")).toEqual([C.id]);
    await expect(searchCount(page)).toBeHidden();
    await expect(searchInput(page)).toBeFocused();
  });

  test("criterion 8: a search that keeps the open card's move buttons disables both with the filtered sentence; Clear restores them", async ({ page }) => {
    const D = item({ id: "55555555-5555-4555-8555-555555555594", stage: "triaged", title: "Another one", issue_number: 201, queue_rank: 20 });
    const Afirst = { ...A, queue_rank: 10 };
    await setup(page, [Afirst, D, B, C]);
    await page.locator(`${WIN} [data-testid="pl-card"][data-id="${Afirst.id}"]`).click();
    await expect(tid(page, "pl-priority-move-down")).toHaveAttribute("aria-disabled", "false");
    await searchInput(page).fill("login"); // keeps A's own card on the board
    await expect(tid(page, "pl-priority-move-up")).toHaveAttribute("aria-disabled", "true");
    await expect(tid(page, "pl-priority-move-down")).toHaveAttribute("aria-disabled", "true");
    await expect(tid(page, "pl-priority-move-filtered")).toHaveText(MOVE_FILTERED_SENTENCE);
    await searchClear(page).click();
    await expect(tid(page, "pl-priority-move-down")).toHaveAttribute("aria-disabled", "false");
    await expect(tid(page, "pl-priority-move-filtered")).toHaveText("");
  });

  test("criterion 8 (continued): opening a card after a search is already on disables its move buttons too, by mouse and by keyboard, and no move is sent", async ({ page }) => {
    const D = item({ id: "55555555-5555-4555-8555-555555555594", stage: "triaged", title: "Another one", issue_number: 201, queue_rank: 20 });
    const Afirst = { ...A, queue_rank: 10 };
    await setup(page, [Afirst, D, B, C]);
    const patches: string[] = [];
    await page.route("**/api/v1/work-items/*/priority", (route) => {
      patches.push(route.request().url());
      return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: { code: "not_found", message: "x", request_id: "req_1" } }) });
    });
    await searchInput(page).fill("login"); // keeps Afirst's own card on the board, before it is ever opened
    // Mouse: the card is opened for the first time while the search is already on.
    await page.locator(`${WIN} [data-testid="pl-card"][data-id="${Afirst.id}"]`).click();
    await expect(tid(page, "pl-priority-move-up")).toHaveAttribute("aria-disabled", "true");
    await expect(tid(page, "pl-priority-move-down")).toHaveAttribute("aria-disabled", "true");
    await expect(tid(page, "pl-priority-move-filtered")).toHaveText(MOVE_FILTERED_SENTENCE);
    // force: true -- aria-disabled, not disabled (criterion 8's own requirement), so Playwright's actionability
    // check would otherwise wait forever for an "enabled" state the button never reaches.
    await tid(page, "pl-priority-move-down").click({ force: true });
    await expect(tid(page, "pl-detail-name")).toHaveText(Afirst.title as string); // still open, nothing moved
    expect(patches).toEqual([]);
    // Keyboard: close the card and reopen it with Enter on the focused card button, search still on throughout.
    await tid(page, "pl-back").click();
    await page.locator(`${WIN} [data-testid="pl-card"][data-id="${Afirst.id}"]`).focus();
    await page.keyboard.press("Enter");
    await expect(tid(page, "pl-priority-move-up")).toHaveAttribute("aria-disabled", "true");
    await expect(tid(page, "pl-priority-move-down")).toHaveAttribute("aria-disabled", "true");
    await expect(tid(page, "pl-priority-move-filtered")).toHaveText(MOVE_FILTERED_SENTENCE);
    await tid(page, "pl-priority-move-up").click({ force: true });
    expect(patches).toEqual([]);
  });

  test("criterion 9: a search that drops the open card's own match leaves its pane open, showing the same item", async ({ page }) => {
    await setup(page, [A, B, C]);
    await page.locator(`${WIN} [data-testid="pl-card"][data-id="${B.id}"]`).click();
    await expect(tid(page, "pl-detail-name")).toHaveText(B.title as string);
    await searchInput(page).fill("login"); // B does not match
    await expect.poll(() => idsIn(page, "discussing")).toEqual([]);
    await expect(tid(page, "pl-detail")).toBeVisible();
    await expect(tid(page, "pl-detail-name")).toHaveText(B.title as string);
  });

  test("criterion 5: a word only in an item's description is found once the debounced description read answers, growing the count", async ({ page }) => {
    await setup(page, [A, B, C]); // the word is in none of their titles or numbers
    let resolveDesc: (() => void) | undefined;
    const descAnswered = new Promise<void>((resolve) => (resolveDesc = resolve));
    await page.route((u) => u.pathname === "/api/v1/work-items" && u.searchParams.get("q") === "onlyindescription", async (route) => {
      await descAnswered;
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ data: [{ id: B.id }], next_cursor: null }) });
    });
    await searchInput(page).fill("onlyindescription");
    await expect.poll(() => idsIn(page, "discussing")).toEqual([]); // not yet: the read is still out
    await expect(searchCount(page)).toHaveText("No work items match. Searching descriptions...");
    resolveDesc!();
    await expect.poll(() => idsIn(page, "discussing")).toEqual([B.id]); // shortly after, B's card is on the board
    await expect(searchCount(page)).toHaveText("1 work item matches.");
  });
});
