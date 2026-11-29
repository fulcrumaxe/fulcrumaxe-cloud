// apps/workspace/e2e/onboarding-interview.spec.ts
//
// D#845 ON-12: the onboarding door into the project interview, on the built cloud dist behind fixture-server.mjs. Every API answer is a page.route() mock shaped like the real routes'; no request leaves the page.
// The door shows for a NEW project's setup in plan stage not_started and for nothing else; its click opens the interview app with the setup; a setup that already has a live interview gets a resume card;
// and after Finish the plan review shows the interview-sourced draft. The test ids and `data-route` markers asserted here are the ones the journey tests (J2) drive by real clicks.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page, type Route } from "@playwright/test";
import { bootToDesktop } from "./helpers/boot";
import { engineTrack, withEngine } from "./helpers/onboarding-body";

const DIR = dirname(fileURLToPath(import.meta.url));
const fx = (...p: string[]) => JSON.parse(readFileSync(join(DIR, "..", "..", "..", "packages", "api", "fixtures", "v1", ...p), "utf8"));
const PLANS = JSON.parse(readFileSync(join(DIR, "plans-fixture.json"), "utf8"));
const CSP = "script-src 'self'; object-src 'none'; base-uri 'self'; require-trusted-types-for 'script'; trusted-types 'none'";
const PLACEHOLDER = /\b(null|undefined|nan)\b/i;
const REPO = "11111111-1111-4111-8111-111111111111";
const SETUP = "22222222-2222-4222-8222-222222222222";
const OTHER_SETUP = "44444444-4444-4444-8444-444444444444";
const SID = "33333333-3333-4333-8333-333333333333";
const DRAFT = "66666666-6666-4666-8666-666666666666";

interface World { phase: string; state: string; kind: "new" | "existing"; live: boolean; liveSetup: string; finished: boolean; started: unknown[]; failures: string[]; reads: { onboarding: number; draft: number } }
const world = (over: Partial<World> = {}): World => ({ phase: "survey", state: "started", kind: "new", live: false, liveSetup: SETUP, finished: false, started: [], failures: [], reads: { onboarding: 0, draft: 0 }, ...over });
const SECS = [{ section_id: "alpha", heading: "Alpha heading", required: true, question_ids: ["alpha_one"] }];
const session = (w: World) => ({ id: SID, created_by: REPO, status: w.finished ? "finished" : "active", manifest_id: "prd", manifest_version: "1", repo_id: REPO, setup_id: w.liveSetup, project_draft_id: null, rev: 3, answers: { alpha: { alpha_one: { status: "answered", text: "An answer", source: "user", at: "2026-11-28T10:00:00.000Z" } } }, started_at: "2026-11-28T10:00:00.000Z", finished_at: null, updated_at: "2026-11-28T10:00:00.000Z" });

