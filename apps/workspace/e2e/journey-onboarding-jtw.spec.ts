// apps/workspace/e2e/journey-onboarding-jtw.spec.ts
//
// D#845 ON-17a4: journey J-TW, the private twin, dry-run half. In order: create the twin from a public repo, the seed, place the private repo and survey it, approve the plan, install (merge the install PR),
// one engine PR merged on the twin, the publish PR (merged from the Repos twin card), parity, a public-side edit, the sync PR, its merge, parity again. Then the two refusals the card must word once:
// a private twin that turns public (twin_not_private) and a public repo that turns private (its note), each undone. Every step acts through the app's own controls (real clicks) and every change is
// reloaded and read back. Numbers go in the ledger (`dry` against MockTwin; `live` against staging with a real twin repo, label `dev install`).
// What only GitHub or the engine can do (an engine PR merging on the twin, a commit on the public repo, the sync PR merging, a repo's visibility changing) is the mock's recorded stand-in in a dry
// run (`engineMergesPr`, `publicEdit`, ...); a live run prints `MANUAL STEP: <what>` and the journey waits for the page to show it. Parity is read from the card's own lines, in both modes.
// Live: JOURNEY_PUBLIC_REPO (owner/name of the public test repo; the twin is named <name>-private), and the variables of onboarding.md. The steps are in e2e/journeys/onboarding.md.
import { test, expect, type Page } from "@playwright/test";
import { waitForDesktop } from "./helpers/boot";
import { LIVE, PR_NUMBER, WAIT, gate, ledger, openApp, say } from "./helpers/onboarding-journey";
import { MockTwin, PRIVATE, PUBLIC } from "./helpers/onboarding-twin";

const J = "J-TW";
const mock = new MockTwin();
const pubName = LIVE ? process.env.JOURNEY_PUBLIC_REPO ?? "" : PUBLIC.name;
const privName = LIVE ? `${pubName}-private` : PRIVATE.name;
const OB = `#windows-container .fulc-window[data-app-id="onboarding"]`;
const APP = `#windows-container .fulc-window[data-app-id="repos"]`;
const eng = (page: Page, step: string) => page.locator(`${OB} [data-testid="ob-engine-${step}"]`);
const ob = (page: Page, id: string) => page.locator(`${OB} [data-testid="${id}"]`);
const lines = (page: Page, step: string) => eng(page, step).locator('[data-testid="ob-engine-line"]');
const tw = (page: Page, id: string) => page.locator(`${APP} [data-testid="repos-twin-${id}"]`);
const secs = (from: number) => Math.round(((Date.now() - from) / 1000) * 10) / 10;
const NOT_PRIVATE = "Make it private again on GitHub, then Pause and Resume here";
const PUBLIC_NOTE = "Your public repo is private now";

