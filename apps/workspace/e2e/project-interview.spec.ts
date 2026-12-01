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
interface Fake { rev: number; status: string; answers: Record<string, Record<string, Entry>>; started: unknown[]; writes: string[]; staleNext: boolean; live: boolean; finished: boolean; signals: { status: number; json: unknown } | null; signalReads: { question_id: string }[]; acceptBodies: unknown[]; signalHold: Promise<void> | null }
const fake = (): Fake => ({ rev: 1, status: "active", answers: {}, started: [], writes: [], staleNext: false, live: false, finished: false, signals: null, signalReads: [], acceptBodies: [], signalHold: null });
const sessionJson = (f: Fake) => ({ id: SID, created_by: REPO, status: f.status, manifest_id: "prd", manifest_version: "1", repo_id: REPO, setup_id: null, project_draft_id: null, rev: f.rev, answers: f.answers, started_at: "2026-11-28T10:00:00.000Z", finished_at: null, updated_at: "2026-11-28T10:00:00.000Z" });
const left = (f: Fake) => ["alpha", "beta"].filter((s) => !Object.values(f.answers[s] ?? {}).some((a) => a.status === "answered"));
// The document the fake serves: the same shape of text the server's renderer writes (headings, bold prompts, the not-answered line, the open questions).
const SECS = [
  { section_id: "alpha", heading: "Alpha heading", required: true, question_ids: ["alpha_one", "alpha_two"] },
  { section_id: "beta", heading: "Beta heading", required: true, question_ids: ["beta_one"] },
  { section_id: "gamma", heading: "Gamma heading", required: false, question_ids: ["gamma_one"] },
];
const prdJson = (f: Fake) => {
  const parts: string[] = [];
  const open: string[] = [];
  for (const sec of SECS) {
    parts.push(`## ${sec.heading}`);
    const blocks: string[] = [];
    for (const q of QS.filter((x) => x.section_id === sec.section_id)) {
      const a = f.answers[sec.section_id]?.[q.question_id];
      if (a?.status === "not_sure") open.push(`- ${sec.heading}: ${q.prompt}`);
      if (a?.status === "answered" && a.text) blocks.push(`**${q.prompt}**`, a.text, "_Source: your answer_");
    }
    parts.push(...(blocks.length ? blocks : ["_Not answered._"]));
  }
  if (open.length) parts.push("## Open questions", open.join("\n"));
  return { session_id: SID, rev: f.rev, status: f.status, markdown: parts.join("\n\n") + "\n", title: "Product requirements", unanswered_required: left(f), finish_ready: left(f).length === 0, sections: SECS };
};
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
  await page.route((u) => u.pathname === `/api/v1/repos/${REPO}/new-project-interview`, (route) => { f.started.push(route.request().postDataJSON()); f.live = true; return route.fulfill({ status: 201, json: { setup_id: SETUP, session: sessionJson(f) } }); });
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
    if (slug === "prd") return route.fulfill({ json: prdJson(f) });
    if (slug === "signals") {
      // The repository's suggestions. By default the repository is on the write App only, so the panel is hidden and every earlier spec is unchanged.
      const want = route.request().postDataJSON() as { facts_target: { question_id: string } };
      f.signalReads.push(want.facts_target);
      if (f.signalHold) await f.signalHold;
      return route.fulfill(f.signals ?? { status: 200, json: { outcome: "skipped", reason: "write_app_only", note: "This repository is connected with write access only, so we skip suggestions from it.", facts: [], suggestions: [] } });
    }
    const b = route.request().postDataJSON() as { rev: number; section_id: string; question_id: string; text?: string };
    f.writes.push(slug);
    if (f.staleNext) { f.staleNext = false; f.rev += 1; return route.fulfill(err(409, "stale_rev", { current_rev: f.rev })); }
    if (b.rev !== f.rev) return route.fulfill(err(409, "stale_rev", { current_rev: f.rev }));
    if (slug === "finish") { f.status = "finished"; f.finished = true; f.rev += 1; return route.fulfill({ json: { session: sessionJson(f), project_draft_id: SETUP } }); }
    // Accepting names a suggestion by id; the server writes ITS stored text, never the client's.
    if (slug === "signals/accept") {
      const ab = b as { suggestion_id?: string; text?: string };
      const hit = ((f.signals?.json as { suggestions?: { id: string; text: string }[] } | undefined)?.suggestions ?? []).find((x) => x.id === ab.suggestion_id);
      f.acceptBodies.push({ ...b });
      if (!hit || ab.text !== undefined) return route.fulfill(err(422, "invalid_input"));
      b.text = hit.text;
    }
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
  expect(f.started).toEqual([{ manifest_id: "prd", manifest_version: "1" }]);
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
  expect(f.writes).toEqual(["answer", "skip", "not-sure", "skip", "answer"]);
  await t(page, "pi-finish").click();
  await expect(t(page, "pi-finish-screen")).toBeVisible(); // Finish is its own screen; nothing is written until "Send to plan review"
  expect(f.writes).toEqual(["answer", "skip", "not-sure", "skip", "answer"]);
  await spyOpen(page); // on a phone the plan review's window would cover this one
  await t(page, "pi-send").click();
  await expect(t(page, "pi-done")).toBeVisible();
  expect(f.writes.at(-1)).toBe("finish");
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

