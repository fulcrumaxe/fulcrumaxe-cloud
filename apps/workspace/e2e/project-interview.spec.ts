// apps/workspace/e2e/project-interview.spec.ts
//
// D#291 PI-7a: the Project interview app on the built cloud dist behind fixture-server.mjs. The interview routes are one small stateful page.route() fake
// of the server's rules (rev-guarded writes, one question at a time, the required sections left); every other call is answered from the contract fixtures.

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

// An invented template, like the server tests': sections alpha and beta are required, gamma is not.
const QS = [
  { section_id: "alpha", heading: "Alpha heading", required: true, question_id: "alpha_one", prompt: "First alpha prompt?", why: "Alpha one is asked so the plan has a goal." },
  { section_id: "alpha", heading: "Alpha heading", required: true, question_id: "alpha_two", prompt: "Second alpha prompt?", why: null },
  { section_id: "beta", heading: "Beta heading", required: true, question_id: "beta_one", prompt: "Beta prompt?", why: null },
  { section_id: "gamma", heading: "Gamma heading", required: false, question_id: "gamma_one", prompt: "Gamma prompt?", why: null },
];
type Entry = { status: string; text?: string; source: string; at: string };
interface Fake { rev: number; status: string; answers: Record<string, Record<string, Entry>>; started: unknown[]; writes: string[]; staleNext: boolean; live: boolean; finished: boolean }
const fake = (): Fake => ({ rev: 1, status: "active", answers: {}, started: [], writes: [], staleNext: false, live: false, finished: false });
const sessionJson = (f: Fake) => ({ id: SID, created_by: REPO, status: f.status, manifest_id: "prd", manifest_version: "1", repo_id: REPO, setup_id: null, project_draft_id: null, rev: f.rev, answers: f.answers, started_at: "2026-11-28T10:00:00.000Z", finished_at: null, updated_at: "2026-11-28T10:00:00.000Z" });
const left = (f: Fake) => ["alpha", "beta"].filter((s) => !Object.values(f.answers[s] ?? {}).some((a) => a.status === "answered"));
const err = (status: number, code: string, data?: unknown) => ({ status, json: { error: { code, message: "SERVER WORDS", request_id: "r" }, ...(data ? { data } : {}) } });

