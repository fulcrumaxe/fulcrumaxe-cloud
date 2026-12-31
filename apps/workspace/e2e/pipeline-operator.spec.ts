// apps/workspace/e2e/pipeline-operator.spec.ts
//
// D#483: the buttons for a stuck item in the Pipeline detail (Build again, Back to discussion, Treat as a feature,
// Close) and the "Open the work item in Pipeline" link from the Runs app, on mocked replies from the repo's contract
// fixtures (packages/api/fixtures/v1). The built cloud dist is served by fixture-server.mjs and booted under the page
// clock. The document carries the production CSP and Trusted Types directives. Every test runs on desktop, phone and
// tablet.
//
// The logic half (what each press sends, the sentences, one request at a time, no rule of the server copied into the
// app) is in test/pipeline-operator.test.mjs; this file covers what needs a real DOM: the buttons a server list
// draws, the in-app Close dialog (never the browser's own), what a refusal looks like, and the deep link into a board
// that is not loaded yet, an app that is already open and an id that is not on the board.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { test, expect, type Page, type Route } from "@playwright/test";
import { bootToDesktop, stepToDesktop } from "./helpers/boot";


const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
// The two sentences are read from the runner protocol's copy file as text (the workspace app does not depend on that package): the server sends exactly these.
const COPY_SRC = readFileSync(join(SCRIPT_DIR, "..", "..", "..", "packages", "runner-protocol", "src", "copy.ts"), "utf8");
const copyOf = (key: string): string => new RegExp(`${key}:\\s*"([^"]+)"`).exec(COPY_SRC)![1]!;
const COPY = { specHasNoFileList: copyOf("specHasNoFileList"), respecListUnreadable: copyOf("respecListUnreadable") };
const V1 = join(SCRIPT_DIR, "..", "..", "..", "packages", "api", "fixtures", "v1");
const fx = (...p: string[]) => JSON.parse(readFileSync(join(V1, ...p), "utf8"));
const LIST = fx("listWorkItems", "200-page.json");
const REPOS = fx("listRepos", "200-page.json");
const TIMELINE = fx("getWorkItemTimeline", "200-ok.json");
const NEEDS_HUMAN = fx("getWorkItemActivity", "200-needs-human.json");
const EMPTY = fx("getWorkItemActivity", "200-empty.json");
const REVIEW_PASSED = fx("getWorkItemActivity", "200-review-passed.json");
const RUN = fx("getRun", "200-running.json");
const RUN_LIST = fx("listRuns", "200-page.json");
const REVIEW_INSIGHT = fx("getRunInsight", "200-review-needs-fix.json");

