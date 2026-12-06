// apps/workspace/e2e/journey-onboarding-j1.spec.ts
//
// D#845 ON-17a1: journey J1 (an existing repo, microVM tier) and its Remove undo. Every step acts through the app's own controls (real clicks), reloads and reads the result
// back, and puts a number in the ledger (`dry` here against MockOnboarding, `live` against staging with a real VM; label `nested` or `dev install`).
// The gate: a live run needs FX_JOURNEY_ONBOARDING_LIVE=1 and a staging origin (playwright.onboarding-journeys.config.ts); anything else is a dry run that touches nothing.
// Steps, variables and the owner's clicks: e2e/journeys/onboarding.md. The one step a dry run cannot click is Link this machine (the /link page belongs to the web app, not
// the workspace dist): the dry run calls the same two device routes that page calls; a live run opens the real /link page.
import { test, expect, type Page } from "@playwright/test";
import { waitForDesktop } from "./helpers/boot";
import { LINK_CODE, LIVE, MACHINE, MockOnboarding, PREFLIGHT, PR_NUMBER, REPO, SANDBOX, WAIT, gate, ledger, machineNumber, say } from "./helpers/onboarding-journey";

const J = "J1";
const mock = new MockOnboarding();
const repoName = LIVE ? process.env.JOURNEY_REPO ?? "" : REPO.name;
const OB = `#windows-container .fulc-window[data-app-id="onboarding"]`;
const RUN = `#windows-container .fulc-window[data-app-id="runners"]`;
const eng = (page: Page, step: string) => page.locator(`${OB} [data-testid="ob-engine-${step}"]`);
const ob = (page: Page, id: string) => page.locator(`${OB} [data-testid="${id}"]`);
const lines = (page: Page, step: string) => eng(page, step).locator('[data-testid="ob-engine-line"]');
const secs = (from: number) => Math.round(((Date.now() - from) / 1000) * 10) / 10;
let baseURL = "";

