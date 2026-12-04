// apps/workspace/e2e/new-project-interview.spec.ts
//
// D#291 FU-383: Start in the New Project app, on the built cloud dist behind fixture-server.mjs. Every API answer is a page.route() mock shaped like the real routes' (the new route answers
// { setup_id, session } or a closed refusal). The journey ends in Onboarding's plan review with the interview's draft; each refusal says its words and offers the way on.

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
const SID = "33333333-3333-4333-8333-333333333333";
const DRAFT = "66666666-6666-4666-8666-666666666666";
const NEW_ROUTE = `/api/v1/repos/${REPO}/new-project-interview`;

type Refusal = { status: number; code: string; message?: string; data?: Record<string, unknown> };
interface World { repos: { id: string; full_name: string }[]; refusal: Refusal | null; created: boolean; finished: boolean; moved: boolean; started: unknown[]; failures: string[] }
const refuse = (r: Refusal) => ({ status: r.status, json: { error: { code: r.code, message: r.message ?? "SERVER WORDS", request_id: "r" }, ...(r.data ? { data: r.data } : {}) } });
const SECS = [{ section_id: "alpha", heading: "Alpha heading", required: true, question_ids: ["alpha_one"] }];
const session = (w: World) => ({ id: SID, created_by: REPO, status: w.finished ? "finished" : "active", manifest_id: "prd", manifest_version: "1", repo_id: REPO, setup_id: SETUP, project_draft_id: null, rev: 3, answers: { alpha: { alpha_one: { status: "answered", text: "An answer", source: "user", at: "2026-11-30T10:00:00.000Z" } } }, started_at: "2026-11-30T10:00:00.000Z", finished_at: null, updated_at: "2026-11-30T10:00:00.000Z" });

async function mock(page: Page, w: World) {
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push(e.message));
  page.on("response", (res) => { if (res.status() >= 400 && !(res.status() === 404 && new URL(res.url()).pathname === `/api/v1/setups/${SETUP}/draft`) && new URL(res.url()).pathname !== NEW_ROUTE) w.failures.push(`${res.status()} ${res.url()}`); });
  await page.route((u) => u.pathname === "/", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, headers: { ...res.headers(), "content-security-policy": CSP } });
  });
  await page.route("**/api/cloud/auth/me", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), workspace_access: "open", is_admin: true } });
  });
  await page.route((u) => u.pathname === "/api/v1/onboarding", (route) => {
    const body = withEngine(fx("getOnboarding", "200-new.json"), engineTrack({ machine: "done", claude: "done", github_app: "done", project: "done", plan: "active" }, { tier: "microvm" }));
    const setup = w.created ? { id: SETUP, phase: "plan", state: w.finished ? "ok" : "started", survey_run_id: null, repo_id: REPO, kind: "new" } : null;
    return route.fulfill({ json: { ...body, tracks: [body.tracks[0], { ...body.tracks[1], setup }] } });
  });
  await page.route("**/api/plans", (route) => route.fulfill({ json: { ...PLANS, plans: PLANS.plans, viewer: { is_owner: true, partner_billed: false } } }));
  await page.route((u) => u.pathname === "/api/runners", (route) => route.fulfill({ json: { runners: [] } }));
  await page.route((u) => u.pathname === "/api/v1/repos", (route) => route.fulfill({ json: { data: w.repos, next_cursor: null } }));
  await page.route((u) => u.pathname === `/api/v1/repos/${REPO}/twin`, (route) => route.fulfill({ json: { twin: null } }));
  await page.route((u) => u.pathname === "/api/v1/interview-manifests", (route) => route.fulfill({ json: { manifests: [{ id: "prd", version: "1", title: "Product requirements" }] } }));
  await page.route((u) => u.pathname === "/api/v1/interview-sessions", (route) => route.fulfill({ json: { sessions: [] } }));
  await page.route((u) => u.pathname === NEW_ROUTE, (route: Route) => {
    w.started.push(route.request().postDataJSON());
    if (w.refusal) return route.fulfill(refuse(w.refusal));
    w.created = true;
    return route.fulfill({ status: 201, json: { setup_id: SETUP, session: session(w) } });
  });
  await page.route((u) => u.pathname.startsWith(`/api/v1/interview-sessions/${SID}`), (route: Route) => {
    const slug = new URL(route.request().url()).pathname.split("/").slice(5).join("/");
    if (slug === "") return route.fulfill({ json: session(w) });
    if (slug === "question") return route.fulfill({ json: { session_id: SID, rev: 3, status: "active", question: null, finish_ready: true, unanswered_required: [] } });
    if (slug === "prd") return route.fulfill({ json: { session_id: SID, rev: 3, status: w.finished ? "finished" : "active", markdown: "## Alpha heading\n\nAn answer\n", title: "Product requirements", unanswered_required: [], finish_ready: true, sections: SECS } });
    if (slug === "finish" && w.moved) return route.fulfill(refuse({ status: 409, code: "setup_moved" }));
    if (slug === "finish") { w.finished = true; return route.fulfill({ json: { session: session(w), project_draft_id: DRAFT } }); }
    return route.fulfill({ status: 404, json: { error: { code: "not_found", message: "x", request_id: "r" } } });
  });
  await page.route((u) => u.pathname === `/api/v1/setups/${SETUP}/draft`, (route) => {
    if (!w.finished) return route.fulfill(refuse({ status: 404, code: "not_found" }));
    return route.fulfill({ json: { setup: { phase: "plan", state: "ok" }, draft: { id: DRAFT, version: 1, source: "interview", status: "draft", prd_md: "## Alpha heading\n\nAn answer\n", roadmap: [{ row_key: "A1", title: "First row", summary: "Does A1", size: "S", depends_on: [], keep: true }], created_at: "2026-11-30T10:30:00.000Z" }, review_mode: "standard" } });
  });
  return problems;
}
const world = (over: Partial<World> = {}): World => ({ repos: [{ id: REPO, full_name: "acme/web" }], refusal: null, created: false, finished: false, moved: false, started: [], failures: [], ...over });
const open = (page: Page, id: string) => page.evaluate((app) => (window as unknown as { FULCWM: { open(id: string): void } }).FULCWM.open(app), id);
const ob = (page: Page) => page.locator('.fulc-window[data-app-id="onboarding"]');
const pi = (page: Page) => page.locator('.fulc-window[data-app-id="project-interview"]');
const pick = async (page: Page) => {
  await open(page, "project-interview");
  await pi(page).locator('[data-testid="pi-repo"]').selectOption(REPO);
  await expect(pi(page).locator('[data-testid="pi-new-hint"]')).toHaveText("Start a new project in acme/web");
};
const noOverflow = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

