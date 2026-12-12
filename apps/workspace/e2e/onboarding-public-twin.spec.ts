// apps/workspace/e2e/onboarding-public-twin.spec.ts
//
// D#845 FU-479, on the built cloud dist behind fixture-server.mjs: a PUBLIC repo's install is refused because the engine installs into a private twin. The Install-the-engine step then draws the
// same twin offer the project picker draws ("Make a private twin (recommended)"), whether the refusal came from Approve or from the failed step's Try again. Every API answer is a page.route() mock
// shaped like the real route's; nothing reaches GitHub. Desktop, tablet and phone all run every test (the config's three projects).

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { bootToDesktop } from "./helpers/boot";
import { engineTrack, withEngine } from "./helpers/onboarding-body";

const DIR = dirname(fileURLToPath(import.meta.url));
const fx = (...p: string[]) => JSON.parse(readFileSync(join(DIR, "..", "..", "..", "packages", "api", "fixtures", "v1", ...p), "utf8"));
const PLANS = JSON.parse(readFileSync(join(DIR, "plans-fixture.json"), "utf8"));
const PLACEHOLDER = /\b(null|undefined|nan)\b/i;
const PUB = "22222222-2222-4222-8222-222222222222";
const SETUP = "44444444-4444-4444-8444-444444444444";
const DRAFT = "66666666-6666-4666-8666-666666666666";
const MAKE_TEXT = "We'll create acme/site-private, copy your code into it, and run the engine there. Plans, Discussions and work stay private. Merged work comes back to acme/site as a pull request you merge.";
const REFUSAL = "This repo is public, so the engine installs into its private repo instead. Set that up first, then start the install again.";