async function setup(page: Page, f: Fake, o: { manifests?: unknown[] } = {}) {
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push(e.message));
  await page.route((u) => u.pathname === "/", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, headers: { ...res.headers(), "content-security-policy": CSP } });
  });
  await page.route("**/api/cloud/auth/me", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), workspace_access: "open", is_admin: true } });
  });
  const onb = withEngine(fx("getOnboarding", "200-new.json"), engineTrack({ machine: "done" }));
  onb.tracks[1] = { ...onb.tracks[1], setup: { id: SETUP, phase: "plan", state: "started", survey_run_id: null, repo_id: REPO } } as never;
  await page.route((u) => u.pathname === "/api/v1/onboarding", (route) => route.fulfill({ json: onb }));
  await page.route("**/api/plans", (route) => route.fulfill({ json: { ...PLANS, plans: PLANS.plans, viewer: { is_owner: true, partner_billed: false } } }));
  await page.route((u) => u.pathname === "/api/v1/repos", (route) => route.fulfill({ json: { data: [{ id: REPO, full_name: "acme/web" }], next_cursor: null } }));
  await page.route((u) => u.pathname === "/api/v1/interview-manifests", (route) => route.fulfill({ json: { manifests: o.manifests ?? [{ id: "prd", version: "1", title: "Product requirements" }] } }));
  await page.route((u) => u.pathname === "/api/v1/interview-sessions", async (route: Route) => {
    if (route.request().method() === "POST") { f.started.push(route.request().postDataJSON()); f.live = true; return route.fulfill({ status: 201, json: sessionJson(f) }); }
    return route.fulfill({ json: { sessions: f.live && !f.finished ? [sessionJson(f)] : [] } });
  });
  await page.route((u) => u.pathname.startsWith(`/api/v1/interview-sessions/${SID}`), async (route: Route) => {
    const u = new URL(route.request().url());
    const slug = u.pathname.split("/").slice(5).join("/");
    if (slug === "") return route.fulfill({ json: sessionJson(f) });
    if (slug === "question") {
      const asked = u.searchParams.get("question_id");
      const at = asked ? QS.findIndex((q) => q.question_id === asked) : QS.findIndex((q) => !f.answers[q.section_id]?.[q.question_id]);
      const q = at < 0 || f.status !== "active" ? null : { ...QS[at], max_bytes: 4096, position: at + 1, total: QS.length };
      return route.fulfill({ json: { session_id: SID, rev: f.rev, status: f.status, question: q, finish_ready: left(f).length === 0, unanswered_required: left(f) } });
    }
    const b = route.request().postDataJSON() as { rev: number; section_id: string; question_id: string; text?: string };
    f.writes.push(slug);
    if (f.staleNext) { f.staleNext = false; f.rev += 1; return route.fulfill(err(409, "stale_rev", { current_rev: f.rev })); }
    if (b.rev !== f.rev) return route.fulfill(err(409, "stale_rev", { current_rev: f.rev }));
    if (slug === "finish") { f.status = "finished"; f.finished = true; f.rev += 1; return route.fulfill({ json: { session: sessionJson(f), project_draft_id: SETUP } }); }
    const sec = (f.answers[b.section_id] ??= {});
    if (slug === "clear") delete sec[b.question_id];
    else sec[b.question_id] = { status: slug === "skip" ? "skipped" : slug === "not-sure" ? "not_sure" : "answered", ...(b.text === undefined ? {} : { text: b.text }), source: "user", at: "2026-11-28T10:00:00.000Z" };
    f.rev += 1;
    return route.fulfill({ json: sessionJson(f) });
  });
  return problems;
}
const win = (page: Page) => page.locator('.fulc-window[data-app-id="project-interview"]');
const t = (page: Page, id: string) => win(page).locator(`[data-testid="${id}"]`);
const boot = async (page: Page, f: Fake, url = "/", o = {}) => { const p = await setup(page, f, o); await bootToDesktop(page, { url }); await page.evaluate(() => (window as unknown as { FULCWM: { open(id: string): void } }).FULCWM.open("project-interview")); return p; };
const start = async (page: Page) => { await t(page, "pi-repo").selectOption(REPO); await t(page, "pi-start").click(); await expect(t(page, "pi-prompt")).toBeVisible(); };

test("the dock lists New project directly after Onboarding", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "the dock order is a desktop fact");
  await boot(page, fake());
  const ids = await page.locator("#dock-pinned .dock-icon").evaluateAll((els) => els.map((e) => e.getAttribute("data-app-id")));
  expect(ids.indexOf("onboarding")).toBeGreaterThanOrEqual(0);
  expect(ids.indexOf("project-interview")).toBe(ids.indexOf("onboarding") + 1);
});

