// apps/workspace/e2e/team-console-preflight.spec.ts
//
// The Team app's Console tab lists the repository settings check for the repo it shows, on the built dist at desktop, the cloud's preflight route answered by page.route(). The read of the
// answer is in test/team-console-preflight.test.mjs; this covers the button, the rows (word, sentence, link), Check again after a fix, a failed ask, that nothing is asked until the button
// is pressed, a repo change dropping the answer, hostile text drawn inert, and axe.
import { test, expect, type Page, type Route } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { waitForDesktop } from "./helpers/boot";
import { HOSTILE, REPO_A, makeFixtures } from "../test/fixtures/team/fixtures.mjs";

test.beforeEach(async ({}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop-only spec");
});

const BASE = "/api/v1/engine";
const WIN = `#windows-container .fulc-window[data-app-id="team"]`;
const t = (page: Page, id: string) => page.locator(`${WIN} [data-testid="${id}"]`);
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const GH = "https://github.com/acme-labs/widgets/settings";
const check = (id: string, status: string, message: string, link = GH) => ({ id, status, message, link });
const failing = () => ({
  checks: [
    check("squash_merge", "fix", 'Squash merging is turned off. The engine merges its pull requests with a squash merge, so turn on "Allow squash merging" in the repository settings.'),
    check("discussions", "ok", "Discussions are turned on."),
    check("branch_rulesets", "fix", "A rule on main requires approving reviews. The engine merges its own reviewed pull requests, so this stops it. Turn off required approving reviews and required status checks for the default branch. If you let the engine's identity bypass the rule instead, we can't see bypass settings, so this check keeps showing even after you add it; you can ignore it once you have.", GH + "/rules"),
    check("classic_protection", "unknown", "We couldn't check classic branch protection on main: GitHub only shows it to a repository admin. Open the branches page to confirm.", GH + "/branches"),
  ],
});
const passing = () => ({ checks: [check("squash_merge", "ok", "Squash merging is allowed."), check("discussions", "ok", "Discussions are turned on."), check("branch_rulesets", "ok", "No rule on main requires approving reviews or named status checks."), check("classic_protection", "ok", "main has no classic branch protection rule.")] });

