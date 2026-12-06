// apps/workspace/e2e/journey-onboarding-j1b.spec.ts
//
// D#845 ON-17b: journey J1b, personal identity, on the J1 project (v0.1 §J). Through the Repos app's own controls: switch to `personal` through the dialog (the box must be ticked, the warning is shown
// once), reload and read it back, then switch back (no dialog) and read that back too. What GitHub and the machine know are not on the page: who wrote the engine's next PR after each switch, and how
// often the sentinel token is in the VM's disk and snapshot files. A dry run takes them from the mock (`fixture`); a live run reads `J1b.pr_author_personal`, `J1b.pr_author_app`, `J1b.person_login`,
// `J1b.app_login` and `J1b.sentinel_hits` from JOURNEY_MACHINE_FILE. Live: JOURNEY_REPO is the J1 project's name. Steps: e2e/journeys/onboarding.md.
import { test, expect, type Page } from "@playwright/test";
import { waitForDesktop } from "./helpers/boot";
import { LIVE, REPO, api, gate, ledger, machineNumber, openApp } from "./helpers/onboarding-journey";
import { BOT, MockIdentity, PERSON, SENTINELS } from "./helpers/onboarding-b";

const J = "J1b";
const mock = new MockIdentity();
const repoName = LIVE ? process.env.JOURNEY_REPO ?? "" : REPO.name;
const WIN = `#windows-container .fulc-window[data-app-id="repos"]`;
const r = (page: Page, id: string) => page.locator(`${WIN} [data-testid="${id}"]`);
const dialog = (page: Page, id: string) => page.locator(`[data-testid="repos-identity-dialog"] [data-testid="${id}"]`);
/** The repo's identity as the cloud answers it, read from the API. */
const identity = async (page: Page) => {
  const repos = (await api(page, "GET", "/api/v1/repos")).body.data as Array<{ id: string; full_name: string }>;
  const id = repos.find((x) => x.full_name === repoName)?.id;
  expect(id, `the repo list has no ${repoName}`).toBeTruthy();
  return (await api(page, "GET", `/api/v1/repos/${id}/github-identity`)).body.github_identity as string;
};
/** The Repos app on the project, after a boot or a reload. */
async function repos(page: Page) {
  await openApp(page, "repos");
  await r(page, "repos-open").filter({ hasText: repoName }).click();
  await expect(r(page, "repos-identity-line")).toBeVisible();
}
async function reload(page: Page) {
  await page.reload();
  await waitForDesktop(page);
  await repos(page);
}

test.describe.configure({ mode: "serial" });
test.beforeAll(async ({}, info) => {
  gate(String(info.project.use.baseURL ?? ""));
  if (LIVE && repoName === "") throw new Error("a live J1b needs JOURNEY_REPO, the J1 project (owner/name)");
});
test.beforeEach(async ({ page }) => {
  if (!LIVE) await mock.install(page);
  await page.goto("/");
  await waitForDesktop(page);
});
test.afterAll(() => mock.dispose());

test("J1b.1 switch to personal through the ticked dialog, with the warning shown once, and read it back after a reload", async ({ page }) => {
  await repos(page);
  await expect(r(page, "repos-identity-line")).toHaveText("Using the fulcrumaxe app on GitHub");
  await r(page, "repos-identity-button").click();
  const warning = dialog(page, "repos-identity-text").filter({ hasText: "It can reach every repo your GitHub account can reach" });
  await expect(warning).toHaveCount(1);
  ledger(J, "warning_matches", await warning.count());
  // The box gates the confirm: pressed unticked, it sends nothing and the identity is still the app's.
  await expect(dialog(page, "repos-identity-confirm")).toHaveAttribute("aria-disabled", "true");
  await dialog(page, "repos-identity-confirm").click({ force: true });
  expect(await identity(page)).toBe("app");
  await dialog(page, "repos-identity-tick").check();
  await expect(dialog(page, "repos-identity-confirm")).toHaveAttribute("aria-disabled", "false");
  await dialog(page, "repos-identity-confirm").click();
  await expect(r(page, "repos-identity-line")).toHaveText("Acting as you on GitHub (all your repos)");
  await reload(page);
  await expect(r(page, "repos-identity-line")).toHaveAttribute("data-identity", "personal");
  await expect(r(page, "repos-identity-button")).toHaveText("Switch back to the fulcrumaxe app");
  expect(await identity(page)).toBe("personal");
  ledger(J, "identity_after_reload", "personal", "api");
});

test("J1b.2 the engine's next PR is authored by the person, and the sentinel token is on no VM disk or snapshot", async ({ page }) => {
  if (!LIVE) mock.openPr();
  const who = LIVE ? String(machineNumber(J, "pr_author_personal", PERSON)) : mock.prs.at(-1)!.author;
  if (!LIVE) ledger(J, "pr_author_personal", who, "fixture");
  expect(who).toBe(LIVE ? String(machineNumber(J, "person_login", PERSON)) : PERSON);
  const hits = Number(machineNumber(J, "sentinel_hits", 0));
  expect(hits).toBe(0);
  // The page and the browser's storage never hold it either: the token never reaches the cloud.
  await repos(page);
  const seen = await page.evaluate(() => document.body.innerText + JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
  for (const s of SENTINELS) expect(seen).not.toContain(s);
  ledger(J, "sentinel_in_page_and_storage", 0);
});

test("J1b.3 undo: switching back sends at once, reads back as the app after a reload, and the next PR is the App bot's", async ({ page }) => {
  await repos(page);
  await r(page, "repos-identity-button").click();
  await expect(page.locator('[data-testid="repos-identity-dialog"]')).toHaveCount(0);
  await expect(r(page, "repos-identity-line")).toHaveText("Using the fulcrumaxe app on GitHub");
  await reload(page);
  await expect(r(page, "repos-identity-line")).toHaveAttribute("data-identity", "app");
  await expect(r(page, "repos-row-identity")).toHaveCount(0);
  expect(await identity(page)).toBe("app");
  ledger(J, "identity_after_switch_back", "app", "api");
  if (!LIVE) mock.openPr();
  const who = LIVE ? String(machineNumber(J, "pr_author_app", BOT)) : mock.prs.at(-1)!.author;
  if (!LIVE) ledger(J, "pr_author_app", who, "fixture");
  expect(who).toBe(LIVE ? String(machineNumber(J, "app_login", BOT)) : BOT);
  expect(mock.failures).toEqual([]);
});