test("one question at a time, with Finish held back and counting the sections left", async ({ page }) => {
  const f = fake();
  const problems = await boot(page, f);
  await expect(t(page, "pi-manifest-one")).toHaveText("Interview: Product requirements"); // one template: nothing to pick
  await start(page);
  expect(f.started).toEqual([{ manifest_id: "prd", manifest_version: "1", repo_id: REPO }]);
  await expect(t(page, "pi-heading")).toHaveText("Alpha heading (required)");
  await expect(t(page, "pi-count")).toHaveText("Question 1 of 4");
  await expect(t(page, "pi-prompt")).toHaveText("First alpha prompt?");
  await expect(t(page, "pi-why")).toHaveText("Why we ask: Alpha one is asked so the plan has a goal.");
  await expect(win(page).getByRole("button", { name: "Skip" })).toBeVisible();
  await expect(win(page).getByRole("button", { name: "Not sure yet" })).toBeVisible();
  await expect(t(page, "pi-finish")).toBeDisabled();
  await expect(t(page, "pi-left")).toHaveText("2 sections left");
  await t(page, "pi-text").fill("An answer");
  await t(page, "pi-save").click();
  await expect(t(page, "pi-count")).toHaveText("Question 2 of 4");
  await expect(t(page, "pi-why")).toHaveCount(0); // a question with no why text shows no line for it
  await expect(t(page, "pi-left")).toHaveText("1 section left");
  await t(page, "pi-skip").click(); // alpha_two skipped
  await t(page, "pi-not-sure").click(); // beta_one: not sure does not fill a required section
  await expect(t(page, "pi-count")).toHaveText("Question 4 of 4");
  await expect(t(page, "pi-left")).toHaveText("1 section left");
  await t(page, "pi-skip").click();
  await expect(t(page, "pi-walk-over")).toBeVisible();
  await expect(t(page, "pi-finish")).toBeDisabled();
  // The way back to a skipped question of the required section: answering it clears the count and enables Finish.
  await t(page, "pi-back-skipped").click();
  await expect(t(page, "pi-prompt")).toHaveText("Beta prompt?");
  await t(page, "pi-text").fill("Beta answer");
  await t(page, "pi-save").click();
  await expect(t(page, "pi-finish")).toBeEnabled();
  await expect(t(page, "pi-left")).toHaveCount(0);
  expect(f.writes).toEqual(["answer", "skip", "not-sure", "skip", "clear", "answer"]);
  await t(page, "pi-finish").click();
  await expect(t(page, "pi-done")).toBeVisible();
  expect(await win(page).innerText()).not.toMatch(PLACEHOLDER);
  expect(problems).toEqual([]);
});

test("a stale revision says so in words, keeps what was typed, and Reload brings the draft back", async ({ page }) => {
  const f = fake();
  await boot(page, f);
  await start(page);
  f.staleNext = true;
  await t(page, "pi-text").fill("Half of a long answer");
  await t(page, "pi-save").click();
  await expect(t(page, "pi-error")).toContainText("changed somewhere else");
  await expect(t(page, "pi-error")).not.toContainText("SERVER WORDS");
  await expect(t(page, "pi-text")).toHaveValue("Half of a long answer");
  await t(page, "pi-reload").click();
  await expect(t(page, "pi-error")).toHaveText("");
  await expect(t(page, "pi-text")).toHaveValue("Half of a long answer");
  await t(page, "pi-save").click();
  await expect(t(page, "pi-count")).toHaveText("Question 2 of 4");
});

test("?setup= fixes the repository to the setup's and sends its id; the resume card is on this screen", async ({ page }) => {
  const f = fake();
  await boot(page, f, "/?setup=" + SETUP);
  await expect(t(page, "pi-repo-fixed")).toHaveText("For the repository acme/web");
  await t(page, "pi-start").click();
  await expect(t(page, "pi-prompt")).toBeVisible();
  expect(f.started).toEqual([{ manifest_id: "prd", manifest_version: "1", repo_id: REPO, setup_id: SETUP }]);
  // Leave and come back: the started interview is offered, and Continue lands on its current question.
  await page.evaluate(() => (window as unknown as { FULCWM: { close(id: string): void; open(id: string): void } }).FULCWM.close("project-interview"));
  await page.evaluate(() => (window as unknown as { FULCWM: { open(id: string): void } }).FULCWM.open("project-interview"));
  await expect(t(page, "pi-resume")).toBeVisible();
  await t(page, "pi-resume-btn").click();
  await expect(t(page, "pi-count")).toHaveText("Question 1 of 4");
});

test("at 390 px the question screen does not scroll sideways", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "sets its own width");
  await page.setViewportSize({ width: 390, height: 800 });
  await boot(page, fake());
  await start(page);
  await win(page).evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
  const m = await t(page, "pi-app").evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth, doc: document.documentElement.scrollWidth <= document.documentElement.clientWidth }));
  expect(m.cw).toBeGreaterThan(0);
  expect(m.sw).toBeLessThanOrEqual(m.cw);
  expect(m.doc).toBe(true);
  for (const box of await win(page).locator('[data-testid="pi-app"] button:visible').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().toJSON()))) expect(box.height).toBeGreaterThanOrEqual(44);
});