/** Hands one account event to the shell's live client over the channel it listens on (as onboarding-state.spec.ts does): only a window subscribed to that event type reacts. */
const deliver = (page: Page, type: string, data: Record<string, unknown>) =>
  page.evaluate(
    async ([t, d]) => {
      (await import(new URL("core/cloud-live.js", document.baseURI).href)).default.start();
      const ns = (await import(new URL("core/storage-ns.js", document.baseURI).href)).getNamespace() || "default";
      const ch = new BroadcastChannel("fx-live-" + ns);
      ch.postMessage({ type: "event", event: { id: "evt_1", type: t as string, created_at: "2026-09-20T10:00:00.000Z", data: d } });
      ch.close();
    },
    [type, data] as [string, Record<string, unknown>],
  );
const NEW_REPO = "99999999-9999-4999-8999-999999999999";

test.describe("the repo picker follows the repo list (FU-477)", () => {
  test("repos added by Refresh from GitHub appear in an open picker without a reload or a refocus, and the person's choice is kept", async ({ page }) => {
    const w = world();
    const problems = await mock(page, w);
    await page.route("**/api/v1/events", (route) => route.fulfill({ status: 200, contentType: "text/event-stream", body: "event: idle\ndata: {}\n\n" }));
    await bootToDesktop(page, { url: "/" });
    await pick(page);
    const options = pi(page).locator('[data-testid="pi-repo"] option');
    await expect(options.filter({ hasText: "acme/fresh" })).toHaveCount(0);
    w.repos = [...w.repos, { id: NEW_REPO, full_name: "acme/fresh" }];
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await deliver(page, "repos.changed", { kind: "team_readonly", inserted: 1, detached: 0 });
    await expect(options.filter({ hasText: "acme/fresh" })).toHaveCount(1);
    expect(await pi(page).innerText()).not.toMatch(PLACEHOLDER);
    await pi(page).locator('[data-testid="pi-repo"]').selectOption(NEW_REPO);
    await expect(pi(page).locator('[data-testid="pi-new-hint"]')).toHaveText("Start a new project in acme/fresh");
    await noOverflow(page);
    expect(problems).toEqual([]);
  });
});

test.describe("a repo placed on a machine says so (FU-478)", () => {
  test("project_placed: the words say it was placed on a machine and to remove it in Repos first, and Open Repos opens Repos", async ({ page }) => {
    const w = world({ refusal: { status: 409, code: "project_placed", message: "SERVER WORDS" } });
    await mock(page, w);
    await bootToDesktop(page, { url: "/" });
    await pick(page);
    await pi(page).locator('[data-testid="pi-start"]').click();
    const err = pi(page).locator('[data-testid="pi-error"]');
    await expect(err).toContainText("already placed on a machine as a project");
    await expect(err).toContainText("remove it in Repos first");
    await expect(err).not.toContainText("already set up");
    expect(await pi(page).innerText()).not.toContain("SERVER WORDS");
    expect(await pi(page).innerText()).not.toMatch(PLACEHOLDER);
    await pi(page).locator('[data-testid="pi-fix"]').click();
    await expect(page.locator('.fulc-window[data-app-id="repos"]')).toBeVisible();
    await noOverflow(page);
    expect(w.created).toBe(false);
  });
});