async function setup(page: Page, w: World) {
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push(e.message));
  page.on("response", (res) => { if (res.status() >= 400) w.failures.push(`${res.status()} ${res.request().method()} ${res.url()}`); });
  page.on("requestfailed", (req) => w.failures.push(`${req.method()} ${req.url()} (${req.failure()?.errorText ?? "unknown"})`));
  await page.route((u) => u.pathname === "/", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, headers: { ...res.headers(), "content-security-policy": CSP } });
  });
  await page.route("**/api/cloud/auth/me", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), workspace_access: "open", is_admin: true } });
  });
  await page.route((u) => u.pathname === "/api/v1/onboarding", (route) => {
    w.reads.onboarding++;
    const body = withEngine(fx("getOnboarding", "200-new.json"), engineTrack({ machine: "done", claude: "done", github_app: "done", project: "done", plan: "active" }, { tier: "microvm" }));
    return route.fulfill({ json: { ...body, tracks: [body.tracks[0], { ...body.tracks[1], setup: { id: SETUP, phase: w.phase, state: w.state, survey_run_id: null, repo_id: REPO, kind: w.kind } }] } });
  });
  await page.route("**/api/plans", (route) => route.fulfill({ json: { ...PLANS, plans: PLANS.plans, viewer: { is_owner: true, partner_billed: false } } }));
  await page.route((u) => u.pathname === "/api/runners", (route) => route.fulfill({ json: { runners: [] } }));
  await page.route((u) => u.pathname === "/api/v1/repos", (route) => route.fulfill({ json: { data: [{ id: REPO, full_name: "acme/web" }], next_cursor: null } }));
  await page.route((u) => u.pathname === `/api/v1/repos/${REPO}/twin`, (route) => route.fulfill({ json: { twin: null } }));
  await page.route((u) => u.pathname === "/api/v1/interview-manifests", (route) => route.fulfill({ json: { manifests: [{ id: "prd", version: "1", title: "Product requirements" }] } }));
  await page.route((u) => u.pathname === "/api/v1/interview-sessions", async (route: Route) => {
    if (route.request().method() === "POST") { w.started.push(route.request().postDataJSON()); w.live = true; return route.fulfill({ status: 201, json: session(w) }); }
    return route.fulfill({ json: { sessions: w.live && !w.finished ? [session(w)] : [] } });
  });
  await page.route((u) => u.pathname.startsWith(`/api/v1/interview-sessions/${SID}`), async (route: Route) => {
    const slug = new URL(route.request().url()).pathname.split("/").slice(5).join("/");
    if (slug === "") return route.fulfill({ json: session(w) });
    if (slug === "question") return route.fulfill({ json: { session_id: SID, rev: 3, status: "active", question: null, finish_ready: true, unanswered_required: [] } });
    if (slug === "prd") return route.fulfill({ json: { session_id: SID, rev: 3, status: w.finished ? "finished" : "active", markdown: "## Alpha heading\n\nAn answer\n", title: "Product requirements", unanswered_required: [], finish_ready: true, sections: SECS } });
    if (slug === "finish") { w.finished = true; w.phase = "plan"; w.state = "ok"; return route.fulfill({ json: { session: session(w), project_draft_id: DRAFT } }); }
    return route.fulfill({ status: 404, json: { error: { code: "not_found", message: "x", request_id: "r" } } });
  });
  await page.route((u) => u.pathname === `/api/v1/setups/${SETUP}/draft`, (route) => {
    w.reads.draft++;
    return route.fulfill({ json: { setup: { phase: "plan", state: "ok" }, draft: { id: DRAFT, version: 1, source: "interview", status: "draft", prd_md: "## Alpha heading\n\nAn answer\n", roadmap: [{ row_key: "A1", title: "First row", summary: "Does A1", size: "S", depends_on: [], keep: true }], created_at: "2026-11-28T10:30:00.000Z" }, review_mode: "standard" } });
  });
  return problems;
}
const boot = async (page: Page, w: World) => {
  const problems = await setup(page, w);
  await bootToDesktop(page, { url: "/" });
  await page.evaluate(() => (window as unknown as { FULCWM: { open(id: string): void } }).FULCWM.open("onboarding"));
  return problems;
};
const ob = (page: Page) => page.locator('.fulc-window[data-app-id="onboarding"]');
const pi = (page: Page) => page.locator('.fulc-window[data-app-id="project-interview"]');
const door = (page: Page) => ob(page).locator('[data-testid="ob-interview-door"]');
const noOverflow = async (page: Page) => {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  expect(await ob(page).locator('[data-testid="ob-app"]').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
};

test.describe("the door into the project interview (D#845 ON-12)", () => {
  // The door is for a new project's setup in plan stage not_started, and for nothing else: counts, not "looks right".
  const CASES: { name: string; w: Partial<World>; door: number; survey: number }[] = [
    { name: "a new project waiting at the survey with no run", w: {}, door: 1, survey: 0 },
    { name: "an existing repo waiting at the survey gets the survey card, no door", w: { kind: "existing" }, door: 0, survey: 1 },
    { name: "a new project already at the plan review has no door", w: { phase: "plan", state: "ok" }, door: 0, survey: 0 },
    { name: "a new project whose survey step failed has no door", w: { state: "failed" }, door: 0, survey: 0 },
  ];
  for (const c of CASES) {
    test(`${c.name}`, async ({ page }) => {
      const w = world(c.w);
      const problems = await boot(page, w);
      if (c.door) await expect(door(page)).toBeVisible();
      else await expect(ob(page).locator('[data-testid="ob-app"]')).toBeVisible();
      await expect(ob(page).locator('[data-testid="ob-engine-plan"]')).toBeVisible();
      await expect(ob(page).locator('[data-testid="ob-interview-door"]')).toHaveCount(c.door);
      await expect(ob(page).locator('[data-testid="ob-survey"]')).toHaveCount(c.survey);
      await expect(ob(page).locator('[data-testid="ob-interview-start"]')).toHaveCount(c.door);
      if (c.door) {
        await expect(door(page)).toHaveAttribute("data-route", "onboarding/interview-door");
        await expect(door(page)).toHaveAttribute("data-state", "start");
        await expect(ob(page).locator('[data-testid="ob-interview-resume"]')).toHaveCount(0);
        await expect(ob(page).locator('[data-testid="ob-interview-start"]')).toHaveText("Start the project interview");
      }
      expect(await ob(page).locator('[data-testid="ob-app"]').innerText()).not.toMatch(PLACEHOLDER);
      expect(problems).toEqual([]);
      expect(w.started).toEqual([]); // looking at the door starts nothing
    });
  }

  test("until the live list is read the door offers no Start; a held list is then answered with Start", async ({ page }) => {
    const w = world();
    await setup(page, w);
    let release: () => void = () => {};
    const held = new Promise<void>((r) => { release = r; });
    await page.route((u) => u.pathname === "/api/v1/interview-sessions", async (route: Route) => {
      await held;
      return route.fulfill({ json: { sessions: [] } });
    });
    await bootToDesktop(page, { url: "/" });
    await page.evaluate(() => (window as unknown as { FULCWM: { open(id: string): void } }).FULCWM.open("onboarding"));
    await expect(door(page)).toHaveAttribute("data-state", "checking");
    await expect(ob(page).locator('[data-testid="ob-interview-checking"]')).toBeDisabled();
    await expect(ob(page).locator('[data-testid="ob-interview-start"]')).toHaveCount(0);
    release();
    await expect(door(page)).toHaveAttribute("data-state", "start");
    await expect(ob(page).locator('[data-testid="ob-interview-start"]')).toBeEnabled();
    await expect(ob(page).locator('[data-testid="ob-interview-checking"]')).toHaveCount(0);
    expect(w.started).toEqual([]);
  });

  test("a failed live-list read still shows Start, with a plain note", async ({ page }) => {
    const w = world();
    await setup(page, w);
    await page.route((u) => u.pathname === "/api/v1/interview-sessions", (route: Route) => route.fulfill({ status: 500, json: { error: { code: "internal_error", message: "boom", request_id: "req_1" } } }));
    await bootToDesktop(page, { url: "/" });
    await page.evaluate(() => (window as unknown as { FULCWM: { open(id: string): void } }).FULCWM.open("onboarding"));
    await expect(door(page)).toHaveAttribute("data-state", "start");
    await expect(ob(page).locator('[data-testid="ob-interview-note"]')).toHaveText("Couldn't check for an interview in progress. You can still start one.");
    await expect(ob(page).locator('[data-testid="ob-interview-start"]')).toBeEnabled();
  });

  test("the click opens the interview for the setup, and starting it names the setup", async ({ page }) => {
    const w = world();
    const problems = await boot(page, w);
    await ob(page).locator('[data-testid="ob-interview-start"]').click();
    await expect(pi(page)).toBeVisible();
    await expect(pi(page).locator('[data-testid="pi-repo-fixed"]')).toHaveText("For the repository acme/web");
    await expect(pi(page).locator('[data-testid="pi-repo"]')).toHaveCount(0); // the setup fixes the repository: nothing to choose
    await expect(pi(page).locator('[data-testid="pi-setup-missing"]')).toHaveCount(0);
    await pi(page).locator('[data-testid="pi-start"]').click();
    await expect.poll(() => w.started.length).toBe(1);
    expect(w.started).toEqual([{ manifest_id: "prd", manifest_version: "1", repo_id: REPO, setup_id: SETUP }]);
    expect(problems).toEqual([]);
  });

  test("the click reaches an interview window that is already open", async ({ page }) => {
    const w = world();
    await boot(page, w);
    await page.evaluate(() => (window as unknown as { FULCWM: { open(id: string): void } }).FULCWM.open("project-interview"));
    await expect(pi(page).locator('[data-testid="pi-repo"]')).toHaveCount(1); // opened bare: the repository is still to choose
    await page.evaluate(() => (window as unknown as { FULCWM: { open(id: string): void } }).FULCWM.open("onboarding"));
    await ob(page).locator('[data-testid="ob-interview-start"]').click();
    await expect(pi(page).locator('[data-testid="pi-repo-fixed"]')).toHaveText("For the repository acme/web");
    await expect(pi(page).locator('[data-testid="pi-repo"]')).toHaveCount(0);
  });

  test("a setup that already has a live interview shows the resume card, not the start button; another setup's interview does not", async ({ page }) => {
    const w = world({ live: true });
    await boot(page, w);
    const card = ob(page).locator('[data-testid="ob-interview-resume"]');
    await expect(card).toBeVisible();
    await expect(card).toHaveAttribute("data-route", "onboarding/interview-resume");
    await expect(door(page)).toHaveAttribute("data-state", "resume");
    await expect(ob(page).locator('[data-testid="ob-interview-continue"]')).toHaveText("Continue the interview");
    await expect(ob(page).locator('[data-testid="ob-interview-start"]')).toHaveCount(0);
    expect(await card.innerText()).not.toMatch(PLACEHOLDER);
  });

  test("another setup's live interview is not this setup's resume card", async ({ page }) => {
    const w = world({ live: true, liveSetup: OTHER_SETUP });
    await boot(page, w);
    await expect(ob(page).locator('[data-testid="ob-interview-start"]')).toBeVisible();
    await expect(ob(page).locator('[data-testid="ob-interview-resume"]')).toHaveCount(0);
    await expect(door(page)).toHaveAttribute("data-state", "start");
  });

  test("resume, Finish, Send to plan review: the plan review shows the interview's draft, and the door is gone", async ({ page }) => {
    const w = world({ live: true });
    const problems = await boot(page, w);
    await ob(page).locator('[data-testid="ob-interview-continue"]').click();
    await expect(pi(page).locator('[data-testid="pi-resume"]')).toBeVisible();
    await pi(page).locator('[data-testid="pi-resume-btn"]').click();
    await pi(page).locator('[data-testid="pi-finish"]').click();
    await pi(page).locator('[data-testid="pi-send"]').click();
    const plan = ob(page).locator('[data-testid="ob-plan"]');
    await expect(plan).toBeVisible();
    await expect(plan).toHaveAttribute("data-route", "onboarding/plan-review");
    await expect(plan).toHaveAttribute("data-source", "interview");
    await expect(plan).toHaveAttribute("data-stage", "ready");
    await expect(ob(page).locator('[data-testid="ob-plan-from-interview"]')).toHaveText("Drafted from your project interview.");
    await expect(ob(page).locator('[data-testid="ob-plan-prd"]')).toHaveValue("## Alpha heading\n\nAn answer\n");
    await expect(ob(page).locator('[data-testid="ob-plan-row"]')).toHaveCount(1);
    await expect(ob(page).locator('[data-testid="ob-interview-door"]')).toHaveCount(0);
    expect(w.finished).toBe(true);
    expect(w.reads.draft).toBeGreaterThan(0);
    expect(await plan.innerText()).not.toMatch(PLACEHOLDER);
    expect(problems).toEqual([]);
    expect(w.failures, "no request failed or answered 4xx/5xx during the whole journey").toEqual([]);
  });

  test("a survey-sourced draft carries no interview marker", async ({ page }) => {
    const w = world({ phase: "plan", state: "ok" });
    await setup(page, w);
    await page.route((u) => u.pathname === `/api/v1/setups/${SETUP}/draft`, (route) =>
      route.fulfill({ json: { setup: { phase: "plan", state: "ok" }, draft: { id: DRAFT, version: 1, source: "survey", status: "draft", prd_md: "# Plan", roadmap: [], created_at: "2026-11-28T10:30:00.000Z" }, review_mode: "standard" } }));
    await bootToDesktop(page, { url: "/" });
    await page.evaluate(() => (window as unknown as { FULCWM: { open(id: string): void } }).FULCWM.open("onboarding"));
    await expect(ob(page).locator('[data-testid="ob-plan"]')).toHaveAttribute("data-source", "survey");
    await expect(ob(page).locator('[data-testid="ob-plan-from-interview"]')).toHaveCount(0);
  });

  test("at 390 px the door and the resume card do not scroll sideways", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    const w = world();
    await boot(page, w);
    await expect(door(page)).toBeVisible();
    await noOverflow(page);
    const box = await door(page).evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth }));
    expect(box.sw, `door scrollWidth ${box.sw} vs clientWidth ${box.cw}`).toBeLessThanOrEqual(box.cw);
    const w2 = world({ live: true });
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await setup(page, w2);
    await page.reload();
    await bootToDesktop(page, { url: "/" });
    await page.evaluate(() => (window as unknown as { FULCWM: { open(id: string): void } }).FULCWM.open("onboarding"));
    await expect(ob(page).locator('[data-testid="ob-interview-resume"]')).toBeVisible();
    await noOverflow(page);
  });
});