// ── D#291 PI-7b: the preview, click-to-edit, the Finish screen ──────────────────────────────────────────────────────────────────────────────────────────────
const tab = async (page: Page, id: "flow" | "preview") => { const b = t(page, "pi-tab-" + id); if (await b.isVisible()) await b.click(); }; // a phone shows one pane; a wide window shows both
const doc = (page: Page) => t(page, "pi-doc");
const notAnswered = (page: Page) => doc(page).locator("em", { hasText: "Not answered." });
const spyOpen = (page: Page) => page.evaluate(() => { const w = window as unknown as { __opened: unknown[]; FULCWM: { open: (id: string, arg?: unknown) => void } }; w.__opened = []; w.FULCWM.open = (id, arg) => { w.__opened.push([id, arg]); }; });
const opened = (page: Page) => page.evaluate(() => (window as unknown as { __opened: unknown[] }).__opened);

test("the preview is the server's document: 3 not-answered sections at the start, one fewer after an answer, and Open questions after a not-sure", async ({ page }) => {
  const f = fake();
  const problems = await boot(page, f);
  await start(page);
  await expect(t(page, "pi-preview")).toHaveCount(1);
  await expect(notAnswered(page)).toHaveCount(3);
  await expect(doc(page).locator("h4")).toHaveCount(3);
  expect(await doc(page).textContent()).not.toContain("First alpha prompt"); // a question nobody answered is not in the document
  await t(page, "pi-text").fill("<b>x</b> literal");
  await t(page, "pi-save").click();
  await expect(notAnswered(page)).toHaveCount(2);
  await expect(doc(page).locator("strong", { hasText: "First alpha prompt?" })).toHaveCount(1);
  await expect(doc(page).locator("b")).toHaveCount(0); // model or person text never becomes markup
  expect(await doc(page).textContent()).toContain("<b>x</b> literal");
  await t(page, "pi-skip").click();
  await t(page, "pi-not-sure").click(); // beta_one
  await expect(doc(page).locator("h4", { hasText: "Open questions" })).toHaveCount(1);
  expect(await doc(page).textContent()).toContain("Beta heading: Beta prompt?");
  expect(await win(page).innerText()).not.toMatch(PLACEHOLDER);
  expect(problems).toEqual([]);
});

