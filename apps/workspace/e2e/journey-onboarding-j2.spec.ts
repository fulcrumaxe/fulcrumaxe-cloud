// apps/workspace/e2e/journey-onboarding-j2.spec.ts
//
// D#845 ON-17b: journey J2, a new project (v0 §J: Create, interview, approve). Every step acts through the app's own controls and reads the result back after a reload: Create (the form, then GitHub's
// authorization, which a dry run answers with a redirect back), place the new repo, the project interview (answer one question, finish, send to plan review), approve the draft, merge the install PR,
// Live, then Remove as the undo. Numbers: the PRD is the first commit on main, Discussions equal the plan's rows, seconds to Live. The first commit is GitHub's to say: a dry run takes it from the
// mock (`fixture`), a live run reads `J2.first_commit_path` from JOURNEY_MACHINE_FILE (the first path of `gh api repos/<repo>/commits`, written by the Team Lead). Live: JOURNEY_NEW_REPO_NAME
// (the name the Create form is given, in the owner the app offers). The interview needs the template bundle (`FX_INTERVIEW_MANIFESTS_FILE`); without it the door says so and this journey stops there.
import { test, expect, type Page } from "@playwright/test";
import { waitForDesktop } from "./helpers/boot";
import { LIVE, PR_NUMBER, REPO, WAIT, api, gate, ledger, machineNumber, openApp, say } from "./helpers/onboarding-journey";
import { MockNew, NEW_REPO } from "./helpers/onboarding-new";

const J = "J2";
const mock = new MockNew();
const repoName = LIVE ? process.env.JOURNEY_NEW_REPO_NAME ?? "" : NEW_REPO.name.split("/")[1];
const OB = `#windows-container .fulc-window[data-app-id="onboarding"]`;
const PI = `#windows-container .fulc-window[data-app-id="project-interview"]`;
const ob = (page: Page, id: string) => page.locator(`${OB} [data-testid="${id}"]`);
const pi = (page: Page, id: string) => page.locator(`${PI} [data-testid="${id}"]`);
const eng = (page: Page, step: string) => page.locator(`${OB} [data-testid="ob-engine-${step}"]`);
const secs = (from: number) => Math.round(((Date.now() - from) / 1000) * 10) / 10;
const ANSWER = "A small tool that turns a team's open questions into a weekly plan.";
let baseURL = "";
let before = 0;

async function reload(page: Page) {
  await page.reload();
  await waitForDesktop(page);
  await openApp(page, "onboarding");
}
const discussions = async (page: Page) => (await api(page, "GET", "/api/v1/discussions?limit=100")).body.data.length as number;

test.describe.configure({ mode: "serial" });
test.beforeAll(async ({}, info) => {
  baseURL = String(info.project.use.baseURL ?? "");
  gate(baseURL);
  if (LIVE && repoName === "") throw new Error("a live J2 needs JOURNEY_NEW_REPO_NAME, the name the Create form is given for a throwaway repo");
});
test.beforeEach(async ({ page }) => {
  if (!LIVE) {
    await mock.install(page);
    // GitHub's authorization page, answered as GitHub does when the person approves: a redirect back to the app with the repo made.
    await page.route("https://github.com/**", (route) => { mock.created = true; return route.fulfill({ status: 302, headers: { location: new URL(`/?create=ok&repo=${REPO.id}`, baseURL).href } }); });
  }
  await page.goto("/");
  await waitForDesktop(page);
});
test.afterAll(() => mock.dispose());

test("J2.1 Create a new project, then place it: it is new, and the plan step waits for the interview", async ({ page }) => {
  await openApp(page, "onboarding");
  before = await discussions(page);
  await expect(eng(page, "project")).toHaveAttribute("data-state", "active");
  await ob(page, "ob-pick-create").click();
  await expect(ob(page, "ob-pick-heading")).toHaveText("Create a new project");
  await ob(page, "ob-pick-name").fill(repoName);
  // GitHub's page, and back with ?create=ok: the new repo is selected as new, and the address is cleaned.
  if (LIVE) say(J, "MANUAL STEP: approve the repo on GitHub's page (the owner's test account); this run waits for the return to the app");
  await Promise.all([page.waitForNavigation({ url: (u) => u.origin === new URL(baseURL).origin && u.search.includes("create="), timeout: WAIT }), ob(page, "ob-pick-continue").click()]);
  await waitForDesktop(page);
  await openApp(page, "onboarding");
  await expect(ob(page, "ob-pick-vis-line")).toContainText("new repo");
  expect(new URL(page.url()).search).toBe("");
  if (!LIVE) expect(mock.intents).toEqual([{ owner_gh_id: NEW_REPO.owner.gh_id, name: repoName, visibility: "private", auto_init: false }]);
  await ob(page, "ob-pick-confirm").click();
  await expect(eng(page, "project")).toHaveAttribute("data-state", "done");
  await reload(page);
  await expect(eng(page, "plan")).toHaveAttribute("data-state", "active");
  // A new project has no survey to run: the door into the interview is what the plan step offers.
  await expect(ob(page, "ob-survey-start")).toHaveCount(0);
  await expect(ob(page, "ob-interview-door")).toHaveAttribute("data-state", "start");
  ledger(J, "new_project_setup_kind", "new", "api");
});