interface Mock { retryOk: boolean; path: "approve" | "retry"; log: string[]; picker: "public" | "private"; twinsOff: boolean; created: boolean; steps: Json[] }
type Json = Record<string, unknown>
const RUNNER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const RUNNER_B = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
const MACHINES = [
  { runner_id: RUNNER_A, name: "build-box-1", github_login: "acme", fits: "login", last_seen_at: "2026-12-12T09:00:00.000000Z" },
  { runner_id: RUNNER_B, name: "laptop", github_login: "acme", fits: "login", last_seen_at: "2026-12-12T10:00:00.000000Z" },
];
const request = (over: Json = {}): Json => ({ id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1", phase: "waiting", step: null, machine: { runner_id: RUNNER_B, name: "laptop" }, github_account: { login: "acme", id: 77 }, target: { owner: "acme", name: "site-private" }, failure_code: null, failure_message: null, repo_created: false, private_full_name: null, twin_id: null, record_result: null, created_at: "2026-12-12T10:00:00.000000Z", updated_at: "2026-12-12T10:00:00.000000Z", ...over });
const json = (route: import("@playwright/test").Route, body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

async function setup(page: Page, m: Mock) {
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push(e.message));
  page.on("request", (r) => { const u = new URL(r.url()); if (r.method() !== "GET" && /\/(twin|draft|install)/.test(u.pathname)) m.log.push(`${r.method()} ${u.pathname} ${r.postData() ?? ""}`); });
  await page.route("**/api/cloud/auth/me", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), workspace_access: "no_subscription", is_admin: true } });
  });
  await page.route((u) => u.pathname === "/api/v1/onboarding", (route) => {
    const retry = m.path === "retry";
    const states = retry ? { machine: "done", claude: "done", github_app: "done", project: "done", plan: "done", install: m.retryOk ? "active" : "failed" } : { machine: "done", claude: "done", github_app: "done", project: "done", plan: "active" };
    const body = withEngine(fx("getOnboarding", "200-new.json"), engineTrack(states, { tier: "microvm", code: "deps_failed" }));
    const setupRow = { id: SETUP, phase: retry ? "install" : "plan", state: retry ? (m.retryOk ? "started" : "failed") : "ok", survey_run_id: null, repo_id: PUB, kind: "new" };
    return route.fulfill({ json: { ...body, tracks: [body.tracks[0], { ...body.tracks[1], setup: setupRow }] } });
  });
  await page.route("**/api/plans", (route) => route.fulfill({ json: { ...PLANS, viewer: { is_owner: true, partner_billed: false } } }));
  await page.route((u) => u.pathname === "/api/runners", (route) => json(route, { runners: [] }));
  await page.route((u) => u.pathname === "/api/machines", (route) => json(route, { machines: [] }));
  await page.route((u) => u.pathname === "/api/runners/repos/picker", (route) => json(route, { repos: [{ id: PUB, name: "acme/site", visibility: m.picker, active_preset: null }], owners: [{ gh_id: 77, login: "acme" }] }));
  await page.route((u) => u.pathname === `/api/v1/repos/${PUB}/twin`, (route) => (m.twinsOff ? json(route, { error: { code: "not_configured", message: "SERVER WORDS", request_id: "r" } }, 503) : json(route, { twin: null })));
  await page.route((u) => u.pathname === `/api/v1/repos/${PUB}/twin-create`, (route) => {
    if (route.request().method() === "POST") { m.created = true; return json(route, { request_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1", job_id: "cccccccc-cccc-4ccc-8ccc-ccccccccccc1" }); }
    const next = m.created ? (m.steps.length > 1 ? m.steps.shift()! : m.steps[0]) : null;
    return json(route, { request: next, owner: "acme", machines: MACHINES });
  });
  await page.route("https://github.com/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<title>github</title>" }));
  await page.route((u) => u.pathname === `/api/v1/setups/${SETUP}/install/retry`, (route) => (m.retryOk ? json(route, { job_id: "j2", attempt: 2 }) : json(route, { error: { code: "public_repo", message: "SERVER WORDS", request_id: "r" } }, 409)));
  await page.route((u) => u.pathname.startsWith(`/api/v1/setups/${SETUP}/draft`), (route) => {
    if (route.request().method() === "GET") return json(route, { setup: { phase: "plan", state: "ok" }, draft: { id: DRAFT, version: 4, source: "survey", status: "draft", prd_md: "# Plan\n\nBuild the thing.", roadmap: [{ row_key: "A1", title: "Row A1", summary: "Does A1", size: "S", depends_on: [], keep: true }], created_at: "2026-11-24T10:00:00.000Z" }, review_mode: "standard" });
    return json(route, { approved: true, draft_id: DRAFT, version: 4, review_mode: "standard", install: null, gate: null, install_error: { code: "public_repo", message: "SERVER WORDS" } });
  });
  return problems;
}
const ob = (page: Page) => page.locator('.fulc-window[data-app-id="onboarding"]');
const install = (page: Page) => ob(page).locator('[data-testid="ob-engine-install"]');
const tw = (page: Page, id: string) => install(page).locator(`[data-testid="ob-twin-${id}"]`);
const boot = async (page: Page, m: Mock) => { const problems = await setup(page, m); await bootToDesktop(page); return problems; };
const noOverflow = async (page: Page) => {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  expect(await ob(page).locator('[data-testid="ob-app"]').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
};
const mock = (o: Partial<Mock> = {}): Mock => ({ retryOk: false, path: "approve", log: [], picker: "public", twinsOff: false, created: false, steps: [request({ phase: "working", step: "clone" }), request({ phase: "failed", step: "push", failure_code: "push_failed", repo_created: true, private_full_name: "acme/site-private" })], ...o });

test.describe("a public repo's install offers the private twin (D#845 FU-479)", () => {
  test("Approve refused with public_repo: the Install-the-engine step shows the twin offer; two machines are listed, the newest is chosen, one create goes to it and its failure is explained", async ({ page }) => {
    const m = mock();
    const problems = await boot(page, m);
    await expect(install(page).locator('[data-testid="ob-twin-make"]')).toHaveCount(0); // nothing before the refusal
    await ob(page).locator('[data-testid="ob-plan-approve"]').click();
    await expect(ob(page).locator('[data-testid="ob-plan-result"]')).toContainText(REFUSAL.replace(" Set that up first, then start the install again.", ""));
    await expect(tw(page, "make")).toHaveText("Make a private twin (recommended)");
    await expect(tw(page, "make-text")).toHaveText(MAKE_TEXT);
    await expect(tw(page, "stay")).toBeVisible();
    expect(await install(page).innerText()).not.toMatch(PLACEHOLDER);
    expect(await install(page).innerText()).not.toContain("SERVER WORDS");
    await tw(page, "make").click();
    await expect(tw(page, "heading")).toBeFocused();
    await expect(tw(page, "name")).toHaveValue("site-private");
    await expect(tw(page, "machine")).toHaveCount(2);
    await expect(tw(page, "machine").nth(1)).toBeChecked(); // laptop was heard most recently
    await expect(tw(page, "target")).toHaveText("laptop will make the private repo acme/site-private as the GitHub account acme.");
    await tw(page, "machine").nth(0).check();
    await expect(tw(page, "target")).toHaveText("build-box-1 will make the private repo acme/site-private as the GitHub account acme.");
    await tw(page, "machine").nth(1).check();
    expect(m.log.filter((l) => l.includes("/twin"))).toEqual([]);
    await noOverflow(page);
    await tw(page, "create").click();
    expect(m.log.filter((l) => l.includes("/twin"))).toEqual([`POST /api/v1/repos/${PUB}/twin-create {"runner_id":"${RUNNER_B}","owner":"acme","name":"site-private"}`]);
    await expect(tw(page, "heading")).toHaveText("The private twin wasn't made", { timeout: 20_000 });
    await expect(tw(page, "step")).toHaveText(["Check the GitHub sign-inDone", "Copy your public codeDone", "Create the private repoDone", "Put your code in itStopped"]);
    await expect(tw(page, "failure")).toContainText("The private repo acme/site-private was created, but copying your code into it stopped.");
    await expect(tw(page, "repo-exists")).toContainText("we never delete a repo");
    await expect(tw(page, "retry")).toHaveCount(0); // the repo exists: the same name would be refused
    expect(await install(page).innerText()).not.toMatch(PLACEHOLDER);
    expect(await install(page).innerText()).not.toContain("SERVER WORDS");
    await noOverflow(page);
    await tw(page, "another-name").click();
    await expect(tw(page, "name")).toHaveValue("site-private-2");
    expect(problems).toEqual([]);
  });

  test("with no eligible machine the offer shows the plain steps and no Create button", async ({ page }) => {
    const m = mock({ path: "retry" });
    await boot(page, m);
    await page.route((u) => u.pathname === `/api/v1/repos/${PUB}/twin-create`, (route) => json(route, { request: null, owner: "acme", machines: [] }));
    await install(page).locator('[data-testid="ob-engine-retry_install"]').click();
    await tw(page, "make").click();
    await expect(tw(page, "heading")).toHaveText("Connect a machine to make the private twin");
    await expect(tw(page, "no-machine-steps").locator("li")).toHaveCount(3);
    await expect(tw(page, "create")).toHaveCount(0);
    await expect(tw(page, "name")).toHaveCount(0);
    await noOverflow(page);
  });

  test("a failed install step's Try again refused with public_repo shows the same offer in that step, with the refusal in words", async ({ page }) => {
    const m = mock({ path: "retry" });
    const problems = await boot(page, m);
    await expect(tw(page, "make")).toHaveCount(0);
    await install(page).locator('[data-testid="ob-engine-retry_install"]').click();
    await expect(install(page)).toContainText(REFUSAL);
    await expect(tw(page, "make")).toHaveText("Make a private twin (recommended)");
    await expect(tw(page, "stay")).toBeVisible();
    expect(await install(page).innerText()).not.toMatch(PLACEHOLDER);
    expect(await install(page).innerText()).not.toContain("SERVER WORDS");
    await noOverflow(page);
    expect(problems).toEqual([]);
  });

  test("a successful Try again afterwards takes the twin offer away again", async ({ page }) => {
    const m = mock({ path: "retry" });
    await boot(page, m);
    await install(page).locator('[data-testid="ob-engine-retry_install"]').click();
    await expect(tw(page, "make")).toBeVisible();
    m.retryOk = true; // the person made the private repo; the next install attempt is accepted
    await install(page).locator('[data-testid="ob-engine-retry_install"]').click();
    await expect(install(page)).toHaveAttribute("data-state", "active");
    await expect(tw(page, "make")).toHaveCount(0);
    await expect(page.locator('[data-testid="ob-public-twin-host"]')).toHaveCount(0);
  });

  test("Stay public-only takes the card away and sends nothing; with twins off (503) no card is drawn and the refusal's words stay", async ({ page }) => {
    const m = mock({ path: "retry" });
    await boot(page, m);
    await install(page).locator('[data-testid="ob-engine-retry_install"]').click();
    await tw(page, "stay").click();
    await expect(tw(page, "make")).toHaveCount(0);
    expect(m.log.filter((l) => l.includes("/twin"))).toEqual([]);
  });

  test("with twins off no card is drawn and the refusal's words stay", async ({ page }) => {
    await boot(page, mock({ path: "retry", twinsOff: true }));
    await install(page).locator('[data-testid="ob-engine-retry_install"]').click();
    await expect(install(page)).toContainText(REFUSAL);
    await expect(tw(page, "make")).toHaveCount(0);
  });
});
