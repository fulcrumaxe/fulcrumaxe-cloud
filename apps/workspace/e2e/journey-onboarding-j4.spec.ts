// apps/workspace/e2e/journey-onboarding-j4.spec.ts
//
// D#845 ON-17a3: journey J4, phishing guard and isolation (v0.1 §J: the J1 machine hosts project A; a second machine takes project B; a third placement on the J1 machine is refused).
// Every step acts through the app's own controls, reloads and reads the result back. A dry run runs against MockFleet and the real /link component; what only a machine can see (its job
// claim, `gh api` from A's session, the VM-to-VM probe) comes from the mock and is labelled `fixture`; a live run reads those from JOURNEY_MACHINE_FILE (`J4.<name>`).
// Live names: JOURNEY_REPO_A, JOURNEY_REPO_B, JOURNEY_REPO_C (owner/name) and `J4.machine_a`, `J4.machine_b`, `J4.link_code_b` in the machine file. Steps: e2e/journeys/onboarding.md.
import { test, expect, type Page } from "@playwright/test";
import { waitForDesktop } from "./helpers/boot";
import { LIVE, MACHINE, WAIT, api, gate, ledger, machineNumber, openApp } from "./helpers/onboarding-journey";
import { LINK_CODE_B, MACHINE_B, MockFleet, PROJECT_A, PROJECT_B, PROJECT_C, installLinkPage } from "./helpers/onboarding-fleet";

const J = "J4";
const mock = new MockFleet();
const env = (k: string) => process.env[k] ?? "";
const A = LIVE ? env("JOURNEY_REPO_A") : PROJECT_A.name;
const B = LIVE ? env("JOURNEY_REPO_B") : PROJECT_B.name;
const C = LIVE ? env("JOURNEY_REPO_C") : PROJECT_C.name;
const OB = `#windows-container .fulc-window[data-app-id="onboarding"]`;
const RUN = `#windows-container .fulc-window[data-app-id="runners"]`;
const ob = (page: Page, id: string) => page.locator(`${OB} [data-testid="${id}"]`);
const named = (page: Page, row: string, name: string) => page.locator(`${RUN} [data-testid="${row}"]`).filter({ has: page.locator("bdi", { hasText: new RegExp(`^${name}$`) }) });
/** A card of the Machines tab (what the cloud lists as a machine) and a row of the Fleet tab (the runner behind it, kept with a Revoked state once removed). */
const card = (page: Page, name: string) => named(page, "runners-machine", name);
const runner = (page: Page, name: string) => named(page, "runners-row", name);
const fact = (row: ReturnType<typeof card>, label: string) => row.locator("dt", { hasText: new RegExp(`^${label}$`) }).locator("xpath=following-sibling::dd[1]");
let nameA = MACHINE;
let nameB = MACHINE_B;

/** A reload the way a person does it, then the app is opened again. */
async function reload(page: Page, app: string) {
  await page.reload();
  await waitForDesktop(page);
  await openApp(page, app);
}
async function tab(page: Page, which: "machines" | "fleet") {
  await openApp(page, "runners");
  await page.locator(`${RUN} [data-testid="runners-tab-${which}"]`).click();
  await expect(page.locator(`${RUN} [data-testid="${which === "machines" ? "runners-machine" : "runners-row"}"]`).first()).toBeVisible({ timeout: WAIT });
}
/** Starts a placement the way the project step does: the repo, then the machine's radio. Returns once Confirm is the next click. */
async function choose(page: Page, repo: string, machine: string) {
  await openApp(page, "onboarding");
  await ob(page, "ob-pick-repo").filter({ hasText: repo }).click();
  await expect(ob(page, "ob-pick-heading")).toContainText(repo);
  await ob(page, "ob-pick-machine").filter({ hasText: machine }).locator("input").check();
}

