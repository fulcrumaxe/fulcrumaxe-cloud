// apps/workspace/e2e/journey-onboarding-j3.spec.ts
//
// D#845 ON-17a2: journey J3, the seven failure families. For each, the project is put in the broken state, the Onboarding window (and, for two families, the Machines tab) is read after a reload and must
// show the family's fixed §4 sentence exactly once (the page's own `fixFor`, so a reworded sentence fails here, not silently), never the closed code; then the cause is repaired and the same open window must
// clear the sentence with no reload (a marker set on the page must survive), and a reload shows it still gone. Dry run: `MockFailures` puts the project in each state. Live: the Team Lead makes each state on
// the nested VM or staging (e2e/journeys/onboarding.md, J3), the spec prints `MANUAL STEP` and waits for the sentence, then for it to clear. The one number only a machine can give (what a project with no
// microVM helper claims) is the mock's in a dry run (`fixture`) and `J3.helper_missing_claims` from JOURNEY_MACHINE_FILE live.
import { test, expect, type Page } from "@playwright/test";
import { waitForDesktop } from "./helpers/boot";
import { LIVE, MACHINE, REPO, WAIT, gate, ledger, machineNumber, openApp, say } from "./helpers/onboarding-journey";
import { FAMILIES, MOCK_FREE_GB, MockFailures, type Family } from "./helpers/onboarding-failures";

const J = "J3";
const mock = new MockFailures();
const OB = `#windows-container .fulc-window[data-app-id="onboarding"]`;
const RUN = `#windows-container .fulc-window[data-app-id="runners"]`;
const eng = (page: Page, step: string) => page.locator(`${OB} [data-testid="ob-engine-${step}"]`);
const ob = (page: Page, id: string) => page.locator(`${OB} [data-testid="${id}"]`);
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Each family: the step that says it, what the Team Lead does live to cause it and to put it back (the runbook has the commands). */
const CASES: Array<{ family: Family; step: string; cause: string; repair: string }> = [
  { family: "claude_signed_out", step: "claude", cause: "move the Claude login (the runner's VM token file) aside", repair: "move it back" },
  { family: "microvm_helper_missing", step: "machine", cause: "sudo fx-runner vm uninstall", repair: "sudo fx-runner vm install" },
  { family: "vm_memory_low", step: "machine", cause: "hold memory until MemAvailable is under 4 GB", repair: "release the memory" },
  { family: "machine_offline", step: "claude", cause: "stop the fx-runner service", repair: "start the service" },
  { family: "pr_closed", step: "install", cause: "gh pr close on the install PR", repair: "reopen the install PR" },
  { family: "engine_checksum", step: "install", cause: "publish the bad dev engine release", repair: "withdraw it, then press Try again" },
  { family: "bundle_refused", step: "install", cause: "publish the workflow-writing dev engine release", repair: "withdraw it, then press Try again" },
];
/**
 * The sentences the D#845 Spec fixes for four families, written out here as literals (not imported from product code) so that a wording change in the product fails this journey. Each is the Spec's
 * §4 line with its markdown code marks removed and <name> filled in with the machine's name; the bundle line is the Spec's template with the closed reason `workflow` in its brackets.
 * `microvm_helper_missing` follows the product: the D#845 §4 wording with sudo is superseded because the install elevates itself; the Team Lead ruled on this 12-06.
 */
const SPEC_COPY: Partial<Record<Family, (name: string) => string>> = {
  claude_signed_out: (name) => `Run claude on ${name} and sign in`,
  microvm_helper_missing: (name) => `${name} can run microVMs. Run fx-runner vm install on it. It asks for your password once.`,
  engine_checksum: () => "The engine download didn't match its checksum. Nothing was installed",
  bundle_refused: () => "The install produced changes we couldn't accept (workflow). Nothing was pushed",
};
const matched = new Set<Family>();
let machine = MACHINE;

/**
 * The sentence for a family, asked of the page's own `fixFor` (the module the page loaded, so a reworded sentence fails here and the spec keeps no second copy). The offline line carries how long ago the
 * machine was heard (and, for low memory, the free GB the machine reported), read from the line itself. The string is evaluated by the browser's debugger, so the page's strict content policy does not apply to it.
 */
async function sentence(page: Page, family: Family, shown = ""): Promise<string> {
  const n = Number(shown.match(/last seen (\d+) min ago/)?.[1]);
  // Low memory: a dry run asserts the page shows the mock's own figure (MOCK_FREE_GB, not read back from the page); live, only the machine knows its number, so it is read from the line and must be under the 4 GB bar.
  const shownFree = Number(shown.match(/has (\d+(?:\.\d+)?) GB free/)?.[1]);
  if (family === "vm_memory_low" && LIVE) expect(shownFree, "low memory: the line shows the free GB the machine reported, under 4").toBeLessThan(4);
  const free = family === "vm_memory_low" && !LIVE ? MOCK_FREE_GB : shownFree;
  const detail: Record<string, unknown> = { vm_memory_low: { need_gb: 4, ...(Number.isFinite(free) ? { free_gb: free } : {}) }, machine_offline: Number.isFinite(n) ? { last_seen_min: n } : {}, bundle_refused: { reason: "workflow" } }[family] ?? {};
  return page.evaluate(`(async () => { const u = performance.getEntriesByType("resource").map((e) => e.name).find((x) => /onboarding-engine\\.js/.test(x)); if (!u) throw new Error("the page has not loaded the engine words"); const m = await import(u); return m.fixFor(${JSON.stringify(family)}, ${JSON.stringify(machine)}, ${JSON.stringify(detail)}).text; })()`);
}
/** The lines of a step that equal the family's sentence, exactly. */
async function matches(page: Page, family: Family, step: string): Promise<number> {
  const text = await sentence(page, family, (await eng(page, step).textContent()) ?? "");
  return eng(page, step).locator('[data-testid="ob-engine-line"]').filter({ hasText: new RegExp(`^${esc(text)}$`) }).count();
}
async function reload(page: Page) {
  await page.reload();
  await waitForDesktop(page);
  await openApp(page, "onboarding");
}