test("click-to-edit changes the answer through an edit write, walks the section's questions, and never writes free Markdown", async ({ page }) => {
  const f = fake();
  await boot(page, f);
  await start(page);
  await t(page, "pi-text").fill("First");
  await t(page, "pi-save").click(); // alpha_one answered; the walk is on alpha_two
  await tab(page, "preview");
  await t(page, "pi-edit-alpha").click();
  await expect(t(page, "pi-editing")).toBeVisible();
  await expect(t(page, "pi-count")).toHaveText("Question 1 of 4");
  await expect(t(page, "pi-text")).toHaveValue("First");
  await expect(t(page, "pi-back")).toHaveCount(0); // the Back trail is not used while editing
  await t(page, "pi-text").fill("Changed");
  await t(page, "pi-save").click();
  expect(f.writes).toEqual(["answer", "edit"]);
  expect(f.answers.alpha!.alpha_one!.text).toBe("Changed");
  await expect(t(page, "pi-count")).toHaveText("Question 2 of 4"); // the section's next question, still editing
  await expect(t(page, "pi-editing")).toBeVisible();
  await tab(page, "preview");
  await expect(doc(page)).toContainText("Changed");
  await tab(page, "flow");
  await t(page, "pi-edit-done").click();
  await expect(t(page, "pi-editing")).toHaveCount(0);
  await expect(t(page, "pi-count")).toHaveText("Question 2 of 4"); // back on the interview's own current question
  expect(f.writes).toEqual(["answer", "edit"]); // leaving wrote nothing
});

test("two tabs: an edit refused as stale keeps the draft, and a Finish refused as stale says so and Reload brings the screen back", async ({ page }) => {
  const f = fake();
  await boot(page, f);
  await start(page);
  await t(page, "pi-text").fill("First");
  await t(page, "pi-save").click();
  await expect(t(page, "pi-count")).toHaveText("Question 2 of 4");
  await tab(page, "preview");
  await t(page, "pi-edit-alpha").click();
  await expect(t(page, "pi-count")).toHaveText("Question 1 of 4");
  await expect(t(page, "pi-text")).toHaveValue("First");
  f.staleNext = true; // the other tab wrote in between
  await t(page, "pi-text").fill("Half of a change");
  await t(page, "pi-save").click();
  await expect(t(page, "pi-error")).toContainText("changed somewhere else");
  await expect(t(page, "pi-text")).toHaveValue("Half of a change");
  expect(f.answers.alpha!.alpha_one!.text).toBe("First"); // nothing was stored
  await t(page, "pi-reload").click();
  await expect(t(page, "pi-text")).toHaveValue("Half of a change");
  await t(page, "pi-save").click();
  expect(f.answers.alpha!.alpha_one!.text).toBe("Half of a change");
  await expect(t(page, "pi-count")).toHaveText("Question 2 of 4");
  await t(page, "pi-edit-done").click();
  // Fill the other required section, reach the Finish screen, then let "the other tab" change an answer before Send.
  await t(page, "pi-skip").click(); // alpha_two
  await expect(t(page, "pi-count")).toHaveText("Question 3 of 4");
  await t(page, "pi-text").fill("Beta");
  await t(page, "pi-save").click();
  await expect(t(page, "pi-count")).toHaveText("Question 4 of 4");
  await t(page, "pi-skip").click(); // gamma_one
  await expect(t(page, "pi-walk-over")).toBeVisible();
  await t(page, "pi-finish").click();
  await expect(t(page, "pi-finish-screen")).toBeVisible();
  await spyOpen(page);
  f.rev += 1;
  await t(page, "pi-send").click();
  await expect(t(page, "pi-error")).toContainText("changed somewhere else");
  expect(f.status).toBe("active"); // nothing finished
  await t(page, "pi-reload").click();
  await expect(t(page, "pi-walk-over")).toBeVisible();
  await t(page, "pi-finish").click();
  await t(page, "pi-send").click();
  await expect(t(page, "pi-done")).toBeVisible();
  expect(f.status).toBe("finished");
});