test.describe.configure({ mode: "serial" });
test.beforeAll(async ({}, info) => {
  gate(String(info.project.use.baseURL ?? ""));
  if (LIVE && [A, B, C].some((x) => x === "")) throw new Error("a live J4 needs JOURNEY_REPO_A, JOURNEY_REPO_B and JOURNEY_REPO_C (owner/name of three throwaway repos)");
  if (LIVE) { nameA = String(machineNumber(J, "machine_a", MACHINE)); nameB = String(machineNumber(J, "machine_b", MACHINE_B)); }
});
test.beforeEach(async ({ page }) => {
  if (!LIVE) { await mock.install(page); await installLinkPage(page); }
  await page.goto("/");
  await waitForDesktop(page);
});
test.afterAll(() => mock.dispose());

test("J4.1 /link?code= leaves the field empty, and the second machine is linked by typing its code", async ({ page }) => {
  const code = LIVE ? String(machineNumber(J, "link_code_b", LINK_CODE_B)) : LINK_CODE_B;
  await page.goto(`/link?code=${code}&user_code=${code}`);
  const field = page.getByLabel("Code");
  await expect(field).toBeVisible();
  await expect(field).toHaveValue("");
  await expect(page.getByRole("button", { name: "Look up" })).toBeDisabled();
  await page.reload();
  await expect(field).toHaveValue("");
  const chars = (await field.inputValue()).length;
  expect(chars).toBe(0);
  ledger(J, "link_field_chars", chars);
  await field.fill(code);
  await page.getByRole("button", { name: "Look up" }).click();
  if (!LIVE) await expect(page.getByText(MACHINE_B)).toBeVisible();
  await page.getByRole("button", { name: "Link this machine" }).click();
  await expect(page.getByRole("status")).toContainText("The machine is linked.");
  ledger(J, "second_machine_linked", true);
});

test("J4.2 the new machine has 0 claimable jobs and no project", async ({ page }) => {
  await tab(page, "machines");
  await expect(fact(card(page, nameB), "Capacity")).toHaveText("Free");
  await expect(fact(card(page, nameA), "Capacity")).toHaveText(`Running ${A}`);
  await tab(page, "fleet");
  await expect(fact(runner(page, nameB), "Repos")).toHaveText("No repos");
  await expect(fact(runner(page, nameB), "Running now")).toHaveText("Nothing");
  ledger(J, "new_machine_projects", 0);
  ledger(J, "new_machine_runs", await runner(page, nameB).locator('[data-testid="runners-run"]').count());
  if (!LIVE) expect(mock.claimable(mock.machines[0]!.id), "the J1 machine has the project's job waiting, so an empty claim says something").toBe(1);
  expect(Number(machineNumber(J, "claimable_jobs_new_machine", LIVE ? 0 : mock.claimable(mock.machines[1]!.id)))).toBe(0);
});

test("J4.3 project B goes to the second machine; each machine lists only its own project and sandbox, and A's session cannot reach B", async ({ page }) => {
  await choose(page, B, nameB);
  await ob(page, "ob-pick-confirm").click();
  await expect(ob(page, "ob-pick-placed")).toBeVisible();
  await reload(page, "runners");
  await tab(page, "machines");
  await expect(fact(card(page, nameB), "Capacity")).toHaveText(`Running ${B}`);
  await expect(fact(card(page, nameA), "Capacity")).toHaveText(`Running ${A}`);
  await tab(page, "fleet");
  await expect(fact(runner(page, nameB), "Repos")).toHaveText(B);
  await expect(fact(runner(page, nameA), "Repos")).toHaveText(A);
  // Each machine's row lists its own sandbox: one `fx-engine-<id>` each, and the two differ.
  const own = async (name: string) => (await runner(page, name).locator('[data-testid="runners-sandbox"] bdi').allTextContents()).filter((t) => /^fx-engine-\d+$/.test(t));
  const [onA, onB] = [await own(nameA), await own(nameB)];
  expect([onA.length, onB.length]).toEqual([1, 1]);
  expect(onA[0]).not.toBe(onB[0]);
  ledger(J, "sandboxes_per_machine", `${onA.length}+${onB.length}`);
  // What only a machine can see. A's session asks GitHub for B's repository with A's own token: 404 or 403. A's session VM probes a concurrent job VM's address on its machine (B-4): unreachable.
  expect([403, 404]).toContain(Number(machineNumber(J, "gh_api_b_status", 404)));
  expect(Number(machineNumber(J, "vm_probe_reachable", LIVE ? 0 : mock.probe(mock.machines[0]!.id) === "refused" ? 0 : 1))).toBe(0);
});