test.describe.configure({ mode: "serial" });
test.beforeAll(async ({}, info) => {
  gate(String(info.project.use.baseURL ?? ""));
  machine = LIVE ? String(machineNumber(J, "machine_name", MACHINE)) : MACHINE;
});
test.beforeEach(async ({ page }) => {
  if (!LIVE) await mock.install(page);
  await page.goto("/");
  await waitForDesktop(page);
});
test.afterAll(() => mock.dispose());

CASES.forEach(({ family, step, cause, repair }, i) => {
  test(`J3.${i + 1} ${family}: its fixed copy shows once, clears with no reload when repaired, and stays gone after one`, async ({ page }) => {
    if (LIVE) say(J, `MANUAL STEP: ${cause}`); else mock.begin(family);
    await openApp(page, "onboarding");
    // The sentence is derived from current state: a reload shows it again.
    await expect(async () => { await reload(page); expect(await matches(page, family, step), `${family}: its sentence on the ${step} step`).toBe(1); }).toPass({ timeout: WAIT, intervals: [1000] });
    expect(await ob(page, "ob-engine-error").count(), `${family}: the engine track loaded`).toBe(0);
    expect(await ob(page, "ob-track-engine").textContent(), `${family}: the closed code is never shown`).not.toContain(family);
    expect(await ob(page, "ob-track-engine").textContent()).not.toMatch(/\b(null|undefined|NaN)\b/);
    const literal = SPEC_COPY[family]?.(machine);
    if (literal !== undefined) expect(await sentence(page, family, (await eng(page, step).textContent()) ?? ""), `${family}: the product's sentence is the Spec's`).toBe(literal);
    ledger(J, `${family}_copy_matches`, 1);
    // What else the family shows, while it is broken.
    if (family === "pr_closed") await expect(ob(page, "ob-install-merge"), "a closed PR offers no merge").toHaveCount(0);
    if (family === "engine_checksum" || family === "bundle_refused") {
      await expect(eng(page, "install")).toHaveAttribute("data-state", "failed");
      await expect(ob(page, "ob-engine-retry_install")).toHaveCount(1);
    }
    if (family === "microvm_helper_missing" || family === "machine_offline") {
      await openApp(page, "runners");
      await page.locator(`${RUN} [data-testid="runners-tab-machines"]`).click();
      const card = page.locator(`${RUN} [data-testid="runners-machine-name"]`).filter({ hasText: machine });
      await expect(card).toHaveCount(1);
      if (family === "machine_offline") await expect(page.locator(`${RUN} [data-testid="runners-machine-live"]`)).toHaveText("Offline");
      else {
        // No downgrade: the chip names the helper step, and the project is not shown running on this machine on the Standard tier.
        await expect(page.locator(`${RUN} [data-testid="runners-machine-vminstall"] p`)).toHaveText(await sentence(page, "microvm_helper_missing"));
        await expect(page.locator(`${RUN} [data-testid="runners-machine-vminstall"] pre`)).toHaveText("fx-runner vm install");
        expect(await page.locator(`${RUN} [data-testid="runners-machine-tier"]`).textContent()).not.toContain(REPO.name);
        expect(await page.locator(`${RUN}`).textContent(), "the project is not shown running on the Standard tier").not.toContain(REPO.name);
        const claims = Number(machineNumber(J, "helper_missing_claims", 0));
        expect(claims).toBe(0);
        ledger(J, "helper_missing_downgrade", 0, "ui");
      }
      await openApp(page, "onboarding");
    }
    // Repair: the open window must clear it on its own, so a marker set on the page has to survive.
    await page.evaluate(() => { (window as unknown as { __j3: boolean }).__j3 = true; });
    if (LIVE) say(J, `MANUAL STEP: ${repair}`); else mock.repair();
    await expect(async () => expect(await matches(page, family, step), `${family}: its sentence is gone`).toBe(0)).toPass({ timeout: WAIT, intervals: [500] });
    expect(await page.evaluate(() => (window as unknown as { __j3?: boolean }).__j3), `${family}: it cleared without a reload`).toBe(true);
    ledger(J, `${family}_cleared_without_reload`, true);
    if (family === "pr_closed") await expect(eng(page, "install").locator('[data-testid="ob-engine-line"]').first()).toHaveText("Review and merge the install PR #12");
    await reload(page);
    expect(await matches(page, family, step), `${family}: still gone after a reload`).toBe(0);
    if (family === "microvm_helper_missing") {
      await openApp(page, "runners");
      await page.locator(`${RUN} [data-testid="runners-tab-machines"]`).click();
      await expect(page.locator(`${RUN} [data-testid="runners-machine-tier"]`)).toHaveText("MicroVM isolation");
      await expect(page.locator(`${RUN} [data-testid="runners-machine-vminstall"]`)).toHaveCount(0);
    }
    matched.add(family);
  });
});

test("J3.8 seven of seven copy matches, and every answer fit the published schema", async () => {
  expect([...matched].sort(), "the families that matched").toEqual([...FAMILIES].sort());
  ledger(J, "copy_matches", matched.size);
  ledger(J, "families", FAMILIES.length);
  expect(mock.failures).toEqual([]);
  if (!LIVE) expect(mock.validated).toContain("GET /api/v1/onboarding");
});