test("the Finish screen shows the title, each required section's state and the gap count, then sends to the plan review", async ({ page }) => {
  const f = fake();
  await boot(page, f);
  await start(page);
  await t(page, "pi-text").fill("First");
  await t(page, "pi-save").click();
  await expect(t(page, "pi-count")).toHaveText("Question 2 of 4");
  await t(page, "pi-skip").click(); // alpha_two
  await expect(t(page, "pi-count")).toHaveText("Question 3 of 4");
  await t(page, "pi-text").fill("Beta");
  await t(page, "pi-save").click();
  await expect(t(page, "pi-count")).toHaveText("Question 4 of 4");
  await t(page, "pi-skip").click(); // gamma_one: the one optional section stays unanswered
  await expect(t(page, "pi-walk-over")).toBeVisible();
  await spyOpen(page);
  await t(page, "pi-finish").click();
  await expect(t(page, "pi-fin-title")).toHaveText("Product requirements");
  await expect(t(page, "pi-req").locator("li")).toHaveCount(2);
  await expect(t(page, "pi-req").locator("li").first()).toHaveText("Alpha heading: answered");
  await expect(t(page, "pi-gaps")).toHaveText("1 section has no answer yet. You can fill them in during plan review.");
  await expect(t(page, "pi-send")).toBeEnabled();
  await t(page, "pi-fin-back").click();
  await expect(t(page, "pi-walk-over")).toBeVisible();
  await t(page, "pi-finish").click();
  await t(page, "pi-send").click();
  await expect(t(page, "pi-done")).toBeVisible();
  expect(await opened(page)).toEqual([["onboarding", { repo_id: REPO }]]); // the plan review of the setup lives in the onboarding app
  // The post-Finish view is read-only: the document and a link into the plan review, no edit and no save.
  await tab(page, "flow");
  await expect(t(page, "pi-done-title")).toHaveText("Product requirements");
  await expect(doc(page)).toContainText("First");
  await expect(win(page).locator("button", { hasText: /^Edit$/ })).toHaveCount(0);
  await expect(t(page, "pi-save")).toHaveCount(0);
  await t(page, "pi-open-plan").click();
  expect((await opened(page)).length).toBe(2);
});

test("Copy puts the document's Markdown on the clipboard and Download saves it as a .md file", async ({ page, context }, info) => {
  test.skip(info.project.name !== "desktop", "the clipboard permission is a desktop-browser fact");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const f = fake();
  await boot(page, f);
  await start(page);
  await t(page, "pi-text").fill("Copy me");
  await t(page, "pi-save").click();
  const want = prdJson(f).markdown;
  await t(page, "pi-copy").click();
  await expect(t(page, "pi-copy-note")).toHaveText("Copied.");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(want);
  expect(want).toContain("_Not answered._"); // the file keeps the Markdown, underscores included
  const [file] = await Promise.all([page.waitForEvent("download"), t(page, "pi-download").click()]);
  expect(file.suggestedFilename()).toBe("product-requirements.md");
  expect(readFileSync((await file.path())!, "utf8")).toBe(want);
});

test("at 390 px the preview is a tab: one pane at a time, and nothing scrolls sideways in either", async ({ page }, info) => {
  test.skip(info.project.name !== "phone", "a window is only full-width, and tabbed, in the phone layout");
  await page.setViewportSize({ width: 390, height: 800 });
  const f = fake();
  await boot(page, f);
  await start(page);
  await win(page).evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
  const m = () => t(page, "pi-app").evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth, doc: document.documentElement.scrollWidth <= document.documentElement.clientWidth }));
  await expect(t(page, "pi-tab-preview")).toBeVisible();
  await expect(t(page, "pi-preview")).toBeHidden(); // the flow tab is first
  await expect(t(page, "pi-prompt")).toBeVisible();
  const flow = await m();
  await t(page, "pi-tab-preview").click();
  await expect(t(page, "pi-preview")).toBeVisible();
  await expect(t(page, "pi-prompt")).toBeHidden();
  await expect(notAnswered(page)).toHaveCount(3);
  const prev = await m();
  for (const x of [flow, prev]) { expect(x.cw).toBeGreaterThan(0); expect(x.sw).toBeLessThanOrEqual(x.cw); expect(x.doc).toBe(true); }
  for (const box of await win(page).locator('[data-testid="pi-app"] button:visible').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().toJSON()))) expect(box.height).toBeGreaterThanOrEqual(44);
});

