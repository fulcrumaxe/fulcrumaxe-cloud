// apps/workspace/e2e/needs-you.spec.ts
//
// D#598 P8c: the Needs you list on the built cloud dist, served by fixture-server.mjs. Every call the window makes is answered by page.route(). The logic
// half (every state, one request per click, the fixed sentences) is in test/needs-you.test.mjs; this file covers what needs the real DOM and the
// production CSP: agent text is text and never an element (CWE-79), the provider link is only ever on the fixed host list, focus stays on the control
// that was pressed (or moves to the row's heading when the control goes), the outcome is announced once, axe is clean under every theme, and no null,
// undefined or id reaches the page.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { test, expect, type Page, type Route } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { waitForDesktop } from "./helpers/boot";

const CSP = "script-src 'self'; object-src 'none'; base-uri 'self'; require-trusted-types-for 'script'; trusted-types 'none'";
const SERVER_TEXT = "server text that must never be shown";
const THEMES = ["classic-crt", "retro-amber", "nord", "corporate", "modern-flat", "crystal", "orchard", "cyberpunk"];
const R1 = "3a1f6c52-7a0e-4c1a-9a53-0b1d2e3f4a55";
const R2 = "3a1f6c52-7a0e-4c1a-9a53-0b1d2e3f4a66";
const S1 = "We check for this every 60 seconds. The item continues by itself once it's done, or press Mark done.";
const S2 = "We can't check this one for you. Press Mark done when it's finished.";
const S3 = "Checking now.";
const S4 = "We checked and it isn't done yet: STRIPE_WEBHOOK_SECRET isn't set on cloud-staging yet. The item is paused again.";
const WORK_ITEMS = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "packages", "api", "fixtures", "v1", "listWorkItems", "200-page.json"), "utf8"));
const WI1 = WORK_ITEMS.data[0].id as string;
const WI2 = "55555555-5555-4555-8555-555555555551";
const HOSTILE = '<img src=x onerror="window.__pwned=1"><script>window.__pwned=2</script> **bold** [x](javascript:window.__pwned=3) https://evil.example/a &amp;';

type Req = Record<string, unknown>;
const request = (over: Req = {}): Req => ({
  id: R1, repo_id: "6f1c2f5e-3d8f-4f43-8d6e-8f2f6a9b1c22", work_item_id: "9d2c7b1e-5f3a-4e8b-8a6d-1c2b3a4d5e66", kind: "env_var",
  title: "Add the environment variable STRIPE_WEBHOOK_SECRET to cloud-staging", target: "cloud-staging", env_name: "STRIPE_WEBHOOK_SECRET",
  reason: "The webhook route needs this name set before the build can be checked.", provider_url: "https://vercel.com/docs/environment-variables", check: "env_var_present",
  state: "open", origin: "agent", created_by: null, created_at: "2026-10-16T20:00:00.000Z", resolution: null, resolved_by: null, resolved_at: null, check_reason: null, check_ran_at: null,
  status_sentence: S1, check_interval_seconds: 60, ...over,
});
const WAITING = "Replace is waiting for the next update. The branch changes when the item's next fix round publishes. Keep their version instead to leave it alone.";
const LOST_SENTENCE = "The branch was updated before your Keep was seen. It is now at 9f8e7d6, and the commit you kept (a1b2c3d) is no longer on the branch. It is still in the pull request's history on GitHub. The cloud will not update the branch again unless you undo Keep.";
const LOST_REASON = "Someone pushed to the public branch fx/p-7 on acme/widgets-public, and you chose to keep their version.";
const HEAD_A = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const HEAD_B = "b2c3d4e5f60718293a4b5c6d7e8f901234567890";
const pushed = (over: Req = {}): Req =>
  request({ id: R2, kind: "branch_pushed_by_person", title: "Someone pushed to fx/p-7 on acme/widgets-public", target: "fx/p-7 on acme/widgets-public", env_name: null, target_environment: null, provider_url: null, check: null, origin: "derived", seen_head: HEAD_A, branch_managed: false,
    reason: "Someone pushed to the public branch fx/p-7 of acme/widgets-public. It is now at a1b2c3d; the cloud last pushed ddddddd. Nothing was overwritten, and the item is paused.", status_sentence: "The cloud will not change this branch while this is open. Choose Keep or Replace, or withdraw it.", check_interval_seconds: null, ...over });
const A1 = "5c0d9e2a-8b41-4f6e-9a37-2d1e4c6b8a90";
const ask = (over: Req = {}): Req => ({
  id: A1, work_item_id: "9d2c7b1e-5f3a-4e8b-8a6d-1c2b3a4d5e66", decision_type: "dependency_patch_bump", label: "Patch-level dependency updates",
  options: [{ id: "bump_now", label: "Update the dependency now" }, { id: "leave_it", label: "Leave it as it is" }], proposed: "bump_now",
  rationale: "<<UNTRUSTED EXTERNAL CONTENT>>\nThe patch release fixes a crash we hit in the last run.\n<<END UNTRUSTED>>",
  answer_due_at: "2026-10-23T09:00:00.000Z", timeout_outcome: "stop_and_flag", state: "open", ...over,
});
const merge = (over: Req = {}): Req => ({
  work_item_id: "4b7e1c20-3d95-4a6f-8e12-7a9c5d0b3f81", title: "Add a retry to the export job", pr_number: 42, pr_url: "https://github.com/example-org/example-repo/pull/42",
  why: "The checks are done. A person merges this pull request on GitHub.", since: "2026-10-22T15:30:00.000Z", ...over,
});
const needsItem = (over: Req = {}): Req => ({ id: WI2, title: "Waiting item", stage: "needs_human", updated_at: "2026-10-24T10:00:00.000Z", ...over });
const closed = (state: "done" | "withdrawn", over: Req = {}) => request({ state, status_sentence: null, check_interval_seconds: null, ...over });