test.describe("New Project interviews land in plan review (FU-383)", () => {
  for (const alreadyOpen of [false, true]) {
    test(`Start, Finish, Open the plan review: Onboarding shows the interview's draft${alreadyOpen ? ", with Onboarding already open and no manual reload" : ""}`, async ({ page }) => {
      const w = world();
      const problems = await mock(page, w);
      await bootToDesktop(page, { url: "/" });
      if (alreadyOpen) await open(page, "onboarding");
      await pick(page);
      await pi(page).locator('[data-testid="pi-start"]').click();
      expect(w.started).toEqual([{ manifest_id: "prd", manifest_version: "1" }]); // the client sends no setup and no repo id in the body
      await pi(page).locator('[data-testid="pi-finish"]').click();
      await pi(page).locator('[data-testid="pi-send"]').click();
      const plan = ob(page).locator('[data-testid="ob-plan"]');
      await expect(plan).toHaveAttribute("data-source", "interview");
      await expect(ob(page).locator('[data-testid="ob-plan-from-interview"]')).toHaveText("Drafted from your project interview.");
      await expect(ob(page).locator('[data-testid="ob-plan-prd"]')).toHaveValue("## Alpha heading\n\nAn answer\n");
      // Approve is the plan review's own button, as for a survey draft.
      await expect(ob(page).locator('[data-testid="ob-plan-approve"]')).toBeVisible();
      expect(await plan.innerText()).not.toMatch(PLACEHOLDER);
      expect(problems).toEqual([]);
      expect(w.failures).toEqual([]);
    });
  }

  test("Finish answered setup_moved: the document stays readable and Open Onboarding is offered", async ({ page }) => {
    const w = world({ moved: true });
    await mock(page, w);
    await bootToDesktop(page, { url: "/" });
    await pick(page);
    await pi(page).locator('[data-testid="pi-start"]').click();
    await pi(page).locator('[data-testid="pi-finish"]').click();
    await pi(page).locator('[data-testid="pi-send"]').click();
    await expect(pi(page).locator('[data-testid="pi-error"]')).toContainText("already moved past the plan step");
    await expect(pi(page).locator('[data-testid="pi-doc"]')).toContainText("An answer");
    await expect(pi(page).locator('[data-testid="pi-open-plan"]')).toHaveText("Open Onboarding");
    expect(await pi(page).innerText()).not.toMatch(PLACEHOLDER);
  });

  // Every refusal the route can answer: its words, the way on, and nothing written (no interview opens).
  const REFUSALS: { r: Refusal; text: string; button: string | null; app?: string }[] = [
    { r: { status: 409, code: "plan_has_draft" }, text: "already has a plan draft", button: "Open the plan review", app: "onboarding" },
    { r: { status: 409, code: "setup_past_plan" }, text: "moved past the plan step", button: "Open Onboarding", app: "onboarding" },
    { r: { status: 409, code: "project_not_new" }, text: "can't be started as a new one", button: null },
    { r: { status: 409, code: "project_placed" }, text: "placed on a machine as a project", button: "Open Repos", app: "repos" },
    { r: { status: 409, code: "another_setup_live", message: "Onboarding handles one project at a time. Finish or remove acme/other first." }, text: "Finish or remove acme/other first", button: "Open Onboarding", app: "onboarding" },
    { r: { status: 403, code: "forbidden" }, text: "Ask an owner or admin", button: null },
    { r: { status: 409, code: "no_eligible_machine" }, text: "full or offline", button: "Open Runners", app: "runners" },
    { r: { status: 402, code: "engine_quantity" }, text: "Every engine on your plan is in use", button: "Open Budget & billing", app: "budget-billing" },
    { r: { status: 409, code: "repo_visibility_unknown" }, text: "public or private", button: null },
    { r: { status: 503, code: "interview_unconfigured" }, text: "not set up here yet", button: null },
  ];
  for (const c of REFUSALS) {
    test(`${c.r.code}: its words${c.button ? `, the button "${c.button}"` : ", no button"}, no interview, and it fits at 390px`, async ({ page }) => {
      const w = world({ refusal: c.r });
      await page.setViewportSize({ width: 390, height: 800 });
      await mock(page, w);
      await bootToDesktop(page, { url: "/" });
      await pick(page);
      await pi(page).locator('[data-testid="pi-start"]').click();
      const err = pi(page).locator('[data-testid="pi-error"]');
      await expect(err).toContainText(c.text);
      await expect(err).toHaveAttribute("role", "alert");
      await expect(pi(page).locator('[data-testid="pi-start"]')).toBeVisible();
      expect(await pi(page).innerText()).not.toMatch(PLACEHOLDER);
      expect(await pi(page).innerText()).not.toContain("SERVER WORDS");
      const fix = pi(page).locator('[data-testid="pi-fix"]');
      await expect(fix).toHaveCount(c.button ? 1 : 0);
      if (c.button && c.app) {
        await expect(fix).toHaveText(c.button);
        await page.keyboard.press("Shift"); // keyboard mode, so :focus-visible applies to the focus below
        await fix.focus();
        expect(await fix.evaluate((el) => getComputedStyle(el).outlineStyle !== "none" || getComputedStyle(el).boxShadow !== "none")).toBe(true);
        await fix.click();
        await expect(page.locator(`.fulc-window[data-app-id="${c.app}"]`)).toBeVisible();
      }
      await noOverflow(page);
      expect(w.created).toBe(false);
    });
  }
});