test("in a wide window the flow and the preview sit side by side and the tabs are gone", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "a desktop window is wide enough");
  await boot(page, fake());
  await start(page);
  await expect(t(page, "pi-tab-preview")).toBeHidden();
  await expect(t(page, "pi-preview")).toBeVisible();
  const [a, b] = await Promise.all([t(page, "pi-prompt").boundingBox(), t(page, "pi-preview").boundingBox()]);
  expect(b!.x).toBeGreaterThan(a!.x + a!.width - 1);
});

// ── D#291 PI-6c: the repository's suggestions beside the question ──────────────────────────────────────────────────────────────────────────────────────────
const sugg = (o: object = {}) => ({ id: "facts:0123abcd", kind: "facts", section_id: "alpha", question_id: "alpha_one", text: "A TypeScript project with a Postgres database.", source: "repo_signal", ...o });
const inferred = (suggestions: unknown[]) => ({ status: 200, json: { outcome: "inferred", reason: null, note: null, facts: [], suggestions } });
const panel = (page: Page) => t(page, "pi-sugg");

test("suggestions: a loading state, then the suggestion with its source, drawn as text and keyboard reachable", async ({ page }) => {
  const f = fake();
  let release!: () => void;
  f.signalHold = new Promise<void>((r) => { release = r; });
  f.signals = inferred([sugg(), sugg({ kind: "readme", text: "<b>Not bold</b> <img src=x onerror=alert(1)>" })]);
  const problems = await boot(page, f);
  await start(page);
  await expect(t(page, "pi-sugg-loading")).toBeVisible();
  await expect(panel(page)).toHaveAttribute("aria-busy", "true");
  release();
  await expect(t(page, "pi-sugg-list")).toBeVisible();
  await expect(panel(page)).toHaveAttribute("aria-busy", "false");
  expect(f.signalReads).toEqual([{ section_id: "alpha", question_id: "alpha_one" }]);
  await expect(t(page, "pi-sugg-text")).toHaveCount(2);
  // Markup in a suggestion is literal text: no element came of it.
  await expect(t(page, "pi-sugg-text").nth(1)).toHaveText("<b>Not bold</b> <img src=x onerror=alert(1)>");
  await expect(panel(page).locator("b, img, script")).toHaveCount(0);
  // The panel has a name, and each Accept is a named button reached by Tab.
  await expect(panel(page)).toHaveAccessibleName("Suggestions from your repository");
  await expect(t(page, "pi-sugg-accept-0")).toHaveAccessibleName(/Use this suggestion as my answer: Facts from your repository/);
  await t(page, "pi-text").focus();
  const seen: string[] = [];
  for (let i = 0; i < 12 && seen.length < 2; i++) {
    await page.keyboard.press("Tab");
    const id = await page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? "");
    if (id.startsWith("pi-sugg-accept-")) seen.push(id);
  }
  expect(seen).toEqual(["pi-sugg-accept-0", "pi-sugg-accept-1"]);
  expect(await page.evaluate(() => document.body.innerText)).not.toMatch(PLACEHOLDER);
  expect(problems).toEqual([]);
});

test("suggestions: Accept posts the suggestion as the answer at the revision on screen, then the next question reads its own", async ({ page }) => {
  const f = fake();
  f.signals = inferred([sugg()]);
  await boot(page, f);
  await start(page);
  await t(page, "pi-sugg-accept-0").click();
  await expect(t(page, "pi-count")).toHaveText("Question 2 of 4");
  expect(f.writes).toEqual(["signals/accept"]);
  expect(f.acceptBodies).toEqual([{ rev: 1, section_id: "alpha", question_id: "alpha_one", suggestion_id: "facts:0123abcd" }]);
  expect(f.answers.alpha.alpha_one.text).toBe("A TypeScript project with a Postgres database.");
  expect(f.signalReads.map((r) => r.question_id)).toEqual(["alpha_one", "alpha_two"]);
});