const ITEM = LIST.data[0].id as string;
const SERVER_TEXT = "server text that must never be shown";
const CSP = "script-src 'self'; object-src 'none'; base-uri 'self'; require-trusted-types-for 'script'; trusted-types 'none'";
const PIPE = `#windows-container .fulc-window[data-app-id="pipeline"]`;
const RUNS = `#windows-container .fulc-window[data-app-id="runs"]`;
const tid = (page: Page, id: string) => page.locator(`${PIPE} [data-testid="${id}"]`);
const rtid = (page: Page, id: string) => page.locator(`${RUNS} [data-testid="${id}"]`);
const dlg = (page: Page) => page.locator('dialog[data-testid="pl-op-dialog"]');
const ACCEPTED = { action_id: "77777777-7777-4777-8777-777777777777", state: "accepted" };
const DONE = { action_id: ACCEPTED.action_id, kind: "advance_work_item", target_id: ITEM, state: "done", outcome: null, error_code: null, created_at: "2026-10-03T10:00:00.000Z", finished_at: "2026-10-03T10:00:01.000Z" };
const uuidN = (n: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, "0")}`;
const CLOSE_INSTANT = "2026-10-03T10:30:00.000Z";

interface Reply {
  status: number;
  json: unknown;
}
interface Mock {
  requests: string[];
  /** Every POST: the path, its body (null when it carried none) and its Idempotency-Key. */
  posts: { path: string; body: string | null }[];
  stage: string;
  kind: string;
  /** The server's own `closed_at`: set to `closeInstant` by the close route, cleared by reopen, as the real server does. */
  closedAt: string | null;
  /** D#1013: the `closed_at` the close route writes on its next press; CLOSE_INSTANT unless a test needs a second, later closing. */
  closeInstant: string;
  activity: Reply;
  /** What each action route answers (the path's last segment). */
  replies: Record<string, Reply>;
  /** More cards on the board (the deep link has to scroll to one). */
  extra: number;
  /** The work item the Runs app's insight names. */
  insightItem: string;
  /** Items that the single-item read answers 404 for. */
  gone: Set<string>;
  /** The open item's runs (the Runs section's list read). */
  itemRuns: unknown[];
  /** Fields laid over the board's first item (a planned PR child has no issue number and carries its parent's). */
  item: Record<string, unknown>;
  /** D#1013: the item's History (GET .../timeline); TIMELINE unless a test needs its own closed-stage row. */
  timeline: unknown;
}

const activityFor = (base: Record<string, unknown>, stage: string, actions: string[], closeOnGithub = false) => ({ ...base, stage, actions, close_on_github: closeOnGithub });

async function mockApi(page: Page, init: { stage: string; kind: string; activity: Reply; item?: Record<string, unknown> }): Promise<Mock> {
  const mock: Mock = {
    requests: [],
    posts: [],
    stage: init.stage,
    kind: init.kind,
    closedAt: init.item && "closed_at" in init.item ? (init.item.closed_at as string | null) : init.stage === "closed" ? CLOSE_INSTANT : null,
    closeInstant: CLOSE_INSTANT,
    activity: init.activity,
    replies: {},
    extra: 0,
    insightItem: ITEM,
    gone: new Set(),
    itemRuns: [],
    item: init.item ?? {},
    timeline: TIMELINE,
  };
  const send = (route: Route, status: number, json: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(json) }).catch(() => undefined);
  const items = () => [
    { ...LIST.data[0], ...mock.item, stage: mock.stage, kind: mock.kind, closed_at: mock.closedAt },
    ...Array.from({ length: mock.extra }, (_, i) => ({ ...LIST.data[0], id: uuidN(i + 1), issue_number: 100 + i, stage: mock.stage, kind: mock.kind })),
  ];
  await page.route((u) => u.pathname.startsWith("/api/v1/") && u.pathname !== "/api/v1/events", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const p = url.pathname;
    mock.requests.push(`${req.method()} ${p}`);
    if (req.method() === "POST") {
      mock.posts.push({ path: p, body: req.postData() });
      const last = p.split("/").pop()!;
      const r = mock.replies[last];
      if (r) return send(route, r.status, r.json);
      if (last === "close") { mock.stage = "closed"; mock.closedAt = mock.closeInstant; }
      if (last === "reopen") { mock.stage = "triaged"; mock.closedAt = null; }
      if (last === "reopen") return send(route, 200, { work_item_id: ITEM, stage: "triaged" });
      return last === "close" ? send(route, 200, { work_item_id: ITEM, stage: "closed" }) : send(route, 202, ACCEPTED);
    }
    if (p.startsWith("/api/v1/run-actions/")) return send(route, 200, DONE);
    if (p === "/api/v1/work-items") return send(route, 200, { data: items(), next_cursor: null });
    if (/^\/api\/v1\/work-items\/[^/]+$/.test(p)) {
      const id = p.split("/").pop()!;
      const found = items().find((i) => i.id === id);
      return found && !mock.gone.has(id) ? send(route, 200, found) : send(route, 404, { error: { code: "not_found", message: SERVER_TEXT, request_id: "req_1" } });
    }
    if (p === "/api/v1/repos") return send(route, 200, REPOS);
    if (p.endsWith("/timeline")) return send(route, 200, mock.timeline);
    if (p.endsWith("/activity")) return send(route, mock.activity.status, mock.activity.json);
    if (p === "/api/v1/runs") return send(route, 200, url.searchParams.has("work_item_id") ? { data: mock.itemRuns, next_cursor: null } : { data: [{ ...RUN, id: RUN_LIST.data[0].id, status: "succeeded" }], next_cursor: null });
    if (p.endsWith("/insight")) return send(route, 200, { ...REVIEW_INSIGHT, work_item: { ...REVIEW_INSIGHT.work_item, id: mock.insightItem } });
    if (p.endsWith("/events")) return send(route, 200, { data: [], next_cursor: "0" });
    if (p.startsWith("/api/v1/runs/")) return send(route, 200, { ...RUN, id: p.split("/").pop(), status: "succeeded" });
    return send(route, 404, { error: { code: "not_found", message: SERVER_TEXT, request_id: "req_1" } });
  });
  await page.route("**/api/v1/events", (route) => route.fulfill({ status: 200, contentType: "text/event-stream", headers: { "cache-control": "no-store" }, body: "event: idle\ndata: {}\n\n" }));
  return mock;
}

async function boot(page: Page, init: { stage: string; kind: string; activity: Reply; item?: Record<string, unknown> }) {
  const errors: string[] = [];
  const browserDialogs: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) errors.push(m.text());
  });
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  // The browser's own confirm()/alert() must never appear: any that does is recorded, and dismissed so the test can fail on it.
  page.on("dialog", (d) => {
    browserDialogs.push(`${d.type()}: ${d.message()}`);
    void d.dismiss();
  });
  await page.addInitScript(() => {
    (window as unknown as { __tt: string[] }).__tt = [];
    document.addEventListener("securitypolicyviolation", (e) => (window as unknown as { __tt: string[] }).__tt.push(e.violatedDirective));
  });
  const mock = await mockApi(page, init);
  await page.route((u) => u.pathname === "/", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, headers: { ...res.headers(), "content-security-policy": CSP } });
  });
  await bootToDesktop(page);
  await page.evaluate(async () => (await import(new URL("core/cloud-live.js", document.baseURI).href)).default.start());
  return { errors, browserDialogs, mock, tt: () => page.evaluate(() => (window as unknown as { __tt: string[] }).__tt) };
}

async function openPipeline(page: Page, arg?: Record<string, unknown>) {
  await page.evaluate((a) => (window as unknown as { FULCWM: { open: (id: string, arg?: unknown) => void } }).FULCWM.open("pipeline", a), arg);
  await expect(page.locator(PIPE)).toBeVisible();
  await expect(page.locator(PIPE)).not.toHaveClass(/opening/);
}

async function setup(page: Page, init: { stage: string; kind: string; activity: Reply; item?: Record<string, unknown> }) {
  const env = await boot(page, init);
  await openPipeline(page);
  await expect(tid(page, "pl-card")).toHaveCount(1);
  return env;
}

async function press(page: Page, locator: ReturnType<Page["locator"]>) {
  if (test.info().project.name === "phone") await locator.tap();
  else await locator.click();
}

async function openDetail(page: Page) {
  await press(page, tid(page, "pl-card").first());
  await expect(tid(page, "pl-live")).toBeVisible();
  // The activity read has answered once the loading sentence is gone.
  await expect(tid(page, "pl-live").locator('[data-testid="pl-live-state"]')).toHaveCount(0);
}

async function expectNoOverflow(page: Page) {
  const r = await tid(page, "pl-detail").evaluate((el) => {
    const box = el as HTMLElement;
    const right = box.getBoundingClientRect().right;
    const wide = [...box.querySelectorAll("*")].filter((n) => n.getBoundingClientRect().width > 0 && n.getBoundingClientRect().right > right + 1).map((n) => n.tagName + "." + (n as HTMLElement).className);
    return { scrollW: box.scrollWidth, clientW: box.clientWidth, wide };
  });
  expect(r.scrollW).toBeLessThanOrEqual(r.clientW + 1);
  expect(r.wide).toEqual([]);
}

const STUCK = activityFor(NEEDS_HUMAN, "needs_human", ["build_again", "back_to_discussion", "close"]);
const PROJECT = activityFor(EMPTY, "discussing", ["treat_as_feature", "close"]);

test.describe("D#483: the buttons for a stuck item (mocked API)", () => {
  test("Needs a person: Build again, Back to discussion and Close, with exactly these words; no Treat as a feature", async ({ page }) => {
    const { errors, browserDialogs, tt } = await setup(page, { stage: "needs_human", kind: "feature", activity: { status: 200, json: STUCK } });
    await openDetail(page);
    await expect(tid(page, "pl-operator")).toBeVisible();
    await expect(tid(page, "pl-operator").locator("button")).toHaveText(["Build again", "Back to discussion", "Close"]);
    await expect(tid(page, "pl-op-feature")).toHaveCount(0);
    // each button has a note that says what it does
    await expect(tid(page, "pl-op-notes")).toContainText("starts a new build from the same Spec");
    await expect(tid(page, "pl-op-notes")).toContainText("asks the panel again");
    await expectNoOverflow(page);
    expect(browserDialogs).toEqual([]);
    expect(await tt()).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("Build again sends one POST to the approve route with NO body, then says it started", async ({ page }) => {
    const { mock } = await setup(page, { stage: "needs_human", kind: "feature", activity: { status: 200, json: STUCK } });
    await openDetail(page);
    await press(page, tid(page, "pl-op-build"));
    await expect(tid(page, "pl-op-note")).toContainText("Started. An agent is building this again from the same Spec");
    expect(mock.posts).toEqual([{ path: `/api/v1/work-items/${ITEM}/approve`, body: null }]);
    // one request at a time: the buttons stop taking presses once it started
    await expect(tid(page, "pl-op-build")).toHaveAttribute("aria-disabled", "true");
    await tid(page, "pl-op-build").dispatchEvent("click");
    await tid(page, "pl-op-back").dispatchEvent("click");
    expect(mock.posts).toHaveLength(1);
    // the run action was followed
    expect(mock.requests.some((r) => r.startsWith("GET /api/v1/run-actions/"))).toBe(true);
  });

  test("Back to discussion sends one POST to its own route with NO body", async ({ page }) => {
    const { mock } = await setup(page, { stage: "needs_human", kind: "feature", activity: { status: 200, json: STUCK } });
    await openDetail(page);
    await press(page, tid(page, "pl-op-back"));
    await expect(tid(page, "pl-op-note")).toContainText("Sent back to the panel");
    expect(mock.posts).toEqual([{ path: `/api/v1/work-items/${ITEM}/back-to-discussion`, body: null }]);
  });

  test("a project at Discussing: Treat as a feature and Close; Treat as a feature sends one POST with NO body", async ({ page }) => {
    const { mock } = await setup(page, { stage: "discussing", kind: "project", activity: { status: 200, json: PROJECT } });
    await openDetail(page);
    await expect(tid(page, "pl-operator").locator("button")).toHaveText(["Treat as a feature", "Close"]);
    await expect(tid(page, "pl-op-build")).toHaveCount(0);
    await expect(tid(page, "pl-op-back")).toHaveCount(0);
    await press(page, tid(page, "pl-op-feature"));
    await expect(tid(page, "pl-op-note")).toContainText("Changed to a feature");
    expect(mock.posts).toEqual([{ path: `/api/v1/work-items/${ITEM}/treat-as-feature`, body: null }]);
  });

  test("Close asks in the app's own dialog first: nothing is sent until Yes, close it; the browser's confirm never appears", async ({ page }) => {
    const { mock, browserDialogs, errors } = await setup(page, { stage: "needs_human", kind: "feature", activity: { status: 200, json: STUCK } });
    await openDetail(page);
    await press(page, tid(page, "pl-op-close"));
    await expect(dlg(page)).toBeVisible();
    await expect(dlg(page).locator("h2")).toHaveText("Close this work item?");
    await expect(dlg(page).locator("button")).toHaveText(["Keep it open", "Yes, close it"]);
    // D#1013: the dialog now has a note box (as Request changes' does); the box has the focus, not "Keep it open".
    await expect(dlg(page).locator('[data-testid="pl-op-note-box"]')).toBeFocused();
    expect(mock.posts).toEqual([]);
    await press(page, dlg(page).locator('[data-testid="pl-op-confirm"]'));
    await expect(dlg(page)).toHaveCount(0);
    // The work is over: the detail goes away, the board is back, and the card is in its new place, highlighted for a moment.
    await expect(tid(page, "pl-detail")).toBeHidden();
    await expect(tid(page, "pl-columns")).toBeVisible();
    await expect(tid(page, "pl-card")).toHaveCount(1);
    await expect(tid(page, "pl-card")).toHaveClass(/pl-card-moved/);
    await expect(tid(page, "pl-card")).toContainText("Closed");
    expect(mock.posts).toEqual([{ path: `/api/v1/work-items/${ITEM}/close`, body: null }]);
    // Close answers at once: no run action is followed
    expect(mock.requests.some((r) => r.startsWith("GET /api/v1/run-actions/"))).toBe(false);
    expect(browserDialogs).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("a closed item offers Reopen: it asks in the app's own dialog, sends one POST with no body, and the card is back in Triaged", async ({ page }) => {
    const closed = activityFor(NEEDS_HUMAN, "closed", ["reopen"]);
    const { mock, browserDialogs, errors } = await setup(page, { stage: "closed", kind: "feature", activity: { status: 200, json: closed } });
    await openDetail(page);
    await expect(tid(page, "pl-operator").locator("button")).toHaveText(["Reopen"]);
    await press(page, tid(page, "pl-op-reopen"));
    await expect(dlg(page).locator("h2")).toHaveText("Reopen this work item?");
    await expect(dlg(page).locator("button")).toHaveText(["Keep it closed", "Yes, reopen it"]);
    expect(mock.posts).toEqual([]);
    await press(page, dlg(page).locator('[data-testid="pl-op-confirm"]'));
    await expect(dlg(page)).toHaveCount(0);
    await expect(tid(page, "pl-op-note")).toHaveText("Reopened. The card is back in Triaged.");
    expect(mock.posts).toEqual([{ path: `/api/v1/work-items/${ITEM}/reopen`, body: null }]);
    expect(mock.requests.some((r) => r.startsWith("GET /api/v1/run-actions/"))).toBe(false);
    expect(browserDialogs).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("after Reopen the card's new buttons can be pressed at once: Close opens its dialog without reopening the card", async ({ page }) => {
    const closed = activityFor(NEEDS_HUMAN, "closed", ["reopen"]);
    const { mock, errors } = await setup(page, { stage: "closed", kind: "feature", activity: { status: 200, json: closed } });
    await openDetail(page);
    // What the server lists once the item is back in Triaged (the read the Reopen asks for).
    mock.activity = { status: 200, json: activityFor(NEEDS_HUMAN, "triaged", ["close"]) };
    await press(page, tid(page, "pl-op-reopen"));
    await press(page, dlg(page).locator('[data-testid="pl-op-confirm"]'));
    await expect(tid(page, "pl-op-note")).toHaveText("Reopened. The card is back in Triaged.");
    await expect(tid(page, "pl-operator").locator("button")).toHaveText(["Close"]);
    await expect(tid(page, "pl-op-close")).toHaveAttribute("aria-disabled", "false");
    await press(page, tid(page, "pl-op-close"));
    await expect(dlg(page).locator("h2")).toHaveText("Close this work item?");
    expect(errors).toEqual([]);
  });

  test("Close puts the closing time on the card chip and the detail meta line (Closed said once on each); Reopen takes it off both", async ({ page }) => {
    const { mock } = await setup(page, { stage: "needs_human", kind: "feature", activity: { status: 200, json: STUCK } });
    await openDetail(page);
    await press(page, tid(page, "pl-op-close"));
    await press(page, dlg(page).locator('[data-testid="pl-op-confirm"]'));
    await expect(tid(page, "pl-detail")).toBeHidden();

    const chip = tid(page, "pl-closed");
    await expect(chip.locator("time")).toHaveAttribute("datetime", CLOSE_INSTANT);
    expect((await chip.textContent())?.match(/Closed/g) ?? []).toHaveLength(1);

    mock.activity = { status: 200, json: activityFor(NEEDS_HUMAN, "closed", ["reopen"]) };
    await openDetail(page);
    const detailClosed = tid(page, "pl-detail-closed");
    await expect(detailClosed.locator("time")).toHaveAttribute("datetime", CLOSE_INSTANT);
    expect((await tid(page, "pl-detail").textContent())?.match(/Closed/g) ?? []).toHaveLength(1);

    await press(page, tid(page, "pl-op-reopen"));
    await press(page, dlg(page).locator('[data-testid="pl-op-confirm"]'));
    await expect(tid(page, "pl-op-note")).toHaveText("Reopened. The card is back in Triaged.");
    await expect(tid(page, "pl-detail-closed")).toHaveCount(0);
    expect(await tid(page, "pl-detail").textContent()).not.toContain("Closed");

    await press(page, tid(page, "pl-back"));
    await expect(tid(page, "pl-closed")).toHaveCount(0);
  });

  test("D#1013: the Close dialog's reason box has a counter and no maxlength; past 500 code points the counter says so and the confirm button does nothing", async ({ page }) => {
    const { mock } = await setup(page, { stage: "needs_human", kind: "feature", activity: { status: 200, json: STUCK } });
    await openDetail(page);
    await press(page, tid(page, "pl-op-close"));
    const box = dlg(page).locator('[data-testid="pl-op-note-box"]');
    await expect(dlg(page).locator("label")).toHaveText("Why? (optional)");
    await expect(box).toHaveAttribute("aria-describedby", "pl-op-note-count");
    await expect(box).not.toHaveAttribute("maxlength");
    await expect(dlg(page).locator('[data-testid="pl-op-note-count"]')).toHaveText("500 characters left");

    await box.fill("a".repeat(501));
    await expect(dlg(page).locator('[data-testid="pl-op-note-count"]')).toHaveText("1 character too many");
    const confirm = dlg(page).locator('[data-testid="pl-op-confirm"]');
    await expect(confirm).toHaveAttribute("aria-disabled", "true");
    await confirm.dispatchEvent("click"); // Playwright itself will not click an aria-disabled button
    expect(mock.posts).toEqual([]);
    await expect(tid(page, "pl-card")).toHaveCount(1); // still in its column: nothing was sent

    await box.fill("a".repeat(500));
    await expect(dlg(page).locator('[data-testid="pl-op-note-count"]')).toHaveText("0 characters left");
    await expect(confirm).toHaveAttribute("aria-disabled", "false");

    // The counter and the confirm button count the trimmed text, like confirmClose and the server: 500 characters plus a
    // trailing newline is still exactly the limit, not one over.
    await box.fill("a".repeat(500) + "\n");
    await expect(dlg(page).locator('[data-testid="pl-op-note-count"]')).toHaveText("0 characters left");
    await expect(confirm).toHaveAttribute("aria-disabled", "false");
  });

  test("D#1013: Close with a reason shows it on the detail as you; Reopen keeps it in History; closing again with nothing leaves no reason line", async ({ page }) => {
    const { mock } = await setup(page, { stage: "needs_human", kind: "feature", activity: { status: 200, json: STUCK } });
    const REASON = "<b>bold</b> https://example.com";
    mock.timeline = { ...TIMELINE, stage: "closed", transitions: [...TIMELINE.transitions, { from_stage: "needs_human", to_stage: "closed", reviewer: null, at: CLOSE_INSTANT, source: "control_plane", run_id: null }] };
    await openDetail(page);
    await press(page, tid(page, "pl-op-close"));
    await dlg(page).locator('[data-testid="pl-op-note-box"]').fill(REASON);
    await press(page, dlg(page).locator('[data-testid="pl-op-confirm"]'));
    await expect(tid(page, "pl-detail")).toBeHidden();
    expect(mock.posts).toEqual([{ path: `/api/v1/work-items/${ITEM}/close`, body: JSON.stringify({ reason: REASON }) }]);

    // What the server would now say: the newest (and only) closing, with that reason, as the caller's own.
    mock.activity = { status: 200, json: { ...activityFor(NEEDS_HUMAN, "closed", ["reopen"]), closings: [{ mine: true, name: null, reason: REASON, at: CLOSE_INSTANT }] } };
    await openDetail(page);
    await expect(tid(page, "pl-detail-closed-by")).toHaveText("Closed by you");
    // Text only: never bold, never a link, exactly as typed.
    await expect(tid(page, "pl-detail-close-reason")).toHaveText(REASON);
    await expect(tid(page, "pl-detail-close-reason").locator("a, b")).toHaveCount(0);
    await expect(tid(page, "pl-history-reason")).toHaveText(REASON);

    await page.reload();
    await stepToDesktop(page);
    await openPipeline(page);
    await openDetail(page);
    await expect(tid(page, "pl-detail-closed-by")).toHaveText("Closed by you");
    await expect(tid(page, "pl-detail-close-reason")).toHaveText(REASON);

    // Reopen: the History row and its reason are still there.
    mock.activity = { status: 200, json: activityFor(NEEDS_HUMAN, "triaged", ["close"]) };
    await press(page, tid(page, "pl-op-reopen"));
    await press(page, dlg(page).locator('[data-testid="pl-op-confirm"]'));
    await expect(tid(page, "pl-op-note")).toHaveText("Reopened. The card is back in Triaged.");
    await expect(tid(page, "pl-history-reason")).toHaveText(REASON);

    // Close again with the box left empty: a closing is written with no reason, at its own (later) closed time -- not
    // the first closing's `at`, so the detail must pick the new one, not the stale one with a reason.
    const SECOND_CLOSE_INSTANT = "2026-10-03T11:00:00.000Z";
    mock.closeInstant = SECOND_CLOSE_INSTANT;
    mock.activity = { status: 200, json: { ...activityFor(NEEDS_HUMAN, "closed", ["reopen"]), closings: [{ mine: true, name: null, reason: REASON, at: CLOSE_INSTANT }, { mine: true, name: null, reason: null, at: SECOND_CLOSE_INSTANT }] } };
    await press(page, tid(page, "pl-op-close"));
    await press(page, dlg(page).locator('[data-testid="pl-op-confirm"]'));
    // Wait for the close to take the detail away, or it can hide the one opened next.
    await expect(tid(page, "pl-detail")).toBeHidden();
    expect(mock.posts[mock.posts.length - 1]).toEqual({ path: `/api/v1/work-items/${ITEM}/close`, body: null });
    await openDetail(page);
    await expect(tid(page, "pl-detail-closed-by")).toHaveText("Closed by you");
    // No empty line and no "none": no element at all for the newest closing's missing reason.
    await expect(tid(page, "pl-detail-close-reason")).toHaveCount(0);
    // History still shows the earlier closing with its reason.
    await expect(tid(page, "pl-history-reason")).toHaveText(REASON);
  });

  test("D#1013: a closing shows only when its `at` matches the item's own closed time -- not every move to closed writes one, so a stale closing from before a superseded request or a withdrawn approval is never shown", async ({ page }) => {
    const NEWER_INSTANT = "2026-10-03T12:00:00.000Z";
    const closed = { ...activityFor(NEEDS_HUMAN, "closed", ["reopen"]), closings: [{ mine: true, name: null, reason: "Old reason", at: CLOSE_INSTANT }] };
    await setup(page, { stage: "closed", kind: "feature", activity: { status: 200, json: closed }, item: { closed_at: NEWER_INSTANT } });
    await openDetail(page);
    await expect(tid(page, "pl-detail-closed-by")).toHaveCount(0);
    await expect(tid(page, "pl-detail-close-reason")).toHaveCount(0);
  });

  test("a closed item with no recorded closed_at shows the bare Closed chip with no time and no dangling separator", async ({ page }) => {
    const closed = activityFor(NEEDS_HUMAN, "closed", ["reopen"]);
    await setup(page, { stage: "closed", kind: "feature", activity: { status: 200, json: closed }, item: { closed_at: null } });
    await expect(tid(page, "pl-closed")).toHaveText("Closed");
    await openDetail(page);
    await expect(tid(page, "pl-detail-closed")).toHaveCount(0);
    await expect(tid(page, "pl-detail").locator(".pl-detail-meta")).toHaveText("Closed · Feature");
  });

  test("opening the board makes no per-card activity or timeline request; opening a closed item's detail reads each exactly once", async ({ page }) => {
    const closed = activityFor(NEEDS_HUMAN, "closed", ["reopen"]);
    const { mock } = await setup(page, { stage: "closed", kind: "feature", activity: { status: 200, json: closed }, item: { closed_at: CLOSE_INSTANT } });
    expect(mock.requests.filter((r) => r.endsWith("/activity") || r.endsWith("/timeline"))).toEqual([]);
    await openDetail(page);
    expect(mock.requests.filter((r) => r.endsWith("/activity"))).toHaveLength(1);
    expect(mock.requests.filter((r) => r.endsWith("/timeline"))).toHaveLength(1);
  });

  test("Try the push again names the commit, sends exactly it, is disabled on the click, and shows the new commit when the read moves", async ({ page }) => {
    const first = "1111111" + "a".repeat(33);
    // The same first seven characters: the card shows twelve, so the two read differently.
    const second = "1111111" + "b".repeat(33);
    const publicChange = (commit: string) => ({ state: "refused", code: "publish_branch_changed", sentence: "Refused.", repo: "acme/widgets-public", branch: "fx/p-1", pr_number: null, pr_url: null, head_sha: null, actions: ["retry_push"], retry_commit: commit });
    const activity = (commit: string) => ({ status: 200, json: { ...activityFor(NEEDS_HUMAN, "in_progress", ["retry_push"]), public_change: publicChange(commit) } });
    const { mock } = await setup(page, { stage: "in_progress", kind: "feature", activity: activity(first) });
    mock.replies["retry-push"] = { status: 202, json: { work_item_id: ITEM, state: "started" } };
    await openDetail(page);
    await expect(tid(page, "pl-op-notes")).toContainText("It sends commit 1111111aaaaa,");
    await press(page, tid(page, "pl-op-retry-push"));
    await expect(tid(page, "pl-op-retry-push")).toHaveAttribute("aria-disabled", "true");
    await tid(page, "pl-op-retry-push").dispatchEvent("click"); // a second press anyway
    await expect(tid(page, "pl-op-note")).toHaveAttribute("data-phase", "started");
    const sent = () => mock.posts.filter((p) => p.path.endsWith("/retry-push"));
    expect(sent()).toEqual([{ path: `/api/v1/work-items/${ITEM}/retry-push`, body: JSON.stringify({ commit: first }) }]);
    // The worker held the push and the read now names another commit: the card says it, and the button may be pressed for it.
    mock.activity = activity(second);
    await page.clock.runFor(10_500);
    await expect(tid(page, "pl-op-notes")).toContainText("It sends commit 1111111bbbbb,");
    await expect(tid(page, "pl-op-retry-push")).toHaveAttribute("aria-disabled", "false");
    await press(page, tid(page, "pl-op-retry-push"));
    await expect(tid(page, "pl-op-note")).toHaveAttribute("data-phase", "started");
    expect(sent().map((p) => p.body)).toEqual([JSON.stringify({ commit: first }), JSON.stringify({ commit: second })]);
  });

  test("after Build again the buttons stay locked while the server still lists the same ones (no second start)", async ({ page }) => {
    const { mock } = await setup(page, { stage: "needs_human", kind: "feature", activity: { status: 200, json: STUCK } });
    await openDetail(page);
    await press(page, tid(page, "pl-op-build"));
    await expect(tid(page, "pl-op-note")).toHaveAttribute("data-phase", "started");
    await page.clock.runFor(10_500); // a later read that lists the very same buttons
    await expect(tid(page, "pl-op-build")).toHaveAttribute("aria-disabled", "true");
    await tid(page, "pl-op-build").dispatchEvent("click"); // a press anyway (Playwright will not click an aria-disabled button)
    expect(mock.posts.filter((p) => p.path.endsWith("/approve"))).toHaveLength(1);
  });

  test("Keep it open, Escape and a click outside all close the dialog without sending anything; focus returns to Close", async ({ page }) => {
    test.skip(test.info().project.name === "phone", "Escape and an outside click are desktop gestures");
    const { mock } = await setup(page, { stage: "needs_human", kind: "feature", activity: { status: 200, json: STUCK } });
    await openDetail(page);
    await press(page, tid(page, "pl-op-close"));
    await press(page, dlg(page).locator('[data-testid="pl-op-keep"]'));
    await expect(dlg(page)).toHaveCount(0);
    await expect(tid(page, "pl-op-close")).toBeFocused();
    await press(page, tid(page, "pl-op-close"));
    await expect(dlg(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dlg(page)).toHaveCount(0);
    await expect(tid(page, "pl-op-close")).toBeFocused();
    await press(page, tid(page, "pl-op-close"));
    await page.mouse.click(5, 5); // the backdrop, outside the dialog's box
    await expect(dlg(page)).toHaveCount(0);
    expect(mock.posts).toEqual([]);
  });

  test("a refused Close keeps the dialog open with a fixed sentence, never the server's words", async ({ page }) => {
    const { mock } = await setup(page, { stage: "needs_human", kind: "feature", activity: { status: 200, json: STUCK } });
    mock.replies.close = { status: 409, json: { error: { code: "action_not_available", message: SERVER_TEXT, request_id: "req_1" } } };
    await openDetail(page);
    await press(page, tid(page, "pl-op-close"));
    await press(page, dlg(page).locator('[data-testid="pl-op-confirm"]'));
    await expect(dlg(page).locator('[data-testid="pl-op-dialog-error"]')).toContainText("This can't be done from here any more");
    await expect(page.locator("body")).not.toContainText(SERVER_TEXT);
    await press(page, dlg(page).locator('[data-testid="pl-op-keep"]'));
    await expect(dlg(page)).toHaveCount(0);
    await expect(tid(page, "pl-op-note")).toHaveCount(0);
  });

  for (const [name, reply, sentence] of [
    ["already_running", { status: 409, json: { error: { code: "already_running", message: SERVER_TEXT, request_id: "r" } } }, "The agents are already working on this one."],
    ["insufficient_role", { status: 403, json: { error: { code: "insufficient_role", message: SERVER_TEXT, request_id: "r" } } }, "Only an owner or an admin can start this."],
    ["action_not_available", { status: 409, json: { error: { code: "action_not_available", message: SERVER_TEXT, request_id: "r" } } }, "This can't be done from here any more"],
  ] as const) {
    test(`a refusal (${name}) reaches the card as a fixed sentence, and the buttons stay`, async ({ page }) => {
      const { mock } = await setup(page, { stage: "needs_human", kind: "feature", activity: { status: 200, json: STUCK } });
      mock.replies.approve = reply;
      await openDetail(page);
      await press(page, tid(page, "pl-op-build"));
      await expect(tid(page, "pl-op-note")).toContainText(sentence);
      await expect(page.locator("body")).not.toContainText(SERVER_TEXT);
      await expect(tid(page, "pl-op-build")).toHaveAttribute("aria-disabled", "false");
    });
  }

  test("an open pull request has no Close: the card says to close the pull request on GitHub, and offers no button", async ({ page }) => {
    await setup(page, { stage: "review_passed", kind: "feature", activity: { status: 200, json: activityFor(REVIEW_PASSED, "review_passed", [], true) } });
    await openDetail(page);
    await expect(tid(page, "pl-op-host")).toContainText("close its pull request on GitHub");
    await expect(tid(page, "pl-operator").locator("button")).toHaveCount(0);
    await expect(tid(page, "pl-op-close")).toHaveCount(0);
  });

  test("a person who may do nothing here (the server lists no action) sees no section at all", async ({ page }) => {
    await setup(page, { stage: "needs_human", kind: "feature", activity: { status: 200, json: activityFor(NEEDS_HUMAN, "needs_human", []) } });
    await openDetail(page);
    await expect(tid(page, "pl-operator")).toBeHidden();
    await expect(tid(page, "pl-operator").locator("button")).toHaveCount(0);
  });

  test("an action the app does not know, or one the server did not list, is never drawn", async ({ page }) => {
    await setup(page, { stage: "needs_human", kind: "feature", activity: { status: 200, json: activityFor(NEEDS_HUMAN, "needs_human", ["close", "delete_everything", "__proto__"]) } });
    await openDetail(page);
    await expect(tid(page, "pl-operator").locator("button")).toHaveText(["Close"]);
  });

  test("the buttons follow the server's list: when the next read lists other actions, the card shows those", async ({ page }) => {
    const { mock } = await setup(page, { stage: "needs_human", kind: "feature", activity: { status: 200, json: STUCK } });
    await openDetail(page);
    await expect(tid(page, "pl-operator").locator("button")).toHaveText(["Build again", "Back to discussion", "Close"]);
    mock.activity = { status: 200, json: activityFor(NEEDS_HUMAN, "in_progress", ["close"]) };
    await page.clock.runFor(10_500);
    await expect(tid(page, "pl-operator").locator("button")).toHaveText(["Close"]);
  });

  test("when a cancelled run ends, the buttons are read again at once: no reopening the card, no waiting for the next refresh", async ({ page }) => {
    const LIVE_RUN = { ...RUN, id: RUN_LIST.data[0].id, status: "running" };
    const { mock, errors } = await setup(page, { stage: "needs_human", kind: "feature", activity: { status: 200, json: activityFor(NEEDS_HUMAN, "needs_human", []) } });
    mock.itemRuns = [LIVE_RUN]; // read when the detail opens
    await openDetail(page);
    await expect(tid(page, "pl-run")).toHaveAttribute("data-status", "running");
    await expect(tid(page, "pl-operator").locator("button")).toHaveCount(0);
    // Stop the page clock from running on in real time: from here only runFor moves it, so the activity's own 10 s
    // refresh (started when the detail opened) cannot be what brings the buttons.
    const now = await page.evaluate(() => Date.now());
    await page.clock.pauseAt(now + 1_000); // a margin the page can not outrun under load (pauseAt refuses a time already past)
    const reads = mock.requests.filter((r) => r.endsWith("/activity")).length;
    // The person cancels the run (the owner's case on staging): the cancel is followed until the run has ended, and the
    // server now lists the stuck-item actions.
    mock.activity = { status: 200, json: STUCK };
    mock.itemRuns = [{ ...LIVE_RUN, status: "cancelled" }]; // what the run list answers once the cancel is done
    await press(page, tid(page, "pl-cancel"));
    await press(page, page.locator('dialog[data-testid="pl-dialog"] [data-testid="pl-confirm"]'));
    // The follow-up poll is only started once the cancel's POST has answered (the dialog closes then). With the page clock
    // paused, running it on before that moves no timer, so wait for the real state change first.
    await expect(page.locator('dialog[data-testid="pl-dialog"]')).toBeHidden();
    await page.clock.runFor(5_500); // one follow-up read of the cancelled run; well before the activity's own 10 s refresh
    await expect(tid(page, "pl-operator").locator("button")).toHaveText(["Build again", "Back to discussion", "Close"]);
    expect(mock.requests.filter((r) => r.endsWith("/activity")).length).toBe(reads + 1); // exactly the one read the run's end asked for
    expect(errors).toEqual([]);
  });

  test("the buttons are not carried over to another card", async ({ page }) => {
    const { mock } = await setup(page, { stage: "needs_human", kind: "feature", activity: { status: 200, json: STUCK } });
    mock.extra = 1;
    await openDetail(page);
    await expect(tid(page, "pl-op-build")).toBeVisible();
    mock.activity = { status: 200, json: EMPTY };
    await press(page, tid(page, "pl-back"));
    await page.clock.runFor(21_000);
    await expect(tid(page, "pl-card")).toHaveCount(2);
    await press(page, page.locator(`${PIPE} [data-id="${uuidN(1)}"]`));
    await expect(tid(page, "pl-live")).toBeVisible();
    await expect(tid(page, "pl-op-build")).toHaveCount(0);
  });

  test("hostile text from the server never reaches the page, and the document keeps the production CSP", async ({ page }) => {
    const { errors, tt, mock } = await setup(page, { stage: "needs_human", kind: "feature", activity: { status: 200, json: STUCK } });
    mock.replies.approve = { status: 500, json: { error: { code: "<img src=x onerror=alert(1)>", message: "<script>alert(1)</script>", request_id: "r" } } };
    await openDetail(page);
    await press(page, tid(page, "pl-op-build"));
    // The note is the app's own fixed sentence; nothing the server sent became markup (the needs-person fixture's own account
    // is hostile model text too, and is shown as plain text: no element came of it).
    await expect(tid(page, "pl-op-note")).toHaveText("That didn't work. Nothing was started.");
    await expect(page.locator('img[src="x"]')).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText("<script>");
    expect(await tt()).toEqual([]);
    expect(errors).toEqual([]);
  });
});

test.describe("D#483: Open the work item in Pipeline, from the Runs app (mocked API)", () => {
  async function openRuns(page: Page) {
    await page.evaluate(() => (window as unknown as { FULCWM: { open: (id: string) => void } }).FULCWM.open("runs"));
    await expect(page.locator(RUNS)).toBeVisible();
    await expect(page.locator(RUNS)).not.toHaveClass(/opening/);
    await expect(rtid(page, "runs-row")).toHaveCount(1);
    await press(page, rtid(page, "runs-row").first());
    await expect(rtid(page, "runs-open-item")).toBeVisible();
  }

  test("Pipeline not open yet: it opens with that work item selected, its card scrolled into view, and its detail open", async ({ page }) => {
    const { mock, errors } = await boot(page, { stage: "triaged", kind: "feature", activity: { status: 200, json: EMPTY } });
    mock.extra = 60;
    const target = uuidN(60);
    mock.insightItem = target;
    await openRuns(page);
    await press(page, rtid(page, "runs-open-item"));
    await expect(page.locator(PIPE)).toBeVisible();
    await expect(tid(page, "pl-detail")).toBeVisible();
    await expect(tid(page, "pl-detail")).toContainText("#159");
    // the card is one of 61, far down its column: it was scrolled to
    await expect(page.locator(`${PIPE} [data-id="${target}"]`)).toBeInViewport();
    expect(mock.requests).toContain(`GET /api/v1/work-items/${target}/activity`);
    expect(errors).toEqual([]);
  });

  test("Pipeline already open on another card: the same press switches it to that work item", async ({ page }) => {
    const { mock } = await boot(page, { stage: "triaged", kind: "feature", activity: { status: 200, json: EMPTY } });
    mock.extra = 60;
    await openPipeline(page);
    await expect(tid(page, "pl-card")).toHaveCount(61);
    await press(page, tid(page, "pl-card").first());
    await expect(tid(page, "pl-detail")).toContainText("#42");
    const target = uuidN(45);
    mock.insightItem = target;
    await openRuns(page);
    await press(page, rtid(page, "runs-open-item"));
    await expect(tid(page, "pl-detail")).toContainText("#144");
    await expect(tid(page, "pl-detail")).not.toContainText("#42");
    await expect(page.locator(`${PIPE} [data-id="${target}"]`)).toBeInViewport();
    expect(mock.requests).toContain(`GET /api/v1/work-items/${target}/activity`);
  });

  test("the same card already open is still scrolled into view", async ({ page }) => {
    const { mock } = await boot(page, { stage: "triaged", kind: "feature", activity: { status: 200, json: EMPTY } });
    mock.extra = 60;
    const target = uuidN(60);
    mock.insightItem = target;
    await openPipeline(page, { workItemId: target });
    await expect(tid(page, "pl-detail")).toContainText("#159");
    await page.locator(`${PIPE} .pl-board`).evaluate((el) => (el.scrollTop = 0));
    await openRuns(page);
    await press(page, rtid(page, "runs-open-item"));
    await expect(page.locator(`${PIPE} [data-id="${target}"]`)).toBeInViewport();
  });

  test("a work item that is not on the board says so and opens nothing", async ({ page }) => {
    const { mock } = await boot(page, { stage: "triaged", kind: "feature", activity: { status: 200, json: EMPTY } });
    mock.insightItem = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    await openRuns(page);
    await press(page, rtid(page, "runs-open-item"));
    await expect(tid(page, "pl-status")).toHaveText("That work item isn't on the board.");
    await expect(tid(page, "pl-detail")).toBeHidden();
    await expect(page.locator("body")).not.toContainText(SERVER_TEXT);
  });

  test("an argument that is not a work item id opens Pipeline and nothing else", async ({ page }) => {
    const { mock, errors } = await boot(page, { stage: "triaged", kind: "feature", activity: { status: 200, json: EMPTY } });
    await openPipeline(page, { workItemId: "<img src=x onerror=alert(1)>" });
    await expect(tid(page, "pl-card")).toHaveCount(1);
    await expect(tid(page, "pl-detail")).toBeHidden();
    await page.evaluate(() => (window as unknown as { FULCWM: { open: (id: string, arg?: unknown) => void } }).FULCWM.open("pipeline", { workItemId: 7 }));
    await page.evaluate(() => (window as unknown as { FULCWM: { open: (id: string, arg?: unknown) => void } }).FULCWM.open("pipeline", ["x"]));
    await expect(tid(page, "pl-detail")).toBeHidden();
    expect(mock.requests.filter((r) => r.endsWith("/activity"))).toEqual([]);
    expect(errors).toEqual([]);
  });
});

// D#6 R4d-5b (C34 sections 2.3 and 2.4): Re-spec, in both states, with the file-list sentences the server sends (the runner protocol's copy).
test.describe("D#6 R4d-5b: Re-spec (mocked API)", () => {
  const states = [
    { stage: "spec_ready", base: EMPTY, actions: ["respec", "close"], notice: { kind: "no_file_list", reason: COPY.specHasNoFileList }, testid: "pl-no-file-list", buttons: ["Re-spec", "Close"] },
    { stage: "needs_human", base: NEEDS_HUMAN, actions: ["build_again", "respec", "back_to_discussion", "close"], notice: { kind: "no_file_list", reason: COPY.specHasNoFileList }, testid: "pl-no-file-list", buttons: ["Build again", "Re-spec", "Back to discussion", "Close"] },
    { stage: "needs_human", base: NEEDS_HUMAN, actions: ["build_again", "respec", "back_to_discussion", "close"], notice: { kind: "respec_failed", reason: COPY.respecListUnreadable }, testid: "pl-respec-failed", buttons: ["Build again", "Re-spec", "Back to discussion", "Close"] },
  ] as const;

  for (const st of states) {
    test(`${st.stage} / ${st.notice.kind}: the button is Re-spec, the notice is exactly the protocol copy, and nothing is restated`, async ({ page }) => {
      const activity = { ...activityFor(st.base, st.stage, [...st.actions]), notice: st.notice };
      const { errors, browserDialogs, tt } = await setup(page, { stage: st.stage, kind: "feature", activity: { status: 200, json: activity } });
      await openDetail(page);
      await expect(tid(page, "pl-operator").locator("button")).toHaveText([...st.buttons]);
      await expect(tid(page, st.testid)).toHaveText(st.notice.reason);
      await expect(tid(page, "pl-op-notes")).toContainText("add the list of files this Spec allows");
      await expectNoOverflow(page);
      expect(browserDialogs).toEqual([]);
      expect(await tt()).toEqual([]);
      expect(errors).toEqual([]);
    });
  }

  test("pressing Re-spec sends one POST to the respec route with NO body, then says it started and locks the buttons", async ({ page }) => {
    const activity = { ...activityFor(EMPTY, "spec_ready", ["respec", "close"]), notice: { kind: "no_file_list", reason: COPY.specHasNoFileList } };
    const { mock } = await setup(page, { stage: "spec_ready", kind: "feature", activity: { status: 200, json: activity } });
    await openDetail(page);
    await press(page, tid(page, "pl-op-respec"));
    await expect(tid(page, "pl-op-note")).toContainText("The project manager is adding the file list");
    expect(mock.posts).toEqual([{ path: `/api/v1/work-items/${ITEM}/respec`, body: null }]);
    await expect(tid(page, "pl-op-respec")).toHaveAttribute("aria-disabled", "true");
  });
});

// D#483: a short Spec the pipeline refused (the item stays at Triaged) shows the app's fixed sentence for the code the server sends, never the code itself.
test.describe("D#483: short-Spec refusal (mocked API)", () => {
  const TAIL = " Nothing was saved. Edit the issue on GitHub and approve again, or close it.";
  for (const [code, sentence] of [
    ["planned_split_unflagged", "The Spec writer listed several pull requests without saying the work should be split, so no Spec was published." + TAIL],
    ["from_the_future", "The Spec step stopped before publishing a Spec." + TAIL],
  ] as const) {
    test(`triaged / ${code}: the card shows the fixed sentence`, async ({ page }) => {
      const activity = { ...activityFor(EMPTY, "triaged", ["close"]), notice: { kind: "spec_refused", reason: code } };
      const { errors, browserDialogs, tt } = await setup(page, { stage: "triaged", kind: "feature", activity: { status: 200, json: activity } });
      await openDetail(page);
      await expect(tid(page, "pl-spec-refused")).toContainText(sentence);
      await expect(tid(page, "pl-spec-refused")).not.toContainText(code);
      await expectNoOverflow(page);
      expect(browserDialogs).toEqual([]);
      expect(await tt()).toEqual([]);
      expect(errors).toEqual([]);
    });
  }
});

// D#7 DP8-f2: a refused decision step shows the app's fixed sentence for the code, as text and never as markup, and never the code itself.
test.describe("D#7 DP8-f2: resume refusal (mocked API)", () => {
  const cases = [
    ["ask_no_run", "This question can't be answered here because its run has ended. Use Build again to start a new run."],
    ["work_item_not_resumable", "Your answer was saved, but this item was stopped or closed, so it didn't continue."],
    ["prompt_not_retained", "Your answer was saved, but the original request isn't kept any more, so the work didn't continue. Use Build again to start a new run."],
    ["principal_not_authorised", "Your answer was saved, but only an owner or an admin can start this, so it didn't continue."],
    ["fix_round_context_missing", "Your answer was saved, but the fix round's details weren't kept, so it didn't continue. Use Build again to start a new run."],
    ["spec_unavailable", "Your answer was saved, but the Spec this work follows couldn't be read, so it didn't continue. Check the Spec, then use Build again."],
    ["execution_mode_changed", "Your answer was saved, but this repository now builds in a different place, so it didn't continue. Use Build again to start it there."],
    ["resume_pause_expired", "Your answer came after this item's 14-day pause ended, so it didn't continue. Use Build again to start a new run."],
    ["resume_failed", "Your answer was saved, but the work couldn't continue just now. Use Build again to try again."],
    ["no_repo", "Your answer was saved, but it didn't continue: This item isn't linked to a repository, so nothing can be started."],
    ["<b>from_the_future</b>", "This step was refused. Open the item to see what happened."],
  ] as const;
  for (const [code, sentence] of cases) {
    test(`in progress / ${code}: the card shows the fixed sentence`, async ({ page }) => {
      const activity = { ...activityFor(EMPTY, "in_progress", []), notice: { kind: "resume_refused", reason: code } };
      const { errors, browserDialogs, tt } = await setup(page, { stage: "in_progress", kind: "feature", activity: { status: 200, json: activity } });
      await openDetail(page);
      await expect(tid(page, "pl-resume-refused")).toContainText(sentence);
      await expect(tid(page, "pl-resume-refused")).not.toContainText(code);
      await expect(tid(page, "pl-resume-refused")).not.toContainText(/null|undefined/);
      await expect(tid(page, "pl-resume-refused").locator("b")).toHaveCount(0);
      await expectNoOverflow(page);
      expect(browserDialogs).toEqual([]);
      expect(await tt()).toEqual([]);
      expect(errors).toEqual([]);
    });
  }
});

// A planned PR child has no issue number of its own and builds on its parent's: the server sends parent_issue_number for a child only, and Approve follows it.
test.describe("planned PR child: Approve (mocked API)", () => {
  const open = async (page: Page, item: Record<string, unknown>) => {
    const env = await setup(page, { stage: "triaged", kind: "feature", activity: { status: 200, json: activityFor(EMPTY, "triaged", []) }, item });
    await openDetail(page);
    return env;
  };
  test("a child with a parent number gets the button, and pressing it sends the item's approve request with no body", async ({ page }) => {
    const { errors, browserDialogs, mock, tt } = await open(page, { issue_number: null, parent_issue_number: 42 });
    const btn = tid(page, "pl-approve-btn");
    await expect(btn).toBeVisible();
    await expect(btn).toBeEnabled();
    await press(page, btn);
    await expect(tid(page, "pl-approve-note")).toBeVisible();
    await expect(tid(page, "pl-approve-note")).not.toContainText(/null|undefined|#/);
    expect(mock.posts.map((p) => [p.path, p.body])).toEqual([[`/api/v1/work-items/${ITEM}/approve`, null]]);
    await expectNoOverflow(page);
    expect(browserDialogs).toEqual([]);
    expect(await tt()).toEqual([]);
    expect(errors).toEqual([]);
  });
  test("a child whose parent has no issue number gets no button", async ({ page }) => {
    const { errors, mock } = await open(page, { issue_number: null, parent_issue_number: null });
    await expect(tid(page, "pl-approve")).toHaveCount(0);
    await expect(tid(page, "pl-approve-btn")).toHaveCount(0);
    expect(mock.posts).toEqual([]);
    expect(errors).toEqual([]);
  });
  test("a normal item with its own issue number is unchanged", async ({ page }) => {
    const { errors } = await open(page, {});
    await expect(tid(page, "pl-approve-btn")).toBeVisible();
    expect(errors).toEqual([]);
  });
});

// A follow-up of an item that goes by its discussion's number: its card says what it follows up and opens that item's card, closed or not.
test.describe("follow-up of an item with no issue (mocked API)", () => {
  test("the card names the discussion it came from, and the button opens that item's card", async ({ page }) => {
    const parent = uuidN(9);
    const item = { issue_number: null, parent_issue_number: null, discussion_number: 61, follow_up_of: parent, builds_without_issue: true, title: "Follow-up: Add a retry" };
    const { errors, tt } = await setup(page, { stage: "triaged", kind: "small", activity: { status: 200, json: activityFor(EMPTY, "triaged", []) }, item });
    await page.route(`**/api/v1/work-items/${parent}`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ...LIST.data[0], id: parent, issue_number: null, discussion_number: 61, stage: "closed", title: "The change in parts" }) }));
    await openDetail(page);
    await expect(tid(page, "pl-follow-up-of")).toHaveText("Follow-up of discussion 61");
    await expect(tid(page, "pl-approve-btn")).toBeVisible();
    await expectNoOverflow(page);
    await press(page, tid(page, "pl-follow-up-of-open"));
    await expect(tid(page, "pl-detail-name")).toHaveText("The change in parts");
    await expect(tid(page, "pl-detail-title")).toContainText("discussion 61");
    await expect(tid(page, "pl-follow-up-of")).toHaveCount(0);
    expect(await tt()).toEqual([]);
    expect(errors).toEqual([]);
  });
});

// A merge in the repository may have left this pull request conflicting: the card shows one fixed sentence with the merged pull request's number, from the server's derived field.
test.describe("sibling conflict line (mocked API)", () => {
  const SENTENCE = (n: number) => `Conflicts with main after #${n} merged.`;
  for (const n of [41, 1234567]) {
    test(`review passed / after #${n} merged: the card shows the fixed sentence`, async ({ page }) => {
      const activity = { ...activityFor(REVIEW_PASSED, "review_passed", []), sibling_conflict: { after_pr: n } };
      const { errors, browserDialogs, tt } = await setup(page, { stage: "review_passed", kind: "feature", activity: { status: 200, json: activity } });
      await openDetail(page);
      await expect(tid(page, "pl-sibling-conflict")).toHaveText(SENTENCE(n));
      await expect(tid(page, "pl-sibling-conflict")).not.toContainText(/null|undefined|NaN/);
      await expectNoOverflow(page);
      expect(browserDialogs).toEqual([]);
      expect(await tt()).toEqual([]);
      expect(errors).toEqual([]);
    });
  }
  for (const [name, field] of [["no field", undefined], ["a zero number", { after_pr: 0 }], ["a string number", { after_pr: "41" }], ["markup in the number", { after_pr: "<b>41</b>" }]] as const) {
    test(`review passed / ${name}: no line is drawn`, async ({ page }) => {
      const activity = { ...activityFor(REVIEW_PASSED, "review_passed", []), ...(field === undefined ? {} : { sibling_conflict: field }) };
      const { errors } = await setup(page, { stage: "review_passed", kind: "feature", activity: { status: 200, json: activity } });
      await openDetail(page);
      await expect(tid(page, "pl-sibling-conflict")).toHaveCount(0);
      expect(errors).toEqual([]);
    });
  }
});