/** Opens the Team app on mocked engine reads and the preflight route; `mock.answer` is what the next POST answers (a status and a body). */
async function setup(page: Page) {
  const F = makeFixtures(Date.now());
  const mock = { answer: { status: 200, body: failing() as unknown }, posts: [] as string[], timelineReads: 0 };
  await page.addInitScript(() => {
    const real = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const u = new URL(typeof input === "string" ? input : input instanceof Request ? input.url : String(input), location.href);
      if (u.pathname !== "/api/v1/events" || u.searchParams.has("watch")) return real(input, init);
      const body = new ReadableStream<Uint8Array>({ start(c) { init?.signal?.addEventListener("abort", () => { try { c.error(new DOMException("aborted", "AbortError")); } catch { /* closed */ } }); } });
      return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }));
    };
  });
  await page.route((u) => u.pathname === "/api/v1/events" && u.searchParams.has("watch"), () => new Promise<void>(() => {}));
  await page.route((u) => u.pathname.startsWith("/api/v1/repos/") && u.pathname.includes("/decision-settings"), (r) => json(r, F.dials()));
  await page.route((u) => u.pathname === "/api/runners", (r) => json(r, F.fleet([F.runner()])));
  await page.route((u) => u.pathname.startsWith("/api/v1/repos/") && u.pathname.endsWith("/preflight"), (route) => {
    mock.posts.push(`${route.request().method()} ${new URL(route.request().url()).pathname}`);
    return json(route, mock.answer.body, mock.answer.status);
  });
  await page.route((u) => u.pathname.startsWith("/api/v1/") && !u.pathname.startsWith(BASE) && u.pathname !== "/api/v1/events" && !u.pathname.endsWith("/preflight"), (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p === "/api/v1/setup-requests") return json(route, { requests: [], truncated: false });
    if (p === "/api/v1/merge-ready" || p === "/api/v1/stalled-items") return json(route, { items: [], not_shown: 0 });
    if (p === "/api/v1/verify-sign-in") return json(route, { items: [] });
    if (p === "/api/v1/decision-asks" || p === "/api/v1/work-items") return json(route, { data: [], next_cursor: null });
    return route.fallback();
  });
  await page.route((u) => u.pathname.startsWith(BASE), (route) => {
    const p = new URL(route.request().url()).pathname;
    const fresh = { next_cursor: null, as_of: new Date().toISOString(), heard_age_s: 20, source_ages_s: { team_log: 60 }, gaps: [], missing_events: 0 };
    if (p.endsWith("/timeline")) { mock.timelineReads += 1; return json(route, F.timeline()); }
    if (p.endsWith("/asks")) return json(route, { items: [], ...fresh });
    const panels: Obj = { agents: F.envelope([F.agent()]), lanes: F.envelope([F.lane()]), gates: F.envelope([]), log: F.envelope([F.logLine()]), stats: F.stats(), usage: F.usage(), plan: F.plan(), commands: { commands: [] } };
    const body = p === `${BASE}/settings` ? F.settings() : p === `${BASE}/repos` ? { items: [F.repo(), F.repo({ repo_id: "6f1c2f5e-3d8f-4f43-8d6e-8f2f6a9b1c33", full_name: "acme-labs/site" })] } : panels[p.split("/").pop()!];
    return body ? json(route, body) : route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: { code: "not_found", message: "x", request_id: "r" } }) });
  });
  await page.goto("/");
  await waitForDesktop(page);
  await page.locator('.dock-icon[data-app-id="team"]').click();
  await expect(t(page, "tm-loading")).toHaveCount(0);
  await expect(t(page, "tm-tab-console")).toBeVisible();
  return { mock };
}
const openConsole = async (page: Page) => { await t(page, "tm-tab-console").click(); await expect(t(page, "tc-pre")).toBeVisible(); };