test("J2.2 the interview: answer a question, finish, and the plan review shows the interview's draft, and a reload reads it back", async ({ page }) => {
  await openApp(page, "onboarding");
  await ob(page, "ob-interview-start").click();
  await expect(page.locator(PI)).toBeVisible();
  await pi(page, "pi-start").click();
  await expect(pi(page, "pi-prompt")).toBeVisible();
  await pi(page, "pi-text").fill(ANSWER);
  await pi(page, "pi-save").click();
  await pi(page, "pi-finish").click();
  await pi(page, "pi-send").click();
  const plan = ob(page, "ob-plan");
  await expect(plan).toHaveAttribute("data-source", "interview", { timeout: WAIT });
  await expect(ob(page, "ob-plan-from-interview")).toHaveText("Drafted from your project interview.");
  await expect(ob(page, "ob-plan-prd")).toHaveValue(new RegExp(ANSWER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  await reload(page);
  await expect(plan).toHaveAttribute("data-source", "interview");
  await expect(ob(page, "ob-plan-prd")).toHaveValue(new RegExp(ANSWER.slice(0, 20)));
  const rows = await ob(page, "ob-plan-row").count();
  expect(rows).toBeGreaterThanOrEqual(1);
  ledger(J, "plan_source", "interview", "ui");
  ledger(J, "plan_rows", rows);
});

test("J2.3 approve, merge the install PR, Live: the PRD is the first commit on main and Discussions equal the plan's rows", async ({ page }) => {
  await openApp(page, "onboarding");
  // The plan review loads after the window opens; count the kept rows only once it has drawn them.
  await expect(ob(page, "ob-plan")).toHaveAttribute("data-stage", "ready", { timeout: WAIT });
  const kept = await ob(page, "ob-plan-keep").evaluateAll((els) => els.filter((e) => (e as HTMLInputElement).checked).length);
  await ob(page, "ob-plan-approve").click();
  await expect(eng(page, "plan")).toHaveAttribute("data-state", "done");
  await expect(eng(page, "install")).toHaveAttribute("data-state", "active");
  await expect(page.locator(`${OB} [data-testid="ob-engine-line"]`).filter({ hasText: /^Review and merge the install PR #\d+$/ })).toHaveCount(1, { timeout: WAIT });
  await expect(ob(page, "ob-install")).toHaveAttribute("data-stage", "ready");
  expect(await ob(page, "ob-install-cat").filter({ hasText: "plan" }).count()).toBeGreaterThan(0);
  const from = Date.now();
  await ob(page, "ob-install-merge").click();
  await expect(ob(page, "ob-install-merge")).toHaveCount(0);
  await reload(page);
  await expect(eng(page, "live")).toHaveAttribute("data-state", "done", { timeout: 180_000 + 10_000 });
  const live = secs(from);
  ledger(J, "merge_to_live_s", live);
  expect(live).toBeLessThanOrEqual(180);
  const made = (await discussions(page)) - before;
  ledger(J, "discussions_created", made, "api");
  ledger(J, "rows_kept", kept);
  expect(made).toBe(kept);
  const first = String(machineNumber(J, "first_commit_path", mock.firstCommitPath()));
  expect(first).toBe("docs/PRD.md");
  if (!LIVE) expect(PR_NUMBER).toBeGreaterThan(0);
});

test("J2.4 undo: Remove deletes the sandbox and the new repo is back in the pick list, still a repo", async ({ page }) => {
  await openApp(page, "repos");
  const win = `#windows-container .fulc-window[data-app-id="repos"]`;
  await page.locator(`${win} [data-testid="repos-open"]`).filter({ hasText: repoName }).click();
  await page.locator(`${win} [data-testid="repos-remove-open"]`).click();
  const sheet = (id: string) => page.locator(`[data-testid="repos-remove-dialog"] [data-testid="${id}"]`);
  await sheet("repos-remove-confirm").click();
  await expect(sheet("repos-remove-done")).toHaveText("Removed.");
  await sheet("repos-remove-cancel").click();
  await expect(async () => {
    await reload(page);
    await expect(eng(page, "project")).toHaveAttribute("data-state", "active");
    await expect(ob(page, "ob-pick-repo").filter({ hasText: repoName })).toHaveCount(1);
  }).toPass({ timeout: WAIT, intervals: [1000] });
  ledger(J, "repo_in_pick_list", true);
  expect(mock.failures).toEqual([]);
});