interface Mock {
  requests: Req[];
  asks: Req[];
  /** The merge-ready read: pull requests waiting for a person to merge them. */
  merges: Req[];
  /** The stalled-items read: items that stopped on their own. */
  stalled: Req[];
  /** The verify-sign-in read: repositories whose post-merge check needs the checking account signed in again on a runner. */
  signIns?: Req[];
  /** What the answer POST replies: the contract's body, or a number for an error status. */
  answerReply: Req | number;
  answerCode?: string;
  /** The bodies the answer POSTs carried, by path. */
  answers: { path: string; body: unknown }[];
  notShown: number;
  /** The needs_human work items, paged one to a page like the asks. */
  items: Req[];
  /** When true every work-items page still carries a cursor. */
  itemsMore: boolean;
  /** Whether the signed-in person is an owner or admin; "fail" makes the me read answer 500. */
  admin: boolean;
  me: "ok" | "fail";
  /** Request paths (substrings) that answer 500. */
  fail: string[];
  /** The Idempotency-Key of every answer POST, and how many of the next answers are lost to a network error. */
  keys: string[];
  dropAnswers: number;
  /** When true the account stream answers with streamFrame (then idle) instead of hanging. */
  streaming: boolean;
  streamFrame: string | null;
  listStatus: number;
  /** What a POST answers: a request, or a number for an error status. */
  doneAnswer: Req | number;
  withdrawAnswer: Req | number;
  delay: number;
  retryAfter?: string;
  posts: string[];
  /** D#598 P1g-3a: the Keep, Replace and undo POSTs, with their bodies; the head the cloud holds now (Replace answers 409 when the page's differs). */
  branchPosts: { path: string; body: unknown }[];
  branchHead: string;
  keepManaged: boolean;
  /** The Keep lost to an update that was already running: the managed row says so, with the cloud's fixed words. */
  keepLost?: boolean;
  /** Every Keep or Replace answers 409 setup_request_closed (the request was answered another way meanwhile). */
  answeredElsewhere: boolean;
}
/** The ask list as the API pages it: one ask a page, the cursor is the index of the next one, so the app must follow it to show them all. */
const askPage = (asks: unknown[], cursor: string | null) => {
  const at = cursor === null ? 0 : Number(cursor);
  return { data: asks.slice(at, at + 1), next_cursor: at + 1 < asks.length ? String(at + 1) : null };
};
const itemPage = (items: unknown[], cursor: string | null, more: boolean) => {
  const at = cursor === null ? 0 : Number(cursor);
  return { data: items.slice(at, at + 1), next_cursor: at + 1 < items.length || more ? String(at + 1) : null };
};
const json = (route: Route, status: number, body: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

async function setup(page: Page, tweak: Partial<Mock> = {}) {
  const errors: string[] = [];
  page.on("console", (m) => m.type() === "error" && !m.text().startsWith("Failed to load resource") && errors.push(m.text()));
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  await page.addInitScript(() => document.addEventListener("securitypolicyviolation", (e) => console.error(`CSP ${e.violatedDirective}`)));
  const mock: Mock = { requests: [request()], asks: [], merges: [], stalled: [], answerReply: { ask_id: A1, receipt_id: "e1b7c3d4-2f58-4a09-8c6b-7d3e9f1a2b45", answered_option: "bump_now" }, answers: [], notShown: 0, items: [], itemsMore: false, admin: true, me: "ok", fail: [], keys: [], dropAnswers: 0, streaming: false, streamFrame: null, listStatus: 200, doneAnswer: closed("done"), withdrawAnswer: closed("withdrawn"), delay: 0, posts: [], branchPosts: [], branchHead: HEAD_A, keepManaged: true, answeredElsewhere: false, ...tweak };
  await page.route((u) => u.pathname === "/", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, headers: { ...res.headers(), "content-security-policy": CSP } });
  });
  await page.route("**/api/v1/events", async (route) => {
    if (!mock.streaming) return new Promise<void>(() => {});
    const body = mock.streamFrame ?? "event: idle\ndata: {}\n\n";
    mock.streamFrame = null;
    await route.fulfill({ status: 200, contentType: "text/event-stream", headers: { "cache-control": "no-store" }, body });
  });
  // Who may answer: the fixture account is a member, so each test says what it is (and a failed read is a 500).
  await page.route("**/api/cloud/auth/me", async (route) => {
    if (mock.me === "fail") return json(route, 500, { error: { code: "server_error", message: SERVER_TEXT, request_id: "r" } });
    const res = await route.fetch();
    const headers = { ...res.headers() };
    delete headers["content-length"];
    await route.fulfill({ status: res.status(), headers, json: { ...(await res.json()), is_admin: mock.admin } });
  });
  await page.route((u) => u.pathname.startsWith("/api/v1/") && u.pathname !== "/api/v1/events", async (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname;
    if ((req.headers()["accept"] ?? "").includes("text/event-stream")) return route.fulfill({ status: 200, contentType: "text/event-stream", body: "event: idle\ndata: {}\n\n" });
    if (req.method() === "GET" && mock.fail.some((f) => p.includes(f))) return json(route, 500, { error: { code: "server_error", message: SERVER_TEXT, request_id: "r" } });
    if (p === "/api/v1/work-items" && req.method() === "GET") {
      const u = new URL(req.url());
      return json(route, 200, u.searchParams.get("stage") === "needs_human" ? itemPage(mock.items, u.searchParams.get("cursor"), mock.itemsMore) : WORK_ITEMS);
    }
    if (p === "/api/v1/setup-requests" && req.method() === "GET") {
      if (mock.listStatus !== 200) return json(route, mock.listStatus, { error: { code: "server_error", message: SERVER_TEXT, request_id: "r" } });
      return json(route, 200, { requests: mock.requests.filter((r) => r.state === "open" || r.branch_managed === true || r.replace_pending === true).map((r) => (r.kind === "branch_pushed_by_person" && r.state === "open" ? { ...r, seen_head: mock.branchHead } : r)), truncated: false });
    }
    if (p === "/api/v1/decision-asks" && req.method() === "GET") return json(route, 200, askPage(mock.asks, new URL(req.url()).searchParams.get("cursor")));
    if (p === "/api/v1/merge-ready" && req.method() === "GET") return json(route, 200, { items: mock.merges, not_shown: mock.notShown });
    if (p === "/api/v1/stalled-items" && req.method() === "GET") return json(route, 200, { items: mock.stalled, not_shown: 0 });
    if (p === "/api/v1/verify-sign-in" && req.method() === "GET") return mock.fail.some((f) => f === "verify-sign-in") ? json(route, 500, { error: { code: "server_error", message: SERVER_TEXT, request_id: "r" } }) : json(route, 200, { items: mock.signIns ?? [] });
    const answerMatch = p.match(/^\/api\/v1\/decision-asks\/([^/]+)\/answer$/);
    if (answerMatch && req.method() === "POST") {
      mock.answers.push({ path: p, body: req.postDataJSON() });
      mock.keys.push(req.headers()["idempotency-key"] ?? "");
      if (mock.dropAnswers > 0) {
        mock.dropAnswers -= 1;
        return route.abort("failed");
      }
      if (mock.delay > 0) await new Promise((r) => setTimeout(r, mock.delay));
      if (typeof mock.answerReply === "number") return json(route, mock.answerReply, { error: { code: mock.answerCode ?? (mock.answerReply === 403 ? "forbidden" : mock.answerReply === 409 ? "already_answered" : "x"), message: SERVER_TEXT, request_id: "r" } });
      mock.asks = mock.asks.filter((a) => a.id !== answerMatch[1]);
      return json(route, 200, mock.answerReply);
    }
    const branch = p.match(/^\/api\/v1\/setup-requests\/([^/]+)\/(keep|replace)$/);
    if (branch && req.method() === "POST") {
      mock.branchPosts.push({ path: p, body: req.postDataJSON() });
      const current = mock.requests.find((r) => r.id === branch[1]);
      if (branch[2] === "replace" && (req.postDataJSON() as { shown_head?: string } | null)?.shown_head !== mock.branchHead) return json(route, 409, { error: { code: "setup_request_head_changed", message: SERVER_TEXT, request_id: "r" } });
      if (mock.answeredElsewhere) return json(route, 409, { error: { code: "setup_request_closed", message: SERVER_TEXT, request_id: "r" } });
      const replacing = branch[2] === "replace";
      const answered = { ...current, state: "done", resolution: "marked_done", ...(branch[2] === "keep" && mock.keepLost ? { reason: LOST_REASON } : {}), status_sentence: replacing ? WAITING : branch[2] === "keep" && mock.keepLost ? LOST_SENTENCE : branch[2] === "keep" && mock.keepManaged ? "Public branch managed by a person" : null, branch_managed: branch[2] === "keep" && (mock.keepManaged || mock.keepLost === true), replace_pending: replacing };
      mock.requests = mock.requests.map((r) => (r.id === branch[1] ? answered : r));
      return json(route, 200, answered);
    }
    const release = p.match(/^\/api\/v1\/work-items\/([^/]+)\/public-branch\/release$/);
    if (release && req.method() === "POST") {
      mock.branchPosts.push({ path: p, body: req.postDataJSON() });
      mock.requests = mock.requests.filter((r) => r.branch_managed !== true);
      return json(route, 200, { released: true });
    }
    const act = p.match(/^\/api\/v1\/setup-requests\/([^/]+)\/(done|withdraw)$/);
    if (act && req.method() === "POST") {
      // The real API refuses any body on these two routes (packages/api/src/handler.ts), same status, code and message.
      if (req.postData()) return json(route, 400, { error: { code: "invalid_request", message: "this route does not accept a request body", request_id: "r" } });
      mock.posts.push(p);
      if (mock.delay > 0) await new Promise((r) => setTimeout(r, mock.delay));
      const answer = act[2] === "done" ? mock.doneAnswer : mock.withdrawAnswer;
      if (answer === 429) return route.fulfill({ status: 429, contentType: "application/json", headers: { "Retry-After": mock.retryAfter ?? "8" }, body: JSON.stringify({ error: { code: "rate_limited", message: SERVER_TEXT, request_id: "r" } }) });
      if (typeof answer === "number") return json(route, answer, { error: { code: answer === 403 ? "forbidden" : "x", message: SERVER_TEXT, request_id: "r" } });
      mock.requests = mock.requests.map((r) => (r.id === act[1] ? answer : r));
      return json(route, 200, answer);
    }
    return json(route, 404, { error: { code: "not_found", message: SERVER_TEXT, request_id: "r" } });
  });
  await page.goto("/");
  await waitForDesktop(page);
  return { mock, errors };
}