async function api(page: Page, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return page.evaluate(async ([m, p, b]) => {
    const r = await fetch(p as string, { method: m as string, headers: { Accept: "application/json", "Content-Type": "application/json" }, credentials: "same-origin", body: b === null ? undefined : JSON.stringify(b) });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, [method, path, body ?? null] as const).then((r) => r as { status: number; body: any }); // eslint-disable-line @typescript-eslint/no-explicit-any
}
async function openApp(page: Page, id: string) {
  await page.evaluate(() => new Promise<void>((done) => setTimeout(done, 400))); // the shell puts the saved windows back 200 ms after the desktop is up
  await page.evaluate((a) => (window as unknown as { FULCWM: { open: (x: string) => void } }).FULCWM.open(a), id);
  await expect(page.locator(`#windows-container .fulc-window[data-app-id="${id}"]`)).toBeVisible();
  await expect(page.locator(`#windows-container .fulc-window[data-app-id="${id}"]`)).not.toHaveClass(/opening/);
}
/** A reload, the way a person does it: the desktop comes up again and the Onboarding window is opened. */
async function reload(page: Page) {
  await page.reload();
  await waitForDesktop(page);
  await openApp(page, "onboarding");
}
const discussions = async (page: Page) => {
  const r = await api(page, "GET", "/api/v1/discussions?limit=100");
  expect(r.status).toBe(200);
  expect(r.body.next_cursor).toBeNull();
  return r.body.data.length as number;
};
const track = async (page: Page) => (await api(page, "GET", "/api/v1/onboarding")).body.tracks[1] as { steps: Array<Record<string, unknown>>; setup: { phase: string } | null };
let before = 0;
let kept = 0;

test.describe.configure({ mode: "serial" });
test.beforeAll(async ({}, info) => {
  baseURL = String(info.project.use.baseURL ?? "");
  gate(baseURL);
  if (LIVE && repoName === "") throw new Error("a live J1 needs JOURNEY_REPO, the throwaway repository made through the app's Create flow (owner/name)");
});
test.beforeEach(async ({ page }) => {
  if (!LIVE) await mock.install(page);
  await page.goto("/");
  await waitForDesktop(page);
});
test.afterAll(() => mock.dispose());

test("J1.1 preflight, then the owner links the machine: seconds from approve to the machine step done, MicroVM chip", async ({ page }) => {
  await openApp(page, "onboarding");
  before = await discussions(page);
  ledger(J, "discussions_before", before, "api");
  await expect(eng(page, "machine")).toHaveAttribute("data-state", "active");
  await expect(lines(page, "machine")).toHaveText([`It prints a code. Open ${new URL(page.url()).origin}/link and type the code there.`, "Waiting for your machine…"]);
  expect(await eng(page, "machine").locator('[data-testid="ob-cmd"]').allTextContents()).toContain(`fx-runner setup --cloud-url ${new URL(page.url()).origin}`);
  // ON-21's preflight: the VM's own report. The Machines row (read in J1.5) must list exactly the checks that were not ok.
  const ok = Number(machineNumber(J, "preflight_ok", PREFLIGHT.ok));
  const warn = Number(machineNumber(J, "preflight_warn", PREFLIGHT.warn));
  const fail = Number(machineNumber(J, "preflight_fail", PREFLIGHT.fail));
  expect(ok).toBeGreaterThan(0);
  expect(fail).toBe(0);
  say(J, `preflight: ${ok} ok, ${warn} expected warning(s), ${fail} fail`);
  // Approve. Live: the real /link page, with the code the VM printed. Dry: the two device routes that page calls (the page is the web app's).
  let from = 0;
  if (LIVE) {
    const code = String(machineNumber(J, "link_code", LINK_CODE));
    const link = await page.context().newPage();
    await link.goto("/link");
    await link.getByLabel("Code").fill(code);
    await link.getByRole("button", { name: "Look up" }).click();
    await link.getByRole("button", { name: "Link this machine" }).click();
    from = Date.now();
    await expect(link.getByRole("status")).toContainText("The machine is linked.");
    await link.close();
  } else {
    expect((await api(page, "POST", "/api/v1/runners/device/lookup", { user_code: LINK_CODE })).body.facts.kvm).toBe(true);
    from = Date.now();
    expect((await api(page, "POST", "/api/v1/runners/device/approve", { user_code: LINK_CODE, confirm: true })).status).toBe(200);
  }
  await expect(eng(page, "machine")).toHaveAttribute("data-state", "done", { timeout: 60_000 });
  const s = secs(from);
  ledger(J, "approve_to_machine_done_s", s);
  expect(s).toBeLessThanOrEqual(60);
  await expect(lines(page, "machine").first()).toHaveText(LIVE ? / connected · MicroVM isolation$/ : `${MACHINE} connected · MicroVM isolation`);
  ledger(J, "tier_chip", "MicroVM", "ui");
  await expect(eng(page, "claude")).toHaveAttribute("data-state", "done");
  await expect(eng(page, "github_app")).toHaveAttribute("data-state", "done");
  await reload(page);
  await expect(eng(page, "machine")).toHaveAttribute("data-state", "done");
});

test("J1.2 the project is blocked before the plan, then a test-mode checkout clears it", async ({ page }) => {
  await openApp(page, "onboarding");
  await expect(eng(page, "project")).toHaveAttribute("data-state", "active");
  const copy = lines(page, "project").filter({ hasText: "Pick the Engine plan to run the engine" });
  await expect(copy).toHaveCount(1);
  ledger(J, "plan_gate_copy_matches", await copy.count());
  await expect(ob(page, "ob-picker")).toHaveCount(0);
  await ob(page, "ob-engine-choose_plan").click();
  await page.waitForURL(/checkout\.stripe\.com/, { timeout: WAIT });
  if (LIVE) say(J, "MANUAL STEP: complete the test-mode checkout (the owner, test card); this run waits for the return to the app");
  else {
    // The strict stand-in takes the test card only: a wrong number leaves the account unpaid and the page where it is.
    await page.getByLabel("Card number").fill("4000 0000 0000 0002");
    await page.getByRole("button", { name: "Pay" }).click();
    await page.waitForTimeout(300);
    expect(page.url()).toMatch(/checkout\.stripe\.com/);
    expect(mock.paid).toBe(false);
    await page.getByLabel("Card number").fill("4242 4242 4242 4242");
    await page.getByRole("button", { name: "Pay" }).click();
  }
  await page.waitForURL((u) => u.origin === new URL(baseURL).origin, { timeout: WAIT });
  await waitForDesktop(page);
  await openApp(page, "onboarding");
  await expect(ob(page, "ob-picker")).toHaveAttribute("data-stage", "pick");
  await expect(lines(page, "project").filter({ hasText: "Pick the Engine plan" })).toHaveCount(0);
  ledger(J, "plan_gate_copy_after_checkout", 0);
});

test("J1.3 place the repo on the machine", async ({ page }) => {
  await openApp(page, "onboarding");
  await ob(page, "ob-pick-repo").filter({ hasText: repoName }).click();
  await expect(ob(page, "ob-pick-heading")).toContainText(repoName);
  await expect(ob(page, "ob-pick-machine")).toHaveCount(1);
  await ob(page, "ob-pick-confirm").click();
  await expect(eng(page, "project")).toHaveAttribute("data-state", "done");
  await reload(page);
  await expect(eng(page, "project")).toHaveAttribute("data-state", "done");
  await expect(eng(page, "plan")).toHaveAttribute("data-state", "active");
});

test("J1.4 the survey drafts rows, a title is edited and survives a reload, then the plan is approved", async ({ page }) => {
  await openApp(page, "onboarding");
  await ob(page, "ob-survey-start").click();
  await expect(lines(page, "plan").first()).toHaveText("Reading your code and docs…");
  await expect(ob(page, "ob-plan")).toHaveAttribute("data-stage", "ready", { timeout: WAIT });
  const rows = await ob(page, "ob-plan-row").count();
  ledger(J, "survey_rows", rows);
  expect(rows).toBeGreaterThanOrEqual(1);
  kept = await ob(page, "ob-plan-keep").evaluateAll((els) => els.filter((e) => (e as HTMLInputElement).checked).length);
  const title = `Edited by the journey ${Date.now() % 10000}`;
  await ob(page, "ob-plan-title").first().fill(title);
  await ob(page, "ob-plan-save").click();
  await expect(ob(page, "ob-plan-status")).toContainText("Saved");
  await reload(page);
  await expect(ob(page, "ob-plan-title").first()).toHaveValue(title);
  ledger(J, "edited_title_persists", true);
  await ob(page, "ob-plan-approve").click();
  await expect(eng(page, "plan")).toHaveAttribute("data-state", "done");
});

test("J1.5 the install runs to a pull request, Merge and continue merges it, and a reload shows it merged at finish", async ({ page }) => {
  await openApp(page, "onboarding");
  await expect(eng(page, "install")).toHaveAttribute("data-state", "active");
  await expect(lines(page, "install").first()).toHaveText(new RegExp(`^(The install is running on .+\\.|Review and merge the install PR #${LIVE ? "\\d+" : PR_NUMBER})$`));
  await expect(lines(page, "install").first()).toHaveText(/^Review and merge the install PR #\d+$/, { timeout: WAIT });
  const pr = Number((await lines(page, "install").first().textContent())!.match(/#(\d+)/)![1]);
  await expect(ob(page, "ob-install")).toHaveAttribute("data-stage", "ready");
  // The sub-steps are the machine's own progress rows (the page does not list them): every one ok, and the pull request open is the last of them.
  expect(Number(machineNumber(J, "install_substeps_failed", mock.subStepsFailed()))).toBe(0);
  expect(Number(machineNumber(J, "install_substeps_ok", mock.subStepsOk()))).toBeGreaterThan(0);
  ledger(J, "install_pr", pr);
  await expect(ob(page, "ob-install-cat")).not.toHaveCount(0);
  const from = Date.now();
  await ob(page, "ob-install-merge").click();
  // One click. The panel says it merged until the server's read catches up, then it goes (the pull request is merged); either way Merge is gone.
  await expect(ob(page, "ob-install-merge")).toHaveCount(0);
  await reload(page);
  const t = await track(page);
  const install = t.steps.find((x) => x.step === "install")!;
  expect(install).toMatchObject({ state: "done", pr_number: pr, pr_state: "merged" });
  expect(["finish", "done"]).toContain(t.setup!.phase);
  ledger(J, "pr_state_after_reload", "merged", "api");
  ledger(J, "setup_phase_after_reload", t.setup!.phase, "api");
  if (t.setup!.phase === "finish") await expect(lines(page, "live").first()).toContainText("Finishing: creating your project's Discussions and team log");
  // Seconds to Live, from the merge click.
  await expect(eng(page, "live")).toHaveAttribute("data-state", "done", { timeout: 180_000 + 10_000 });
  const live = secs(from);
  ledger(J, "merge_to_live_s", live);
  expect(live).toBeLessThanOrEqual(180);
  const made = (await discussions(page)) - before;
  ledger(J, "discussions_created", made, "api");
  ledger(J, "rows_kept", kept);
  expect(made).toBe(kept);
});

test("J1.6 Machines shows the tier chip and the preflight; Fleet lists the engine's sandbox", async ({ page }) => {
  await openApp(page, "runners");
  await page.locator(`${RUN} [data-testid="runners-tab-machines"]`).click();
  await expect(page.locator(`${RUN} [data-testid="runners-machine-tier"]`)).toHaveText("MicroVM isolation");
  await page.locator(`${RUN} [data-testid="runners-tab-fleet"]`).click();
  const name = String(machineNumber(J, "sandbox_name", SANDBOX));
  expect(name).toMatch(/^fx-engine-\d+$/);
  const box = page.locator(`${RUN} [data-testid="runners-sandbox"]`).filter({ has: page.locator("bdi", { hasText: new RegExp(`^${name}$`) }) });
  await expect(box).toHaveCount(1);
  ledger(J, "sandbox_listed", name);
  const snapshots = Number(((await box.textContent()) ?? "").match(/(\d+) snapshots?/)?.[1] ?? 0);
  ledger(J, "snapshots_before_remove", snapshots);
  // The preflight lines on the machine's row are exactly the checks that were not ok.
  const shown = await page.locator(`${RUN} [data-testid="runners-preflight"] li`).count();
  expect(shown).toBe(Number(machineNumber(J, "preflight_warn", PREFLIGHT.warn)) + Number(machineNumber(J, "preflight_fail", PREFLIGHT.fail)));
  ledger(J, "preflight_lines_shown", shown);
});

test("J1.7 undo: Remove deletes the sandbox and its snapshots and the repo is back in the pick list", async ({ page }) => {
  await openApp(page, "repos");
  const win = `#windows-container .fulc-window[data-app-id="repos"]`;
  await page.locator(`${win} [data-testid="repos-open"]`).filter({ hasText: repoName }).click();
  await page.locator(`${win} [data-testid="repos-remove-open"]`).click();
  const sheet = (id: string) => page.locator(`[data-testid="repos-remove-dialog"] [data-testid="${id}"]`);
  await expect(sheet("repos-remove-sandbox")).toBeChecked();
  await sheet("repos-remove-confirm").click();
  await expect(sheet("repos-remove-done")).toHaveText("Removed.");
  await sheet("repos-remove-cancel").click();
  const name = String(machineNumber(J, "sandbox_name", SANDBOX));
  // The sandbox goes when the machine has deleted it: read the Fleet row again until it is gone, then once more after a reload.
  const sandboxes = (p: Page) => p.locator(`${RUN} [data-testid="runners-sandbox"]`).filter({ has: p.locator("bdi", { hasText: new RegExp(`^${name}$`) }) });
  await expect(async () => {
    await page.reload();
    await waitForDesktop(page);
    await openApp(page, "runners");
    await page.locator(`${RUN} [data-testid="runners-tab-fleet"]`).click();
    await expect(page.locator(`${RUN} [data-testid="runners-sandbox-status"]`)).toBeVisible();
    expect(await sandboxes(page).count()).toBe(0);
  }).toPass({ timeout: WAIT, intervals: [1000] });
  ledger(J, "sandboxes_after_remove", await sandboxes(page).count());
  ledger(J, "snapshots_after_remove", (await sandboxes(page).allTextContents()).reduce((n, t) => n + Number(t.match(/(\d+) snapshots?/)?.[1] ?? 0), 0), "ui"); // the snapshot lines belong to the rows: none left for the name
  await openApp(page, "onboarding");
  await expect(eng(page, "project")).toHaveAttribute("data-state", "active");
  await expect(ob(page, "ob-pick-repo").filter({ hasText: repoName })).toHaveCount(1);
  ledger(J, "repo_in_pick_list", true);
  expect(mock.failures).toEqual([]);
});