/** A step only GitHub or the engine can take: the mock takes it in a dry run; a live run prints it for the Team Lead and the journey waits for the page to show it. */
function outside(what: string, doIt: () => void) {
  if (LIVE) say(J, `MANUAL STEP: ${what}`);
  else doIt();
}
/** A reload, the way a person does it, with the Onboarding window opened again. */
async function reload(page: Page) {
  await page.reload();
  await waitForDesktop(page);
  await openApp(page, "onboarding");
}
/** The picker with `name` chosen (the twin card of that repo is drawn under it). */
async function pick(page: Page, name: string) {
  await expect(ob(page, "ob-picker")).toHaveAttribute("data-stage", "pick");
  await ob(page, "ob-pick-repo").filter({ hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")} ·`) }).click();
  await expect(ob(page, "ob-pick-heading")).toContainText(name);
}
/** The Repos app after a reload, on the twin's private repo: the twin card is what is read. */
async function freshCard(page: Page) {
  await page.reload();
  await waitForDesktop(page);
  await openApp(page, "repos");
  await page.locator(`${APP} [data-testid="repos-open"]`).filter({ hasText: privName }).click();
  await expect(tw(page, "line").first()).toBeVisible();
}
/** The card's words as written (textContent: the card shows some of them in capitals, which is the style's doing). */
const cardText = async (page: Page) => (await page.locator(`${APP} [data-testid="repos-twin"]`).textContent()) ?? "";
const cardLines = (page: Page) => tw(page, "line").allTextContents();
/** `in_parity` when nothing waits either way: no open publish or sync pull request, 0 merged changes waiting, 0 new changes on the public repo. Read from the card's own lines. */
function parity(ls: string[]): "in_parity" | "lag" {
  const open = ls.some((l) => /^Publish PR #\d+ is open/.test(l) || /bringing them in \(PR #\d+ on the private repo\)/.test(l));
  return !open && ls.includes("Waiting to publish: 0 merged changes") && ls.some((l) => / has 0 new changes$/.test(l)) ? "in_parity" : "lag";
}
/** Read the card again (a reload each time) until `ok` holds, pressing Check again on every pass that does not show it yet: the sweep reads the two repos and the pull request follows a moment later. */
async function settle(page: Page, ok: (ls: string[]) => boolean): Promise<string[]> {
  let ls: string[] = [];
  await expect(async () => {
    await freshCard(page);
    ls = await cardLines(page);
    if (!ok(ls) && (await tw(page, "check").count()) > 0) await tw(page, "check").click();
    expect(ok(ls), ls.join(" | ")).toBe(true);
  }).toPass({ timeout: WAIT, intervals: [1000] });
  return ls;
}
const num = (ls: string[], re: RegExp) => Number(ls.map((l) => l.match(re)?.[1]).find((x) => x !== undefined));
let before = 0;

test.describe.configure({ mode: "serial" });
test.beforeAll(async ({}, info) => {
  gate(String(info.project.use.baseURL ?? ""));
  if (LIVE && pubName === "") throw new Error("a live J-TW needs JOURNEY_PUBLIC_REPO, the public test repo made through the org-repo admin account (owner/name); its twin is <name>-private");
});
test.beforeEach(async ({ page }) => {
  if (!LIVE) await mock.install(page);
  await page.goto("/");
  await waitForDesktop(page);
});
test.afterAll(() => mock.dispose());

test("J-TW.1 a public repo gets the twin choice; the person's machine makes the twin, the page follows its progress and the twin is listed", async ({ page }) => {
  await openApp(page, "onboarding");
  await expect(eng(page, "project")).toHaveAttribute("data-state", "active");
  await pick(page, pubName);
  await expect(ob(page, "ob-twin-make")).toHaveText("Make a private twin (recommended)");
  await expect(ob(page, "ob-twin-stay")).toHaveText("Stay public-only");
  await expect(ob(page, "ob-twin-cost")).toHaveCount(1);
  ledger(J, "twin_choice_card_shown", 1);
  await ob(page, "ob-twin-make").click();
  await expect(ob(page, "ob-twin-name")).toHaveValue(`${pubName.split("/")[1]}-private`);
  // The machines the person owns are listed (two in a dry run); the newest one signed in as the owner is chosen, and the line says which machine and which GitHub account will make which repo.
  const machines = ob(page, "ob-twin-machine");
  expect(await machines.count()).toBeGreaterThanOrEqual(LIVE ? 1 : 2);
  await expect(ob(page, "ob-twin-target")).toContainText(`will make the private repo ${privName} as the GitHub account`);
  const from = Date.now();
  const posted = page.waitForRequest((r) => r.method() === "POST" && new URL(r.url()).pathname.endsWith("/twin-create"), { timeout: WAIT });
  await ob(page, "ob-twin-create").click();
  const sent = JSON.parse((await posted).postData() ?? "{}");
  expect(sent).toMatchObject({ owner: privName.split("/")[0], name: privName.split("/")[1] });
  // Progress is shown as it happens and ends with the twin recorded: the card becomes the twin's own, with no page change.
  await expect(ob(page, "ob-twin-step").first()).toBeVisible();
  await expect(ob(page, "ob-twin-host")).toContainText("private twin", { timeout: WAIT });
  await expect(ob(page, "ob-twin-line").first()).toBeVisible({ timeout: WAIT });
  // The twin was recorded: after a reload the public repo says it has one, and the private repo shows the three rows until the copy is done.
  await reload(page);
  await pick(page, pubName);
  await expect(ob(page, "ob-twin-line").first()).toBeVisible();
  await expect(ob(page, "ob-twin-host")).toContainText(`This repo has a private twin: ${privName.split("/")[1]}`);
  ledger(J, "twin_listed_after_reload", true);
  // The seed: the private repo's rows read Done, Done, Ready once the copy of the code is in (read again after each reload).
  await expect(async () => {
    await reload(page);
    await pick(page, privName);
    expect(await ob(page, "ob-twin-row").evaluateAll((els) => els.map((e) => e.getAttribute("data-state")))).toEqual(["done", "done", "done"]);
  }).toPass({ timeout: WAIT, intervals: [1000] });
  const s = secs(from);
  ledger(J, "create_to_seed_done_s", s);
  expect(s).toBeGreaterThan(0);
});

test("J-TW.2 the private repo is placed, surveyed, and its plan approved (Survey again, not the carried plan)", async ({ page }) => {
  await openApp(page, "onboarding");
  before = Number(((await page.evaluate(async () => (await fetch("/api/v1/discussions?limit=100", { credentials: "same-origin" })).json())) as { data: unknown[] }).data.length);
  ledger(J, "discussions_before", before, "api");
  await pick(page, privName);
  await ob(page, "ob-pick-confirm").click();
  await expect(eng(page, "project")).toHaveAttribute("data-state", "done");
  await reload(page);
  await expect(eng(page, "project")).toHaveAttribute("data-state", "done");
  await expect(eng(page, "plan")).toHaveAttribute("data-state", "active");
  // The plan choice survives the reload: the setup's own repository is read from the onboarding answer.
  await expect(ob(page, "ob-twin-adopt")).toHaveText("Use my approved plan");
  ledger(J, "plan_choice_after_reload", true);
  await ob(page, "ob-twin-again").click();
  await expect(ob(page, "ob-twin-adopt")).toHaveCount(0);
  await ob(page, "ob-survey-start").click();
  await expect(ob(page, "ob-plan")).toHaveAttribute("data-stage", "ready", { timeout: WAIT });
  const rows = await ob(page, "ob-plan-row").count();
  expect(rows).toBeGreaterThanOrEqual(1);
  ledger(J, "survey_rows", rows);
  await ob(page, "ob-plan-approve").click();
  await expect(eng(page, "plan")).toHaveAttribute("data-state", "done");
  await reload(page);
  await expect(eng(page, "plan")).toHaveAttribute("data-state", "done");
  ledger(J, "plan_done_after_reload", true);
});

test("J-TW.3 the install opens a pull request on the twin, Merge and continue merges it, and a reload shows it merged and Live", async ({ page }) => {
  await openApp(page, "onboarding");
  await expect(eng(page, "install")).toHaveAttribute("data-state", "active");
  await expect(lines(page, "install").first()).toHaveText(/^Review and merge the install PR #\d+$/, { timeout: WAIT });
  const pr = Number((await lines(page, "install").first().textContent())!.match(/#(\d+)/)![1]);
  if (!LIVE) expect(pr).toBe(PR_NUMBER);
  ledger(J, "install_pr", pr);
  const from = Date.now();
  await ob(page, "ob-install-merge").click();
  await expect(ob(page, "ob-install-merge")).toHaveCount(0);
  await reload(page);
  await expect(eng(page, "install")).toHaveAttribute("data-state", "done");
  await expect(eng(page, "live")).toHaveAttribute("data-state", "done", { timeout: WAIT });
  const live = secs(from);
  ledger(J, "merge_to_live_s", live);
  expect(live).toBeLessThanOrEqual(180);
  await reload(page);
  await expect(eng(page, "live")).toHaveAttribute("data-state", "done");
});

test("J-TW.4 one engine PR merged on the twin, its publish PR is merged from the card, and the twin is in parity", async ({ page }) => {
  outside("merge one pull request made by the engine on the private twin", () => mock.engineMergesPr());
  await openApp(page, "repos");
  const waiting = await settle(page, (ls) => ls.some((l) => /^Publish PR #\d+ is open and public now/.test(l)));
  const pr = num(waiting, /^Publish PR #(\d+) is open/);
  ledger(J, "publish_pr", pr);
  await expect(tw(page, "merge")).toHaveText(`Merge publish PR #${pr}`);
  const lag = parity(waiting);
  ledger(J, "parity_before_publish_merge", lag);
  expect(lag).toBe("lag");
  await tw(page, "merge").click();
  await expect(tw(page, "merge")).toHaveCount(0);
  const merged = await settle(page, (ls) => parity(ls) === "in_parity");
  await expect(tw(page, "merge")).toHaveCount(0);
  ledger(J, "parity_after_publish", parity(merged));
  expect(await tw(page, "line").filter({ hasText: /Publish PR #/ }).count()).toBe(0);
  ledger(J, "publish_pr_open_after_reload", 0);
  expect(mock.failures).toEqual([]);
});

test("J-TW.5 a change on the public repo comes back as a sync PR on the private repo, and its merge puts the twin back in parity", async ({ page }) => {
  outside(`commit one change to ${pubName}'s default branch (through the org-repo admin account)`, () => mock.publicEdit());
  await openApp(page, "repos");
  const waiting = await settle(page, (ls) => ls.some((l) => /bringing them in \(PR #\d+ on the private repo\)/.test(l)));
  const sync = num(waiting, /bringing them in \(PR #(\d+) on the private repo\)/);
  ledger(J, "sync_pr", sync);
  expect(sync).toBeGreaterThan(0);
  // There is no Merge on a sync pull request: it is the engine's.
  await expect(tw(page, "merge")).toHaveCount(0);
  ledger(J, "merge_button_on_sync_pr", 0);
  outside(`let the engine merge sync PR #${sync} on ${privName}`, () => mock.engineMergesSync());
  const done = await settle(page, (ls) => parity(ls) === "in_parity");
  ledger(J, "parity_after_sync", parity(done));
  expect(mock.failures).toEqual([]);
});

test("J-TW.6 a private twin that turns public shows the twin_not_private words once, and goes back to ready after Pause and Resume", async ({ page }) => {
  outside(`make ${privName} public on GitHub (settings, danger zone)`, () => mock.privateTurnsPublic());
  await openApp(page, "repos");
  await expect(async () => {
    await freshCard(page);
    const text = await cardText(page);
    expect(text.split(NOT_PRIVATE).length - 1).toBe(1);
  }).toPass({ timeout: WAIT, intervals: [1000] });
  ledger(J, "twin_not_private_copy_matches", 1);
  await expect(tw(page, "check")).toHaveCount(0);
  // The undo: private again on GitHub, then Pause and Resume here.
  outside(`make ${privName} private again on GitHub`, () => mock.privateTurnsPrivate());
  await freshCard(page);
  await tw(page, "pause").click();
  await page.locator('[data-testid="repos-twin-sheet-confirm"]').click();
  await expect(tw(page, "resume")).toBeVisible();
  await tw(page, "resume").click();
  await expect(tw(page, "check")).toBeVisible();
  await freshCard(page);
  await expect(tw(page, "check")).toBeVisible();
  expect((await cardText(page)).split(NOT_PRIVATE).length - 1).toBe(0);
  ledger(J, "twin_not_private_copy_after_undo", 0);
});

test("J-TW.7 a public repo that turns private is a note on the card once, and the twin keeps working; the note goes when it is public again", async ({ page }) => {
  outside(`make ${pubName} private on GitHub`, () => mock.publicTurnsPrivate());
  await openApp(page, "repos");
  await expect(async () => {
    await freshCard(page);
    const text = await cardText(page);
    expect(text.split(PUBLIC_NOTE).length - 1).toBe(1);
  }).toPass({ timeout: WAIT, intervals: [1000] });
  ledger(J, "public_repo_private_note_matches", 1);
  await expect(tw(page, "pause")).toBeVisible();
  await expect(tw(page, "check")).toBeVisible();
  outside(`make ${pubName} public again on GitHub`, () => mock.publicTurnsPublic());
  await freshCard(page);
  expect((await cardText(page)).split(PUBLIC_NOTE).length - 1).toBe(0);
  ledger(J, "public_repo_private_note_after_undo", 0);
  if (!LIVE) {
    // The runner takes a twin job only because its hello lists twin_v1: seed, publish and sync were each offered once, in that order, and none was held back.
    expect(mock.jobs).toEqual(["twin_seed", "twin_publish", "twin_sync"]);
    expect(mock.withheld).toBe(0);
    ledger(J, "twin_jobs_offered", mock.jobs.join(","), "fixture");
  }
  expect(mock.failures).toEqual([]);
});