test("J4.4 a third placement on the J1 machine is not offered, the cloud answers 1 machine_single_project, and nothing is placed", async ({ page }) => {
  // The project step greys the machine that already runs a project and says why (any tier), so Confirm cannot be pressed for it.
  await openApp(page, "onboarding");
  await ob(page, "ob-pick-repo").filter({ hasText: C }).click();
  await expect(ob(page, "ob-pick-heading")).toContainText(C);
  const option = ob(page, "ob-pick-machine").filter({ hasText: nameA });
  await expect(option).toContainText("One project per machine");
  await expect(option).not.toContainText("Standard isolation");
  await expect(option.locator("input")).toBeDisabled();
  await expect(ob(page, "ob-pick-confirm")).toBeDisabled();
  // What the cloud answers to a placement that gets past the page (a second tab, a stale list): read from the app's own routes.
  const repos = (await api(page, "GET", "/api/runners/repos/picker")).body.repos as { id: string; name: string }[];
  const machines = (await api(page, "GET", "/api/machines")).body.machines as { id: string; name: string }[];
  const repo = repos.find((r) => r.name === C);
  const machine = machines.find((m) => m.name === nameA);
  expect([Boolean(repo), Boolean(machine)]).toEqual([true, true]);
  const res = await api(page, "POST", `/api/runners/repos/${repo!.id}/place`, { runner_id: machine!.id });
  expect([res.status, res.body?.error?.code]).toEqual([409, "machine_single_project"]);
  ledger(J, "third_placement_machine_single_project", 1, "api");
  await reload(page, "runners");
  await tab(page, "machines");
  await expect(fact(card(page, nameA), "Capacity")).toHaveText(`Running ${A}`);
  await openApp(page, "onboarding");
  await expect(ob(page, "ob-pick-repo").filter({ hasText: C })).toHaveCount(1);
  ledger(J, "third_project_placed", false);
});

test("J4.5 Revoke removes the second machine: after a reload the Machines tab no longer lists it", async ({ page }) => {
  await tab(page, "fleet");
  await runner(page, nameB).locator('[data-testid="runners-remove"]').click();
  await page.locator('[data-testid="runners-remove-confirm"]').click();
  await reload(page, "runners");
  await tab(page, "machines");
  await expect(card(page, nameB)).toHaveCount(0);
  await expect(card(page, nameA)).toHaveCount(1);
  ledger(J, "machine_listed_after_revoke", await card(page, nameB).count());
  // The Fleet tab keeps the runner as a Revoked row with no controls (history), and the project step no longer offers it.
  await tab(page, "fleet");
  await expect(runner(page, nameB)).toHaveAttribute("data-state", "revoked");
  await expect(runner(page, nameB).locator('[data-testid="runners-remove"]')).toHaveCount(0);
  await openApp(page, "onboarding");
  await ob(page, "ob-pick-repo").filter({ hasText: C }).click();
  await expect(ob(page, "ob-pick-machine").filter({ hasText: nameB })).toHaveCount(0);
  ledger(J, "revoked_machine_offered_for_placement", 0);
  if (!LIVE) {
    expect(mock.claimable(mock.machines[1]!.id)).toBe(0);
    expect((await api(page, "GET", "/api/machines")).body.machines.map((m: { name: string }) => m.name)).toEqual([MACHINE]);
    expect(mock.failures).toEqual([]);
  }
});