test.describe("Console: repository settings check", () => {
  test("nothing is asked until the button is pressed; then one row per check with its word, sentence and GitHub link, and the summary", async ({ page }) => {
    const { mock } = await setup(page);
    await openConsole(page);
    await page.waitForTimeout(1500);
    expect(mock.posts).toEqual([]);
    await expect(t(page, "tc-pre-list")).toBeHidden();
    await expect(t(page, "tc-pre-run")).toHaveText("Check settings");
    await t(page, "tc-pre-run").click();
    await expect(t(page, "tc-pre-row")).toHaveCount(4);
    expect(mock.posts).toEqual([`POST /api/v1/repos/${REPO_A}/preflight`]);
    await expect(t(page, "tc-pre-summary")).toHaveText("2 settings need a change before the engine can work here.");
    const rows = t(page, "tc-pre-row");
    await expect(rows.nth(0).getByTestId("tc-pre-word")).toHaveText("Change needed");
    await expect(rows.nth(0).getByTestId("tc-pre-message")).toContainText("Allow squash merging");
    await expect(rows.nth(1).getByTestId("tc-pre-word")).toHaveText("OK");
    await expect(rows.nth(2).getByTestId("tc-pre-message")).toContainText("we can't see bypass settings");
    await expect(rows.nth(3).getByTestId("tc-pre-word")).toHaveText("Couldn't check");
    const link = rows.nth(2).getByTestId("tc-pre-open");
    await expect(link).toHaveAttribute("href", GH + "/rules");
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(link).toHaveAttribute("rel", "noopener noreferrer");
    await expect(rows.nth(3).getByTestId("tc-pre-open")).toHaveAttribute("href", GH + "/branches");
    await expect(t(page, "tc-pre-run")).toHaveText("Check again");
    const box = await t(page, "tc-pre-run").boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => { const a = document.querySelector(".tm-app") as HTMLElement; return a.scrollWidth <= a.clientWidth + 1; })).toBe(true);
  });

  test("Check again asks once more and shows what the person fixed", async ({ page }) => {
    const { mock } = await setup(page);
    await openConsole(page);
    await t(page, "tc-pre-run").click();
    await expect(t(page, "tc-pre-row").nth(0).getByTestId("tc-pre-word")).toHaveText("Change needed");
    mock.answer = { status: 200, body: passing() };
    await t(page, "tc-pre-run").click();
    await expect(t(page, "tc-pre-summary")).toHaveText("Everything the engine needs from this repository's settings is in place.");
    await expect(t(page, "tc-pre-row").getByTestId("tc-pre-word")).toHaveText(["OK", "OK", "OK", "OK"]);
    expect(mock.posts.length).toBe(2);
  });

  test("a failed ask says so in a fixed sentence and keeps the rows that were shown; a repo with no App installed gets its own sentence", async ({ page }) => {
    const { mock } = await setup(page);
    await openConsole(page);
    await t(page, "tc-pre-run").click();
    await expect(t(page, "tc-pre-row")).toHaveCount(4);
    mock.answer = { status: 503, body: { error: { code: "github_unavailable", message: "<b>GitHub said no</b>", request_id: "r" } } };
    await t(page, "tc-pre-run").click();
    await expect(t(page, "tc-pre-status")).toHaveText("The settings could not be checked. Try again.");
    await expect(t(page, "tc-pre-row")).toHaveCount(4);
    mock.answer = { status: 409, body: { error: { code: "no_installation", message: "x", request_id: "r" } } };
    await t(page, "tc-pre-run").click();
    await expect(t(page, "tc-pre-status")).toContainText("The GitHub App is not installed on this repository");
    mock.answer = { status: 200, body: { checks: [] } };
    await t(page, "tc-pre-run").click();
    await expect(t(page, "tc-pre-status")).toHaveText("The settings could not be checked. Try again.");
  });

  test("choosing another repo drops the answer: it belongs to the repo it was asked for", async ({ page }) => {
    const { mock } = await setup(page);
    await openConsole(page);
    await t(page, "tc-pre-run").click();
    await expect(t(page, "tc-pre-row")).toHaveCount(4);
    await t(page, "tm-repo").selectOption({ index: 1 });
    await expect(t(page, "tc-pre-list")).toBeHidden();
    await expect(t(page, "tc-pre-run")).toHaveText("Check settings");
    expect(mock.posts.length).toBe(1);
    await t(page, "tc-pre-run").click();
    await expect.poll(() => mock.posts.length).toBe(2);
    expect(mock.posts[1]).not.toContain(REPO_A);
  });

  test("a hostile sentence and an address that is not GitHub's are drawn inert", async ({ page }) => {
    const { mock } = await setup(page);
    mock.answer = { status: 200, body: { checks: [check("squash_merge", "fix", HOSTILE, "javascript:window.__pwned=4"), check("discussions", "fix", "x", "https://evil.test/github.com/")] } };
    await openConsole(page);
    await t(page, "tc-pre-run").click();
    await expect(t(page, "tc-pre-row")).toHaveCount(2);
    await expect(t(page, "tc-pre-message").first()).toHaveText(HOSTILE);
    await expect(t(page, "tc-pre-open")).toHaveCount(0);
    await expect(page.locator(`${WIN} #tm-console .tc-pre :is(img, script, iframe, b, svg)`)).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  });

  test("axe finds nothing serious in the panel with its rows shown", async ({ page }) => {
    await setup(page);
    await openConsole(page);
    await t(page, "tc-pre-run").click();
    await expect(t(page, "tc-pre-row")).toHaveCount(4);
    const res = await new AxeBuilder({ page }).include(`${WIN} [data-testid="tc-pre"]`).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa", "best-practice"]).analyze();
    expect(res.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id)).toEqual([]);
  });
});