const WIN = `#windows-container .fulc-window[data-app-id="needs-you"]`;
const t = (page: Page, id: string) => page.locator(`${WIN} [data-testid="${id}"]`);
const open = async (page: Page) => {
  await page.locator('.dock-icon[data-app-id="needs-you"]').click();
  const win = page.locator(WIN);
  await expect(win).toBeVisible();
  await expect(win).not.toHaveClass(/opening/);
  await expect(page.locator(`${WIN} [data-testid="ny-loading"]`)).toHaveCount(0);
  return win;
};
const press = async (loc: ReturnType<Page["locator"]>) => {
  if (test.info().project.name === "phone") await loc.tap();
  else await loc.click();
};
async function clean(page: Page, errors: string[]) {
  expect(errors).toEqual([]);
  const text = await page.evaluate(() => document.body.innerText);
  expect(text).not.toMatch(/\bnull\b|undefined|NaN|Invalid Date|ApiError|Could not load/);
  expect(text).not.toContain(SERVER_TEXT);
  expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i); // no id stands in for a name
}
async function applyTheme(page: Page, theme: string) {
  await page.evaluate(async (id) => {
    const m = await import(new URL("core/theme-manager.js", document.baseURI).href);
    await m.FULCTheme.apply(id);
  }, theme);
}
async function axeSeriousOrCritical(page: Page) {
  const res = await new AxeBuilder({ page }).include(WIN).exclude(`${WIN} .window-titlebar`).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"]).analyze();
  return res.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.impact} ${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`);
}
const focusedTestId = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? "");

test.describe("D#598 P8c: Needs you", () => {
  test("an open request names the step and why, states the check in the API's own words, and links only the provider page", async ({ page }) => {
    const { errors } = await setup(page, { requests: [request(), request({ id: R2, title: "App not installed on acme/web", reason: "Install the app so the build can push.", provider_url: "https://github.com/apps/x", check: null, status_sentence: S2, check_interval_seconds: null })] });
    await open(page);
    await expect(page.locator(`${WIN} h2`)).toHaveText("Needs you (2)");
    const rows = t(page, "ny-row");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0).locator('[data-testid="ny-title"]')).toHaveText("Add the environment variable STRIPE_WEBHOOK_SECRET to cloud-staging");
    await expect(rows.nth(0).locator('[data-testid="ny-reason"]')).toHaveText("The webhook route needs this name set before the build can be checked.");
    await expect(rows.nth(0).locator('[data-testid="ny-sentence"]')).toHaveText(S1);
    await expect(rows.nth(1).locator('[data-testid="ny-sentence"]')).toHaveText(S2);
    const link = rows.nth(0).locator('[data-testid="ny-link"]');
    await expect(link).toHaveText("vercel.com");
    await expect(link).toHaveAttribute("href", "https://vercel.com/docs/environment-variables");
    await expect(link).toHaveAttribute("rel", /noopener/);
    await expect(rows.nth(1).locator('[data-testid="ny-link"]')).toHaveText("github.com");
    // Every control's name says which request it acts on.
    await expect(t(page, "ny-done-" + R1)).toHaveAccessibleName("Mark done: Add the environment variable STRIPE_WEBHOOK_SECRET to cloud-staging");
    await expect(t(page, "ny-withdraw-" + R2)).toHaveAccessibleName("Withdraw: App not installed on acme/web");
    await clean(page, errors);
  });

  test("an agent's text is only ever text: markup, markdown and addresses in the title, reason and status sentence create no element, link or script", async ({ page }) => {
    const { errors } = await setup(page, { requests: [request({ title: HOSTILE, reason: HOSTILE, status_sentence: HOSTILE, provider_url: "https://evil.example/phish" })] });
    await open(page);
    const row = t(page, "ny-row");
    for (const id of ["ny-title", "ny-reason", "ny-sentence"]) await expect(row.locator(`[data-testid="${id}"]`)).toHaveText(HOSTILE);
    await expect(row.locator("img, script, a, b, strong, em, iframe, svg")).toHaveCount(0); // no provider link either: evil.example is not on the list
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
    // The reason keeps its line breaks and wraps; it never widens the page.
    const widths = await page.evaluate((sel) => {
      const el = document.querySelector(sel) as HTMLElement;
      return [el.scrollWidth, el.clientWidth];
    }, `${WIN} .ny-app`);
    expect(widths[0]).toBeLessThanOrEqual(widths[1]);
    expect(errors).toEqual([]); // no CSP violation, no page error
  });

  test("Mark done on a request whose check fails puts it back with the check's reason, announced once, with focus on the same button", async ({ page }) => {
    const { mock, errors } = await setup(page, { doneAnswer: request({ status_sentence: S4, check_reason: "env_var_missing" }), delay: 1200 });
    await open(page);
    const done = t(page, "ny-done-" + R1);
    await press(done);
    await expect(t(page, "ny-sentence")).toHaveText(S3); // while the check runs, the approved sentence 3
    await expect(t(page, "ny-sentence")).toHaveText(S4);
    await expect(t(page, "ny-live")).toHaveText(S4);
    await expect(t(page, "ny-row")).toHaveAttribute("data-state", "open");
    expect(await focusedTestId(page)).toBe("ny-done-" + R1);
    expect(mock.posts).toEqual([`/api/v1/setup-requests/${R1}/done`]);
    await clean(page, errors);
  });

  test("a double press on Mark done is one request", async ({ page }) => {
    const { mock } = await setup(page, { delay: 200 });
    await open(page);
    await t(page, "ny-done-" + R1).dblclick();
    await expect(t(page, "ny-state")).toHaveText("Done");
    expect(mock.posts).toHaveLength(1);
  });

  test("Mark done on a request that passes shows Done, drops the buttons, and moves focus to the row's heading", async ({ page }) => {
    const { errors } = await setup(page);
    await open(page);
    await press(t(page, "ny-done-" + R1));
    await expect(t(page, "ny-state")).toHaveText("Done");
    await expect(t(page, "ny-row")).toHaveAttribute("data-state", "done");
    await expect(t(page, "ny-done-" + R1)).toHaveCount(0);
    await expect(page.locator(`${WIN} h2`)).toHaveText("Needs you (0)");
    expect(await focusedTestId(page)).toBe("ny-title");
    await clean(page, errors);
  });

  test("Mark done on a request with no automatic check never shows Checking now.", async ({ page }) => {
    await setup(page, { requests: [request({ check: null, status_sentence: S2, check_interval_seconds: null })], doneAnswer: closed("done", { check: null }), delay: 200 });
    await open(page);
    await press(t(page, "ny-done-" + R1));
    await expect(t(page, "ny-state")).toHaveText("Done");
    await expect(page.locator(`${WIN}`)).not.toContainText(S3);
  });

  test("Withdraw closes the request as Withdrawn in the list, and a fresh window lists only what is still open", async ({ page }) => {
    const { mock, errors } = await setup(page, { requests: [request(), request({ id: R2, title: "App not installed on acme/web" })] });
    await open(page);
    await press(t(page, "ny-withdraw-" + R1));
    const first = page.locator(`${WIN} [data-testid="ny-row"][data-id="${R1}"]`);
    await expect(first.locator('[data-testid="ny-state"]')).toHaveText("Withdrawn");
    expect(mock.posts).toEqual([`/api/v1/setup-requests/${R1}/withdraw`]);
    await expect(page.locator(`${WIN} h2`)).toHaveText("Needs you (1)");
    // The window closes and opens again: only the request still open is listed, and the withdrawn one is gone with the session.
    await page.evaluate(() => (window as unknown as { FULCWM: { close: (id: string) => void } }).FULCWM.close("needs-you"));
    await expect(page.locator(WIN)).toHaveCount(0);
    await open(page);
    await expect(t(page, "ny-row")).toHaveCount(1);
    await expect(t(page, "ny-title")).toHaveText("App not installed on acme/web");
    await clean(page, errors);
  });

  test("a refused action shows a fixed sentence and keeps the request open and focus where it was", async ({ page }) => {
    const { errors } = await setup(page, { doneAnswer: 403 });
    await open(page);
    await press(t(page, "ny-done-" + R1));
    await expect(t(page, "ny-action-error")).toHaveText("Only owners and admins can do this.");
    await expect(t(page, "ny-row")).toHaveAttribute("data-state", "open");
    expect(await focusedTestId(page)).toBe("ny-done-" + R1);
    await clean(page, errors);
  });

  test("a rate-limited action says how long to wait, from Retry-After, and keeps the request open", async ({ page }) => {
    const { errors } = await setup(page, { doneAnswer: 429, retryAfter: "8" });
    await open(page);
    await press(t(page, "ny-done-" + R1));
    await expect(t(page, "ny-action-error")).toHaveText("Try again in 8 seconds.");
    await expect(t(page, "ny-row")).toHaveAttribute("data-state", "open");
    await clean(page, errors);
  });

  test("the live region and the alert are written once per outcome: a refresh does not insert or write them again", async ({ page }) => {
    await setup(page, { doneAnswer: request({ status_sentence: S4, check_reason: "env_var_missing" }) });
    await page.clock.install();
    await open(page);
    await page.evaluate((sel) => {
      const w = window as unknown as { __live: string[]; __inserted: number };
      w.__live = [];
      w.__inserted = 0;
      const live = () => document.querySelector('[data-testid="ny-live"]') as HTMLElement;
      new MutationObserver((recs) => {
        for (const r of recs) {
          // A live or alert node being inserted again means a redraw re-created it (a screen reader says it again).
          for (const n of r.addedNodes) {
            const e = n as HTMLElement;
            if (e.nodeType === 1 && (e.matches?.('[role="status"][data-testid="ny-live"], [data-testid="ny-action-error"]') || e.querySelector?.('[data-testid="ny-live"], [data-testid="ny-action-error"]'))) w.__inserted += 1;
          }
          const t = r.target as Node;
          if (live() && (t === live() || live().contains(t)) && (live().textContent ?? "") !== "") w.__live.push(live().textContent ?? "");
        }
      }).observe(document.querySelector(sel) as HTMLElement, { childList: true, subtree: true, characterData: true });
    }, `${WIN} .ny-app`);
    await press(t(page, "ny-done-" + R1));
    await expect(t(page, "ny-live")).toHaveText(S4);
    await page.clock.runFor(31_000); // the 30 second refresh redraws the list
    await page.clock.runFor(1_000);
    await expect(t(page, "ny-row")).toBeVisible();
    const seen = await page.evaluate(() => ({ live: (window as unknown as { __live: string[] }).__live, inserted: (window as unknown as { __inserted: number }).__inserted }));
    expect(seen.inserted).toBe(0);
    expect(seen.live).toEqual([S4]);
  });

  test("a failure on the server shows the plain failure sentence, never the server's words", async ({ page }) => {
    const { errors } = await setup(page, { doneAnswer: 500 });
    await open(page);
    await press(t(page, "ny-done-" + R1));
    await expect(t(page, "ny-action-error")).toHaveText("That didn't go through. Try again.");
    await clean(page, errors);
  });

  test("an empty list says so in words", async ({ page }) => {
    const empty = await setup(page, { requests: [] });
    await open(page);
    await expect(t(page, "ny-empty")).toHaveText("Nothing needs you right now.");
    await expect(page.locator(`${WIN} h2`)).toHaveText("Needs you (0)");
    await clean(page, empty.errors);
  });

  test("when the list cannot be read the window says so in words and shows no rows", async ({ page }) => {
    const { errors } = await setup(page, { listStatus: 500 });
    await open(page);
    await expect(t(page, "ny-error")).toHaveText("Needs you isn't available right now.");
    await expect(t(page, "ny-row")).toHaveCount(0);
    await clean(page, errors);
  });

  test("axe finds nothing serious or critical in any state, under every theme", async ({ page }) => {
    await setup(page, { requests: [request(), request({ id: R2, title: HOSTILE, reason: HOSTILE, status_sentence: S4, provider_url: "https://github.com/apps/x" })] });
    await open(page);
    for (const theme of THEMES) {
      await applyTheme(page, theme);
      expect(await axeSeriousOrCritical(page), theme).toEqual([]);
    }
    await press(t(page, "ny-withdraw-" + R1)); // a closed row is checked too
    await expect(t(page, "ny-state")).toHaveText("Withdrawn");
    expect(await axeSeriousOrCritical(page)).toEqual([]);
  });

  test("a pull request waiting for a person shows its title, why, and one link to GitHub, with no buttons", async ({ page }) => {
    const { errors } = await setup(page, { requests: [], merges: [merge()] });
    await open(page);
    await expect(page.locator(`${WIN} h2`)).toHaveText("Needs you (1)");
    await expect(t(page, "ny-title")).toHaveText("Add a retry to the export job");
    await expect(t(page, "ny-sentence")).toHaveText("Merge this pull request on GitHub");
    await expect(t(page, "ny-reason")).toHaveText("The checks are done. A person merges this pull request on GitHub.");
    await expect(t(page, "ny-link")).toHaveAttribute("href", "https://github.com/example-org/example-repo/pull/42");
    await expect(t(page, "ny-link")).toHaveText("Open pull request");
    await expect(t(page, "ny-row").locator("button")).toHaveCount(0);
    await clean(page, errors);
  });

  test("a pull request with no address on record still shows its title, sentence and reason, with no link and no button, and the page has no errors", async ({ page }) => {
    const { errors } = await setup(page, { requests: [], merges: [merge({ pr_url: null })] });
    await open(page);
    await expect(page.locator(`${WIN} h2`)).toHaveText("Needs you (1)");
    await expect(t(page, "ny-row")).toHaveCount(1);
    await expect(t(page, "ny-title")).toHaveText("Add a retry to the export job");
    await expect(t(page, "ny-sentence")).toHaveText("Merge this pull request on GitHub");
    await expect(t(page, "ny-reason")).toHaveText("The checks are done. A person merges this pull request on GitHub.");
    await expect(t(page, "ny-link")).toHaveCount(0);
    await expect(page.locator(`${WIN} .ny-link`)).toHaveCount(0);
    await expect(t(page, "ny-row").locator("button")).toHaveCount(0);
    await clean(page, errors);
  });

  test("asks on two pages are each shown once, in order", async ({ page }) => {
    const { errors } = await setup(page, { requests: [], asks: [ask({ id: "a-1", label: "First decision" }), ask({ id: "a-2", label: "Second decision" })] });
    await open(page);
    await expect(page.locator(`${WIN} h2`)).toHaveText("Needs you (2)");
    await expect(t(page, "ny-title")).toHaveText(["First decision", "Second decision"]);
    await expect(t(page, "ny-more-asks")).toHaveCount(0);
    await clean(page, errors);
  });

  test("past five pages of asks the window says so in words, not a number", async ({ page }) => {
    const asks = [1, 2, 3, 4, 5, 6].map((n) => ask({ id: `a-${n}`, label: `Decision ${n}` }));
    const { errors } = await setup(page, { requests: [], asks });
    await open(page);
    await expect(page.locator(`${WIN} h2`)).toHaveText("Needs you (5)");
    await expect(t(page, "ny-more-asks")).toHaveText("More decisions are waiting than this list shows.");
    await clean(page, errors);
  });

  test("an ask shows the cloud's name for the decision, the recommended option, the reason as a quotation and one button per option and Deny", async ({ page }) => {
    const { errors } = await setup(page, { requests: [], asks: [ask({ state: "overdue" })], notShown: 2 });
    await open(page);
    await expect(page.locator(`${WIN} h2`)).toHaveText("Needs you (1)");
    await expect(t(page, "ny-title")).toHaveText("Patch-level dependency updates");
    await expect(t(page, "ny-proposed")).toHaveText("Recommended: Update the dependency now");
    await expect(t(page, "ny-overdue")).toHaveText("Overdue");
    await expect(t(page, "ny-reason")).toHaveText("The patch release fixes a crash we hit in the last run.");
    expect(await t(page, "ny-reason").evaluate((el) => el.tagName)).toBe("BLOCKQUOTE");
    await expect(t(page, `ny-choice-${A1}-bump_now`)).toHaveAccessibleName("Update the dependency now (recommended): Patch-level dependency updates");
    await expect(t(page, `ny-choice-${A1}-leave_it`)).toHaveAccessibleName("Leave it as it is: Patch-level dependency updates");
    await expect(t(page, `ny-choice-${A1}-deny`)).toHaveText("Deny");
    await expect(t(page, "ny-not-shown")).toHaveText("2 more aren't shown.");
    await clean(page, errors);
  });

  test("an ask's reason, label and option names are only ever text", async ({ page }) => {
    const { errors } = await setup(page, { requests: [], asks: [ask({ label: HOSTILE, rationale: HOSTILE, options: [{ id: "a", label: HOSTILE }], proposed: "a" })] });
    await open(page);
    await expect(t(page, "ny-reason")).toHaveText(HOSTILE);
    await expect(t(page, "ny-title")).toHaveText(HOSTILE);
    await expect(t(page, "ny-row").locator("img, script, a, b, strong, em, iframe, svg")).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
    expect(errors).toEqual([]);
  });

  test("on the weekly limit, 'Change the weekly limit' opens Autonomy and answers nothing, whether or not Roles is already open", async ({ page }) => {
    const weekly = ask({ decision_type: "spend_past_envelope", label: "Spending past an item's budget", options: [{ id: "raise_limit", label: "Change the weekly limit", opens: "weekly_limit" }, { id: "stop_item", label: "Stop this item" }], proposed: "raise_limit" });
    const { mock } = await setup(page, { requests: [], asks: [weekly] });
    await open(page);
    const change = t(page, `ny-choice-${A1}-raise_limit`);
    await expect(change).toHaveText("Change the weekly limit");
    const autonomy = page.locator(`#windows-container .fulc-window[data-app-id="roles"] [data-testid="roles-tab-autonomy"]`);
    await press(change);
    await expect(autonomy).toHaveAttribute("aria-selected", "true");
    // Roles stays open on another view: the same button brings it back to Autonomy.
    await page.evaluate(() => (document.querySelector('[data-testid="roles-tab-roles"]') as HTMLElement).click());
    await expect(autonomy).toHaveAttribute("aria-selected", "false");
    await page.evaluate(() => (window as unknown as { FULCWM: { open: (a: string) => void } }).FULCWM.open("needs-you"));
    // The window drops a second press at the same place within half a second, as a double tap: this is a new one, after it.
    await page.waitForTimeout(700);
    await press(change);
    await expect(autonomy).toHaveAttribute("aria-selected", "true");
    expect(mock.answers).toEqual([]);
  });

  // D#37 WS-F1d: an answered ask leaves the list at once (the list is not a feed); the outcome is said once in the live region.
  test("choosing an option sends exactly that choice once, removes the ask, announces it once and moves focus to the next row's heading (or the list heading)", async ({ page }) => {
    const { mock, errors } = await setup(page, { requests: [], asks: [ask(), ask({ id: "a-2", work_item_id: WI2, label: "Second decision", answer_due_at: "2030-01-01T00:00:00.000Z" })], delay: 200 });
    await open(page);
    await t(page, `ny-choice-${A1}-bump_now`).dblclick();
    await expect(t(page, "ny-live")).toHaveText("Answered: Update the dependency now.");
    expect(mock.answers).toEqual([{ path: `/api/v1/decision-asks/${A1}/answer`, body: { choice: "bump_now" } }]);
    await expect(t(page, "ny-state")).toHaveCount(0); // no "Answered" row is kept
    await expect(t(page, `ny-choice-${A1}-bump_now`)).toHaveCount(0);
    await expect(page.locator(`${WIN} h2`)).toHaveText("Needs you (1)");
    await expect(t(page, "ny-title")).toHaveText("Second decision");
    expect(await focusedTestId(page)).toBe("ny-title");
    await page.waitForTimeout(600); // past the run of clicks of the double click above
    await press(t(page, `ny-choice-a-2-deny`));
    await expect(page.locator(`${WIN} h2`)).toHaveText("Needs you (0)");
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("ny-heading");
    await clean(page, errors);
  });

  for (const [choice, said] of [["start", "Started. The card moves when it is done."], ["hold", "Held. Nothing starts until a person starts it from the card."]]) {
    test(`D#7 start gate (c): a start ask answered with ${choice} is worded in start words, never a code`, async ({ page }) => {
      const start = ask({
        decision_type: "start_work_small", label: "Starting a small piece of work", proposed: "start",
        options: [{ id: "start", label: "Start it" }, { id: "hold", label: "Hold it for now" }],
        rationale: '<<UNTRUSTED EXTERNAL CONTENT>>\n"Fix the typo": Your Cautious setting asks before this kind of work starts. Nothing starts until you answer: start it now, or hold it.\n<<END UNTRUSTED>>',
      });
      const { mock, errors } = await setup(page, { requests: [], asks: [start], answerReply: { ask_id: A1, receipt_id: "e1b7c3d4-2f58-4a09-8c6b-7d3e9f1a2b45", answered_option: choice } });
      await open(page);
      await expect(t(page, "ny-title")).toHaveText("Starting a small piece of work");
      await press(t(page, `ny-choice-${A1}-${choice}`));
      await expect(t(page, "ny-live")).toHaveText(said);
      await expect(t(page, "ny-state")).toHaveCount(0); // not a feed: no kept row
      await expect(t(page, "ny-row")).toHaveCount(0);
      expect(mock.answers.map((x) => x.body)).toEqual([{ choice }]);
      await clean(page, errors);
    });
  }

  test("Deny sends choice deny", async ({ page }) => {
    const { mock } = await setup(page, { requests: [], asks: [ask()], answerReply: { ask_id: A1, receipt_id: "e1b7c3d4-2f58-4a09-8c6b-7d3e9f1a2b45", answered_option: "deny" } });
    await open(page);
    await press(t(page, `ny-choice-${A1}-deny`));
    await expect(t(page, "ny-live")).toHaveText("Answered: Deny.");
    expect(mock.answers.map((a) => a.body)).toEqual([{ choice: "deny" }]);
  });

  test("a member's refused answer says so in words, keeps the ask open and focus on the same button", async ({ page }) => {
    const { errors } = await setup(page, { requests: [], asks: [ask()], answerReply: 403 });
    await open(page);
    await press(t(page, `ny-choice-${A1}-leave_it`));
    await expect(t(page, "ny-action-error")).toHaveText("Only owners and admins can do this.");
    await expect(t(page, "ny-row")).toHaveAttribute("data-state", "open");
    expect(await focusedTestId(page)).toBe(`ny-choice-${A1}-leave_it`);
    await clean(page, errors);
  });

  for (const [how, press_] of [
    ["a held Enter", "held"],
    ["the second click of a double click", "double"],
  ] as const) {
    test(`a refused raise that comes back as "keep": ${how} under way answers nothing, and focus leaves the relabelled button`, async ({ page }) => {
      const raise = (label: string) => ask({ decision_type: "spend_past_envelope", label: "Spending past an item's budget", proposed: "raise_limit", options: [{ id: "raise_limit", label }] });
      const { mock, errors } = await setup(page, { requests: [], asks: [raise("Raise the limit to $0.70")], answerReply: 409, answerCode: "raise_conflict" });
      await open(page);
      const button = t(page, `ny-choice-${A1}-raise_limit`);
      await expect(button).toHaveText("Raise the limit to $0.70");
      mock.asks = [raise("Keep the $1.00 limit and continue")]; // someone raised it meanwhile
      if (press_ === "held") {
        await button.focus();
        await page.keyboard.down("Enter");
        await expect(button).toHaveText("Keep the $1.00 limit and continue");
        expect(await focusedTestId(page)).toBe("ny-title");
        for (let n = 0; n < 5; n++) await page.keyboard.down("Enter");
        await page.keyboard.up("Enter");
        await page.keyboard.press("Space");
      } else {
        await button.click();
        await expect(button).toHaveText("Keep the $1.00 limit and continue");
        await button.scrollIntoViewIfNeeded();
        const box = (await button.boundingBox())!; // where the relabelled button is now
        const at = [box.x + box.width / 2, box.y + box.height / 2] as const;
        expect(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest("[data-testid]")?.getAttribute("data-testid"), at)).toBe(`ny-choice-${A1}-raise_limit`);
        await page.mouse.move(...at);
        await page.mouse.down({ clickCount: 2 });
        await page.mouse.up({ clickCount: 2 });
      }
      await page.waitForTimeout(500); // long enough for a second answer to have been sent
      expect(mock.answers.map((a) => a.body)).toEqual([{ choice: "raise_limit" }]);
      await clean(page, errors);
    });
  }

  test("a held Enter on Replace asks the second question and does not answer it", async ({ page }) => {
    const { mock, errors } = await setup(page, { requests: [request({ kind: "branch_pushed_by_person" })] });
    await open(page);
    await t(page, `ny-replace-${R1}`).focus();
    await page.keyboard.down("Enter");
    await expect(t(page, `ny-replace-yes-${R1}`)).toBeFocused();
    for (let n = 0; n < 5; n++) await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    await expect(t(page, "ny-confirm")).toBeVisible();
    expect(mock.branchPosts).toEqual([]);
    await clean(page, errors);
  });

  test("an ask someone else already answered shows a fixed sentence and the list is read again", async ({ page }) => {
    const { mock, errors } = await setup(page, { requests: [], asks: [ask()], answerReply: 409 });
    await open(page);
    mock.asks = []; // the other window's answer
    await press(t(page, `ny-choice-${A1}-bump_now`));
    await expect(t(page, "ny-action-error")).toHaveText("That was already answered.");
    await expect(t(page, "ny-empty")).toHaveText("Nothing needs you right now.");
    await clean(page, errors);
  });

  test("an item that stopped on its own shows what stopped and the card's button, and axe is clean under every theme", async ({ page }) => {
    const row = { work_item_id: "7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f", title: "Use the shared pushing-roles list", stage: "pr_opened", code: "stopped", why: "A reviewer couldn't start (runner daily limit), so the review stopped before it could finish.", action_label: "Approve and review", can_act: true, since: "2026-10-25T16:12:26.000Z" };
    const { errors } = await setup(page, { requests: [], stalled: [row] });
    await open(page);
    await expect(page.locator(`${WIN} h2`)).toHaveText("Needs you (1)");
    await expect(t(page, "ny-title")).toHaveText("Use the shared pushing-roles list");
    await expect(t(page, "ny-reason")).toContainText("runner daily limit");
    const button = t(page, `ny-unstick-stalled-${row.work_item_id}`);
    await expect(button).toHaveText("Approve and review");
    for (const theme of THEMES) {
      await applyTheme(page, theme);
      expect(await axeSeriousOrCritical(page), theme).toEqual([]);
    }
    await clean(page, errors);
  });

  test("D#749: a repository whose checking sign-in needs renewing shows its name, the cloud's sentence and the one command as text; axe is clean; a failed read leaves the other rows", async ({ page }) => {
    const row = { repo_id: "6d1f3a52-8c47-4b0e-9a35-2e7b1c4d8f60", repo: "example-org/example-repo", kind: "expired", command: "fx-runner verify-login --base-url https://staging.example.test/", since: null };
    const { errors, mock } = await setup(page, { requests: [request()], signIns: [row] });
    await open(page);
    await expect(page.locator(`${WIN} h2`)).toHaveText("Needs you (2)");
    const signin = page.locator(`${WIN} [data-kind="signin"]`);
    await expect(signin.locator('[data-testid="ny-title"]')).toHaveText("example-org/example-repo");
    await expect(signin.locator('[data-testid="ny-sentence"]')).toContainText("saved sign-in on the runner has ended");
    await expect(signin.locator('[data-testid="ny-command"]')).toHaveText("fx-runner verify-login --base-url https://staging.example.test/");
    await expect(signin.locator("button, a")).toHaveCount(0);
    for (const theme of THEMES) {
      await applyTheme(page, theme);
      expect(await axeSeriousOrCritical(page), theme).toEqual([]);
    }
    await clean(page, errors);
    mock.fail = ["verify-sign-in"];
    await page.evaluate(() => (window as unknown as { FULCWM: { close: (id: string) => void } }).FULCWM.close("needs-you"));
    await expect(page.locator(WIN)).toHaveCount(0);
    await open(page);
    await expect(page.locator(`${WIN} h2`)).toHaveText("Needs you (1)");
    await expect(page.locator(`${WIN} [data-kind="signin"]`)).toHaveCount(0);
  });

  test("axe finds nothing serious or critical on an open and an answered ask, under every theme", async ({ page }) => {
    await setup(page, { requests: [], asks: [ask({ state: "overdue" })] });
    await open(page);
    for (const theme of THEMES) {
      await applyTheme(page, theme);
      expect(await axeSeriousOrCritical(page), theme).toEqual([]);
    }
    await press(t(page, `ny-choice-${A1}-deny`));
    await expect(t(page, "ny-empty")).toBeVisible();
    expect(await axeSeriousOrCritical(page)).toEqual([]);
  });

  test("the keyboard reaches every control in reading order, and Enter presses it", async ({ page }) => {
    const { mock } = await setup(page);
    await open(page);
    await t(page, "ny-link").focus();
    await page.keyboard.press("Tab");
    expect(await focusedTestId(page)).toBe("ny-done-" + R1);
    await page.keyboard.press("Tab");
    expect(await focusedTestId(page)).toBe("ny-withdraw-" + R1);
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Enter");
    await expect(t(page, "ny-state")).toHaveText("Done");
    expect(mock.posts).toHaveLength(1);
  });

  test("the buttons are at least 44 px tall at every width, and on a narrow window the page does not scroll sideways", async ({ page }) => {
    await setup(page);
    await open(page);
    const wide = await page.evaluate((sel) => (document.querySelector(`${sel} .ny-btn`) as HTMLElement).getBoundingClientRect().height, `${WIN} .ny-app`);
    expect(wide).toBeGreaterThanOrEqual(43.5); // the phone window is drawn at a scale just under 1
    await page.setViewportSize({ width: 360, height: 700 });
    const m = await page.evaluate((sel) => {
      const app = document.querySelector(sel) as HTMLElement;
      const b = document.querySelector(`${sel} .ny-btn`) as HTMLElement;
      return { over: app.scrollWidth > app.clientWidth, h: b.getBoundingClientRect().height, w: app.clientWidth };
    }, `${WIN} .ny-app`);
    expect(m.over).toBe(false);
    expect(m.h).toBeGreaterThanOrEqual(43.5);
  });

  // ── D#37 WS-F1d (C47) ─────────────────────────────────────────────────────────────────────────────────────────────
  const stalledRow = { work_item_id: "7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f", title: "Stalled item", stage: "pr_opened", code: "stopped", why: "A reviewer couldn't start.", action_label: "Approve and review", can_act: true, since: "2026-10-25T16:12:26.000Z" };
  const countIs = (page: Page, n: number) => expect(page.locator(`${WIN} h2`)).toHaveText(`Needs you (${n})`);
  const closeWin = (page: Page) => page.evaluate(() => (window as unknown as { FULCWM: { close: (id: string) => void } }).FULCWM.close("needs-you")).then(() => expect(page.locator(WIN)).toHaveCount(0));
  const frame = (type: string) => `id: c-${Math.random().toString(36).slice(2)}\nevent: ${type}\ndata: ${JSON.stringify({ id: "e1", type, created_at: "2026-10-26T00:00:00.000Z", data: {} })}\n\n`;

  test("A1/A2: an ask says when to answer by, and what happens if nobody does", async ({ page }) => {
    const { errors } = await setup(page, { requests: [], asks: [ask({ timeout_outcome: "proceed_recommended" }), ask({ id: "a-2", work_item_id: WI2, state: "overdue", timeout_outcome: "stop_and_flag" })] });
    await open(page);
    const rows = t(page, "ny-row");
    await expect(rows.nth(0).locator('[data-testid="ny-due"]')).toHaveText(/^Was due \S/); // overdue first
    await expect(rows.nth(0).locator('[data-testid="ny-timeout"]')).toHaveText("The work is paused until someone answers.");
    await expect(rows.nth(1).locator('[data-testid="ny-due"]')).toHaveText(/^Answer by \S/);
    await expect(rows.nth(1).locator('[data-testid="ny-timeout"]')).toHaveText("If nobody answers in time, the agent goes ahead with: Update the dependency now.");
    await clean(page, errors);
  });

  test("A3/E7: a member sees the waiting sentence and no buttons, and so does a failed me read; nothing can be sent", async ({ page }) => {
    const { mock, errors } = await setup(page, { requests: [], asks: [ask()], admin: false });
    await open(page);
    await expect(t(page, "ny-waiting")).toHaveText("Waiting for an owner or admin to answer.");
    await expect(t(page, "ny-row").locator('button:not([data-act="open"])')).toHaveCount(0);
    await closeWin(page);
    mock.admin = true;
    mock.me = "fail";
    await open(page);
    await countIs(page, 1); // the list still loads
    await expect(t(page, "ny-waiting")).toBeVisible();
    await expect(t(page, "ny-row").locator('button:not([data-act="open"])')).toHaveCount(0);
    await expect(t(page, "ny-error")).toHaveCount(0);
    expect(mock.answers).toEqual([]);
    await clean(page, errors);
  });

  // D#7 DW-R7: a run on a member's plan is answered by that person alone. The click is the answer; the row leaves and nothing more is asked.
  const PLAN_ASK = { decision_type: "runner_run_on_member_plan", label: "Running work on a team member's own plan", options: [{ id: "approve", label: "Yes, use my plan for this run" }, { id: "decline", label: "No, not on my plan" }], proposed: "approve", timeout_outcome: "stop_and_flag", rationale: "<<UNTRUSTED EXTERNAL CONTENT>>\nA run in acme/app is waiting to use Priya Raman's Claude plan. It runs on that plan only with Priya Raman's go-ahead. If nobody answers here in time, the run is not started on that plan until Priya Raman answers.\n<<END UNTRUSTED>>" };
  test("DW-R7: the plan holder sees the ask with the repo and their name, answers once, and the row leaves with the answer said", async ({ page }) => {
    const { mock, errors } = await setup(page, { requests: [], asks: [ask({ ...PLAN_ASK, plan_holder: { name: "Priya Raman", is_you: true } })], answerReply: { ask_id: A1, receipt_id: "e1b7c3d4-2f58-4a09-8c6b-7d3e9f1a2b45", answered_option: "approve" } });
    await open(page);
    await expect(t(page, "ny-title")).toHaveText("Running work on a team member's own plan");
    await expect(t(page, "ny-reason")).toHaveText("A run in acme/app is waiting to use Priya Raman's Claude plan. It runs on that plan only with Priya Raman's go-ahead. If nobody answers here in time, the run is not started on that plan until Priya Raman answers.");
    await expect(t(page, "ny-timeout")).toHaveText("If nobody answers in time, this run is not started on that plan.");
    await expect(t(page, "ny-waiting")).toHaveCount(0);
    await t(page, `ny-choice-${A1}-approve`).click();
    await expect(t(page, "ny-live")).toHaveText("Answered: Yes, use my plan for this run.");
    expect(mock.answers).toEqual([{ path: `/api/v1/decision-asks/${A1}/answer`, body: { choice: "approve" } }]);
    await expect(t(page, "ny-row")).toHaveCount(0);
    await clean(page, errors);
  });

  test("DW-R7: another owner or admin sees whose answer it waits for, no buttons, and nothing can be sent", async ({ page }) => {
    const { mock, errors } = await setup(page, { requests: [], asks: [ask({ ...PLAN_ASK, plan_holder: { name: "Priya Raman", is_you: false } })], admin: true });
    await open(page);
    await expect(t(page, "ny-waiting")).toHaveText("Waiting for Priya Raman to answer. It is their Claude plan, so only they can say yes or no.");
    await expect(t(page, "ny-row").locator('button:not([data-act="open"])')).toHaveCount(0);
    expect(mock.answers).toEqual([]);
    await clean(page, errors);
  });

  // D#7 DW-R7 follow-up: a yes the holder's runners cannot act on is refused with a sentence that names the next step; the ask stays and can still be declined.
  const GONE = "You have no live runner on your plan that lists this repository (it may have been removed, or never set up), so this run can't start on your plan. Add the repository to a runner on your plan, or set one up, then say yes again. Nothing was started.";
  for (const width of [1280, 360]) {
    test(`DW-R7: a yes with no runner listing the repository says what to do next, keeps the ask open and answerable, at ${width} px`, async ({ page }) => {
      const { mock, errors } = await setup(page, { requests: [], asks: [ask({ ...PLAN_ASK, plan_holder: { name: "Priya Raman", is_you: true } })], answerReply: 409, answerCode: "runner_gone" });
      await open(page);
      await page.setViewportSize({ width, height: 700 });
      await press(t(page, `ny-choice-${A1}-approve`));
      await expect(t(page, "ny-action-error")).toHaveText(GONE);
      await expect(t(page, "ny-row")).toHaveAttribute("data-state", "open");
      await expect(t(page, `ny-choice-${A1}-decline`)).toBeEnabled();
      expect(await focusedTestId(page)).toBe(`ny-choice-${A1}-approve`);
      const m = await page.evaluate((sel) => {
        const app = document.querySelector(sel) as HTMLElement;
        const e = document.querySelector('[data-testid="ny-action-error"]') as HTMLElement;
        return { over: app.scrollWidth > app.clientWidth, w: e.getBoundingClientRect().width, aw: app.clientWidth };
      }, `${WIN} .ny-app`);
      expect(m.over).toBe(false);
      expect(m.w).toBeLessThanOrEqual(m.aw);
      expect(mock.answers).toHaveLength(1);
      await clean(page, errors);
    });
  }

  // D#7 DW-R7 follow-up: the run behind the ask moved on (started another way, failed, or removed) between the page loading and the click. The sentence shows, the list is read again and the row leaves; it runs on all three projects, so it is checked at phone, tablet and desktop widths.
  test("DW-R7: a yes for a run that has moved on says so, reads the list again, the row leaves, and nothing scrolls sideways", async ({ page }) => {
    const { mock, errors } = await setup(page, { requests: [], asks: [ask({ ...PLAN_ASK, plan_holder: { name: "Priya Raman", is_you: true } })], answerReply: 409, answerCode: "run_moved_on" });
    await open(page);
    await expect(t(page, "ny-row")).toHaveCount(1);
    mock.asks = []; // the server withdrew the ask when the run moved on
    await press(t(page, `ny-choice-${A1}-approve`));
    await expect(t(page, "ny-action-error")).toHaveText("That run has already moved on, so there is nothing to answer.");
    await expect(t(page, "ny-empty")).toHaveText("Nothing needs you right now.");
    await expect(t(page, "ny-row")).toHaveCount(0);
    const m = await page.evaluate((sel) => {
      const app = document.querySelector(sel) as HTMLElement;
      const e = document.querySelector('[data-testid="ny-action-error"]') as HTMLElement | null;
      return { over: app.scrollWidth > app.clientWidth, doc: document.documentElement.scrollWidth > document.documentElement.clientWidth, w: e ? e.getBoundingClientRect().width : 0, aw: app.clientWidth };
    }, `${WIN} .ny-app`);
    expect(m.over).toBe(false);
    expect(m.doc).toBe(false);
    expect(m.w).toBeLessThanOrEqual(m.aw);
    expect(mock.answers).toHaveLength(1);
    await clean(page, errors);
  });

  test("E6: a network error then a second press resends the same Idempotency-Key, and the replayed answer removes the row and names the response's option", async ({ page }) => {
    const { mock, errors } = await setup(page, { requests: [], asks: [ask()], dropAnswers: 1, answerReply: { ask_id: A1, receipt_id: "e1b7c3d4-2f58-4a09-8c6b-7d3e9f1a2b45", answered_option: "leave_it" } });
    await open(page);
    await press(t(page, `ny-choice-${A1}-bump_now`));
    await expect(t(page, "ny-action-error")).toHaveText("That didn't go through. Try again.");
    await press(t(page, `ny-choice-${A1}-bump_now`));
    await expect(t(page, "ny-live")).toHaveText("Answered: Leave it as it is.");
    await expect(t(page, "ny-row")).toHaveCount(0);
    expect(mock.keys).toHaveLength(2);
    expect(mock.keys[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(mock.keys[1]).toBe(mock.keys[0]);
    await clean(page, errors);
  });

  test("B3/E2: a needs_human item the stalled list does not carry has the fixed sentence and one Open button, and Open selects its card in Pipeline", async ({ page }) => {
    const { errors } = await setup(page, { requests: [], items: [needsItem({ id: WI1, title: "Add a dark mode toggle" })] });
    await open(page);
    await countIs(page, 1);
    await expect(t(page, "ny-sentence")).toHaveText("This item needs a person. Open its card to see why and choose what happens next.");
    await expect(t(page, "ny-row").locator("button")).toHaveCount(1);
    await press(t(page, `ny-open-person-${WI1}`));
    await expect(page.locator(`#windows-container .fulc-window[data-app-id="pipeline"] [data-testid="pl-card"][data-id="${WI1}"]`)).toBeVisible();
    await expect(page.locator(`#windows-container .fulc-window[data-app-id="pipeline"] [data-testid="pl-detail"]`)).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("B4/E3: every kind at once comes in the fixed order, and an item with an ask and a needs_human flag shows once, as the ask", async ({ page }) => {
    const { errors } = await setup(page, {
      requests: [request()], asks: [ask({ work_item_id: WI1 })], merges: [merge()], stalled: [stalledRow],
      items: [needsItem({ id: WI1, title: "Same item as the ask" }), needsItem(), needsItem({ id: stalledRow.work_item_id, title: "Same item as the stalled row" })],
    });
    await open(page);
    await countIs(page, 5);
    await expect(t(page, "ny-row")).toHaveCount(5);
    const kinds = await t(page, "ny-row").evaluateAll((els) => els.map((e) => e.getAttribute("data-kind")));
    expect(kinds).toEqual(["ask", "person", "stalled", "merge", "setup"]);
    await expect(t(page, "ny-title").first()).toHaveText("Patch-level dependency updates");
    await expect(page.locator(`${WIN} [data-id="person-${WI1}"]`)).toHaveCount(0);
    await clean(page, errors);
  });

  test("E4: five full pages of needs_human items say more items need a person", async ({ page }) => {
    const items = [1, 2, 3, 4, 5].map((n) => needsItem({ id: `55555555-5555-4555-8555-55555555550${n}`, title: `Item ${n}` }));
    const { errors } = await setup(page, { requests: [], items, itemsMore: true });
    await open(page);
    await countIs(page, 5);
    await expect(t(page, "ny-more-items")).toHaveText("More items need a person than this list shows.");
    await clean(page, errors);
  });

  test("E5: any one of the five reads failing on first load is the error sentence with no rows", async ({ page }) => {
    const { mock } = await setup(page, { requests: [request()], asks: [ask()] });
    for (const path of ["setup-requests", "decision-asks", "merge-ready", "stalled-items", "work-items"]) {
      mock.fail = [path];
      await open(page);
      await expect(t(page, "ny-error")).toHaveText("Needs you isn't available right now.");
      await expect(t(page, "ny-row")).toHaveCount(0);
      await closeWin(page);
    }
  });

  test("E8: a needs_human item and an ask with hostile text render as inert text", async ({ page }) => {
    const { errors } = await setup(page, { requests: [], asks: [ask({ rationale: HOSTILE })], items: [needsItem({ title: HOSTILE })] });
    await open(page);
    await countIs(page, 2);
    await expect(t(page, "ny-title").nth(1)).toHaveText(HOSTILE);
    await expect(t(page, "ny-row").locator("img, script, a, b, strong, em, iframe, svg")).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
    expect(errors).toEqual([]);
  });

  test("two asks of one kind name their items; a title with markup is inert text; Open item selects its card in Pipeline", async ({ page }) => {
    const { errors } = await setup(page, {
      requests: [], asks: [ask({ work_item_id: WI1, item: { repository: "acme/widgets", number: 214, title: HOSTILE } }), ask({ id: "a-2", work_item_id: WI2, item: { title: "Second item" } })],
      items: [needsItem({ id: WI1, title: "Add a dark mode toggle" })],
    });
    await open(page);
    await expect(t(page, "ny-item")).toHaveText([`acme/widgets #214: ${HOSTILE}`, "Second item"]);
    await expect(t(page, "ny-row").locator("img, script, a, b, strong, em, iframe, svg")).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
    await press(t(page, `ny-open-${A1}`));
    await expect(page.locator(`#windows-container .fulc-window[data-app-id="pipeline"] [data-testid="pl-card"][data-id="${WI1}"]`)).toBeVisible();
    await expect(page.locator(`#windows-container .fulc-window[data-app-id="pipeline"] [data-testid="pl-detail"]`)).toBeVisible();
    expect(errors).toEqual([]);
  });

  // Three events to a page: the live client backs off after each short stream, so a longer run would wait out its own backoff.
  for (const events of [["decision.ask_answered", "decision.ask_overdue", "work_item.needs_human"], ["work_item.stage_changed", "work_item.closed", "pr.opened"]]) {
    test(`C1: ${events.join(", ")} each refresh the list within 5 s, without a reload`, async ({ page }) => {
      const { mock } = await setup(page, { requests: [], streaming: true });
      await open(page);
      await countIs(page, 0);
      for (const [i, type] of events.entries()) {
        mock.asks = Array.from({ length: i + 1 }, (_, n) => ask({ id: `a-${n}`, work_item_id: `55555555-5555-4555-8555-55555555${String(n).padStart(4, "0")}`, label: `Decision ${n}` }));
        mock.streamFrame = frame(type);
        await expect.poll(async () => { if (mock.streamFrame !== null) await page.evaluate(() => window.dispatchEvent(new Event("pointerdown"))); return mock.streamFrame; }, { timeout: 30_000 }).toBeNull();
        await expect(page.locator(`${WIN} h2`)).toHaveText(`Needs you (${i + 1})`, { timeout: 5000 });
      }
    });
  }
  // ── D#598 P1g-3a: Keep, Replace with its second confirmation, Withdraw and the managed line ─────────────────────────────────────────────────────────────
  test("P1g-3a: a branch someone pushed to shows the head, and Replace asks a second time before anything is sent; Cancel sends nothing and returns focus", async ({ page }) => {
    const { mock, errors } = await setup(page, { requests: [pushed()] });
    await open(page);
    await expect(t(page, "ny-head")).toHaveText("The branch is now at a1b2c3d4e5f6.");
    await expect(t(page, "ny-keep-" + R2)).toBeVisible();
    await expect(t(page, "ny-replace-" + R2)).toBeVisible();
    await expect(t(page, "ny-withdraw-" + R2)).toBeVisible();
    await expect(page.locator(`${WIN} [data-act="done"]`)).toHaveCount(0);
    await press(t(page, "ny-replace-" + R2));
    await expect(t(page, "ny-confirm")).toContainText("a1b2c3d4e5f6");
    expect(mock.branchPosts).toEqual([]);
    await expect(t(page, "ny-replace-yes-" + R2)).toBeFocused();
    await press(t(page, "ny-replace-cancel-" + R2));
    await expect(t(page, "ny-confirm")).toHaveCount(0);
    await expect(t(page, "ny-replace-" + R2)).toBeFocused();
    expect(mock.branchPosts).toEqual([]);
    await clean(page, errors);
  });

  test("P1g-3a: the second confirmation sends the head that was on screen once, closes the request, and says what happens next", async ({ page }) => {
    const { mock, errors } = await setup(page, { requests: [pushed()] });
    await open(page);
    await press(t(page, "ny-replace-" + R2));
    await press(t(page, "ny-replace-yes-" + R2));
    await expect(t(page, "ny-sentence")).toHaveText(WAITING);
    expect(mock.branchPosts).toEqual([{ path: `/api/v1/setup-requests/${R2}/replace`, body: { shown_head: HEAD_A, confirm: true } }]);
    await expect(t(page, "ny-live")).toHaveText(WAITING);
    // The one control left takes the choice back, and focus is on it.
    await expect(t(page, "ny-keep-" + R2)).toBeFocused();
    await expect(page.locator(`${WIN} [data-act="replace"]`)).toHaveCount(0);
    await clean(page, errors);
  });

  test("P1g-3a: after Replace the waiting line outlives a fresh window; Keep from it shows the managed line with its undo and focus lands on the undo", async ({ page }) => {
    const { mock, errors } = await setup(page, { requests: [pushed()] });
    await open(page);
    await press(t(page, "ny-replace-" + R2));
    await press(t(page, "ny-replace-yes-" + R2));
    await closeWin(page);
    await open(page);
    await expect(t(page, "ny-sentence")).toHaveText(WAITING);
    await press(t(page, "ny-keep-" + R2));
    await expect(t(page, "ny-sentence")).toHaveText("Public branch managed by a person");
    await expect(t(page, "ny-release-" + R2)).toBeFocused();
    expect(mock.branchPosts.map((b) => b.path)).toEqual([`/api/v1/setup-requests/${R2}/replace`, `/api/v1/setup-requests/${R2}/keep`]);
    await clean(page, errors);
  });

  test("P1g-3a: an answer refused because the request was answered another way meanwhile is said in words, never shown as done", async ({ page }) => {
    const { mock, errors } = await setup(page, { requests: [pushed()] });
    await open(page);
    mock.answeredElsewhere = true;
    await press(t(page, "ny-replace-" + R2));
    await press(t(page, "ny-replace-yes-" + R2));
    await expect(t(page, "ny-action-error")).toHaveText("That request was already answered another way, so your choice was not applied. The list now shows what is current.");
    await expect(t(page, "ny-live")).toHaveText("");
    await expect(page.locator(`${WIN} [data-testid="ny-state"]`)).toHaveCount(0);
    await clean(page, errors);
  });

  test("P1g-3a: the branch moving while the question is open withdraws the question and shows the new head; a stale head sent anyway is refused in words", async ({ page }) => {
    const { mock, errors } = await setup(page, { requests: [pushed()] });
    await open(page);
    await press(t(page, "ny-replace-" + R2));
    await expect(t(page, "ny-confirm")).toBeVisible();
    mock.branchHead = HEAD_B;
    // A stale confirmation reaching the cloud is the 409: the sentence, the new head, no replace.
    await press(t(page, "ny-replace-yes-" + R2));
    await expect(t(page, "ny-action-error")).toHaveText("The branch moved again, so nothing was replaced. The new head is shown; check it and choose again.");
    await expect(t(page, "ny-head")).toHaveText("The branch is now at b2c3d4e5f607.");
    await expect(t(page, "ny-confirm")).toHaveCount(0);
    expect(mock.branchPosts).toHaveLength(1);
    await clean(page, errors);
  });

  test("P1g-3a: Keep shows the managed line with its undo; the undo clears it and the row leaves; both are one request each", async ({ page }) => {
    const { mock, errors } = await setup(page, { requests: [pushed()] });
    await open(page);
    await press(t(page, "ny-keep-" + R2));
    await expect(t(page, "ny-sentence")).toHaveText("Public branch managed by a person");
    await expect(t(page, "ny-release-" + R2)).toBeVisible();
    expect(mock.branchPosts).toEqual([{ path: `/api/v1/setup-requests/${R2}/keep`, body: null }]);
    // A fresh window still lists the managed line, so the undo is not lost with the window.
    await closeWin(page);
    await open(page);
    await expect(t(page, "ny-sentence")).toHaveText("Public branch managed by a person");
    await press(t(page, "ny-release-" + R2));
    await expect(t(page, "ny-live")).toHaveText("The cloud can update this branch again.");
    await expect(t(page, "ny-row")).toHaveCount(0);
    expect(mock.branchPosts.map((b) => b.path)).toEqual([`/api/v1/setup-requests/${R2}/keep`, "/api/v1/work-items/9d2c7b1e-5f3a-4e8b-8a6d-1c2b3a4d5e66/public-branch/release"]);
    await clean(page, errors);
  });

  test("P1g-3a: Keep on a pull request that is no longer open says nothing is marked, and offers no undo", async ({ page }) => {
    const { errors } = await setup(page, { requests: [pushed()], keepManaged: false });
    await open(page);
    await press(t(page, "ny-keep-" + R2));
    await expect(t(page, "ny-sentence")).toHaveText("Done. The pull request is no longer open on this branch, so nothing is marked as managed.");
    await expect(page.locator(`${WIN} [data-act="release"]`)).toHaveCount(0);
    await clean(page, errors);
  });

  test("P1g-3a: axe finds nothing serious or critical on the choices, the second question and the managed line, under every theme", async ({ page }) => {
    await setup(page, { requests: [pushed()] });
    await open(page);
    for (const theme of THEMES) {
      await applyTheme(page, theme);
      expect(await axeSeriousOrCritical(page), `${theme}: choices`).toEqual([]);
    }
    await press(t(page, "ny-replace-" + R2));
    for (const theme of THEMES) {
      await applyTheme(page, theme);
      expect(await axeSeriousOrCritical(page), `${theme}: second question`).toEqual([]);
    }
    await press(t(page, "ny-replace-yes-" + R2));
    for (const theme of THEMES) {
      await applyTheme(page, theme);
      expect(await axeSeriousOrCritical(page), `${theme}: waiting line`).toEqual([]);
    }
    await press(t(page, "ny-keep-" + R2));
    for (const theme of THEMES) {
      await applyTheme(page, theme);
      expect(await axeSeriousOrCritical(page), `${theme}: managed line`).toEqual([]);
    }
  });

  test("P1g-3a: a Keep that lost to an update already running says so in the cloud's words, under every state and theme, with the undo still offered, no sideways scrolling, and focus on the undo", async ({ page }) => {
    // The row as the list loads it later (managed, lost): its own words, and the undo.
    const { errors } = await setup(page, { requests: [pushed({ state: "done", resolution: "marked_done", branch_managed: true, reason: LOST_REASON, status_sentence: LOST_SENTENCE })] });
    await open(page);
    await expect(t(page, "ny-sentence")).toHaveText(LOST_SENTENCE);
    await expect(t(page, "ny-reason")).toHaveText(LOST_REASON);
    await expect(t(page, "ny-release-" + R2)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    for (const theme of THEMES) {
      await applyTheme(page, theme);
      expect(await axeSeriousOrCritical(page), `${theme}: loaded`).toEqual([]);
    }
    await clean(page, errors);
  });

  test("P1g-3a: pressing Keep on a request whose update was already running shows the lost-Keep words at once, and focus lands on the undo", async ({ page }) => {
    const { errors } = await setup(page, { requests: [pushed()], keepLost: true });
    await open(page);
    await press(t(page, "ny-keep-" + R2));
    await expect(t(page, "ny-sentence")).toHaveText(LOST_SENTENCE);
    await expect(t(page, "ny-reason")).toHaveText(LOST_REASON);
    await expect(t(page, "ny-release-" + R2)).toBeFocused();
    await expect(t(page, "ny-live")).toHaveText(LOST_SENTENCE);
    for (const theme of THEMES) {
      await applyTheme(page, theme);
      expect(await axeSeriousOrCritical(page), `${theme}: after Keep`).toEqual([]);
    }
    await clean(page, errors);
  });
});