test("suggestions: a stale revision on Accept says so in words, keeps the draft, and Reload brings the panel back", async ({ page }) => {
  const f = fake();
  f.signals = inferred([sugg()]);
  await boot(page, f);
  await start(page);
  await t(page, "pi-text").fill("Half of a long answer");
  f.staleNext = true;
  await t(page, "pi-sugg-accept-0").click();
  await expect(t(page, "pi-error")).toContainText("changed somewhere else");
  await expect(t(page, "pi-error")).not.toContainText("SERVER WORDS");
  await expect(t(page, "pi-text")).toHaveValue("Half of a long answer");
  await t(page, "pi-reload").click();
  await expect(t(page, "pi-error")).toHaveText("");
  await expect(t(page, "pi-sugg-accept-0")).toBeVisible();
  await expect(t(page, "pi-text")).toHaveValue("Half of a long answer");
});

test("suggestions: empty, skipped-with-a-note and error each say so, and the walk goes on", async ({ page }) => {
  const f = fake();
  f.signals = inferred([]);
  await boot(page, f);
  await start(page);
  await expect(t(page, "pi-sugg-empty")).toContainText("Nothing in your repository");
  // The next question reads again; make that read a skip with a note, then an error.
  f.signals = { status: 200, json: { outcome: "skipped", reason: "not_connected", note: "This repository is no longer connected, so there are no suggestions from it.", facts: [], suggestions: [] } };
  await t(page, "pi-skip").click();
  await expect(t(page, "pi-count")).toHaveText("Question 2 of 4");
  await expect(t(page, "pi-sugg-note")).toHaveText("This repository is no longer connected, so there are no suggestions from it.");
  f.signals = { status: 503, json: { error: { code: "interview_unconfigured", message: "SERVER WORDS", request_id: "r" } } };
  await t(page, "pi-skip").click();
  await expect(t(page, "pi-count")).toHaveText("Question 3 of 4");
  await expect(t(page, "pi-sugg-error")).toContainText("not set up here yet");
  await expect(t(page, "pi-sugg-error")).not.toContainText("SERVER WORDS");
  await expect(t(page, "pi-save")).toBeEnabled();
  f.signals = inferred([sugg({ section_id: "beta", question_id: "beta_one" })]);
  await t(page, "pi-sugg-retry").click();
  await expect(t(page, "pi-sugg-accept-0")).toBeVisible();
});

test("suggestions: a repository on the write App only hides the panel", async ({ page }) => {
  await boot(page, fake()); // the default answer of the fake is write_app_only
  await start(page);
  await expect(panel(page)).toBeHidden();
  await expect(t(page, "pi-sugg-note")).toHaveCount(0);
});

test("suggestions: at phone, tablet and desktop widths nothing scrolls sideways and every control is at least 44px", async ({ page }) => {
  const f = fake();
  f.signals = inferred([sugg({ text: "x".repeat(300) }), sugg({ kind: "readme", text: "A README line\n".repeat(30) })]);
  await boot(page, f);
  await start(page);
  await expect(t(page, "pi-sugg-list")).toBeVisible();
  await win(page).evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
  const m = await t(page, "pi-app").evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth, doc: document.documentElement.scrollWidth <= document.documentElement.clientWidth }));
  expect(m.cw).toBeGreaterThan(0);
  expect(m.sw).toBeLessThanOrEqual(m.cw);
  expect(m.doc).toBe(true);
  for (const box of await panel(page).locator("button:visible").evaluateAll((els) => els.map((e) => e.getBoundingClientRect().toJSON()))) expect(box.height).toBeGreaterThanOrEqual(44);
});
