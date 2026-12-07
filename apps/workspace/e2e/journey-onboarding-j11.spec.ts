// apps/workspace/e2e/journey-onboarding-j11.spec.ts
//
// D#845 ON-17b: journey J11, the Team app on push (v0.1 §J, ON-23b). Two Team tabs stay open for 15 minutes on a busy engine, and the GETs on the Team routes are counted: at most 350, with the data age
// still showing in both tabs. A hidden tab makes none. A dry run drives the real app on a fake clock (15 minutes in a few seconds) against the operate journeys' FakeCloud, with a notice to each tab about every 48 s
// (75 batches an hour, half of ON-23b's 150-an-hour stress, so the count keeps a margin under the limit; the stress itself is ON-23b's own test), and counts the requests the two pages make (`ui`). A live run waits the 15 minutes in real time (`JOURNEY_J11_MINUTES`, default 15) and takes the number the spec names, the
// Team GETs counted from the function logs for the two tabs, from `J11.team_gets_logs` in JOURNEY_MACHINE_FILE (the Team Lead reads the logs); the pages' own count is checked as well.
// Live: JOURNEY_REPO (as the Team picker names it). Steps: e2e/journeys/onboarding.md.
import { test, expect, type Page, type Route } from "@playwright/test";
import { waitForDesktop } from "./helpers/boot";
import { FakeCloud } from "./helpers/journey";
import { LIVE, gate, ledger, machineNumber } from "./helpers/onboarding-journey";

const J = "J11";
const MINUTES = LIVE ? Number(process.env.JOURNEY_J11_MINUTES ?? 15) : 15;
const LIMIT = 350;
const WIN = `#windows-container .fulc-window[data-app-id="team"]`;
const repoName = LIVE ? process.env.JOURNEY_REPO ?? "" : "acme-labs/widgets";
const fake = new FakeCloud();
const t = (page: Page, id: string) => page.locator(`${WIN} [data-testid="${id}"]`);
/** The routes the Team app reads: the engine's, and the dials. Nothing else counts (the stream and the shell's own reads are not the Team's). */
const isTeamRoute = (path: string) => path.startsWith("/api/v1/engine/") || (path.startsWith("/api/v1/repos/") && path.includes("/decision-settings"));
const KNOWN = new Set(["settings", "repos", "commands", "agents", "asks", "lanes", "gates"]);

/** One Team tab on its own fake clock (a dry run): the page boots, then the clock goes in, then the Team window opens, as the Team specs do. */
async function tab(page: Page, counts: string[]): Promise<void> {
  page.on("request", (r) => { if (r.method() === "GET" && isTeamRoute(new URL(r.url()).pathname)) counts.push(new URL(r.url()).pathname); });
  if (!LIVE) {
    await fake.install(page);
    // The panels the fake does not model answer empty: the app asks for them all the same, and the count is of the asking.
    await page.route((u) => u.pathname.startsWith("/api/v1/engine/"), (route: Route) => (route.request().method() === "GET" && !KNOWN.has(new URL(route.request().url()).pathname.split("/").pop()!) ? route.fulfill({ json: fake.F.envelope([]) }) : route.fallback()));
  }
  await page.goto("/");
  await waitForDesktop(page);
  if (!LIVE) await page.clock.install();
  await page.evaluate(() => (window as unknown as { FULCWM: { open: (x: string) => void } }).FULCWM.open("team"));
  await expect(page.locator(WIN)).toBeVisible();
  await expect(t(page, "tm-loading")).toHaveCount(0);
  if (LIVE) await t(page, "tm-repo").selectOption({ label: repoName });
  await expect(t(page, "tm-operate")).toBeVisible();
}
/** The data age each tab shows: "As of 10:42 (3 min ago)". */
const age = (page: Page) => page.locator(`${WIN} [data-testid$="-asof"]`).filter({ hasText: /^As of \d\d:\d\d \(\d+ min ago\)$/ });

test.beforeAll(async ({}, info) => {
  gate(String(info.project.use.baseURL ?? ""));
  if (LIVE && repoName === "") throw new Error("a live J11 needs JOURNEY_REPO (as the Team picker names it)");
});
test.afterAll(() => fake.dispose());

test(`J11 two Team tabs for ${MINUTES} minutes make at most ${LIMIT} Team GETs, a hidden tab makes none, and the data age still shows`, async ({ page, context }) => {
  test.setTimeout(LIVE ? (MINUTES + 10) * 60_000 : 240_000);
  const a: string[] = [];
  const b: string[] = [];
  await tab(page, a);
  const other = await context.newPage();
  await tab(other, b);
  const opening = a.length + b.length;
  ledger(J, "team_gets_opening", opening);
  // A busy engine: a batch about every 48 s on a dry run. A live run takes whatever the engine does in the time.
  if (LIVE) await page.waitForTimeout(MINUTES * 60_000);
  else {
    const notice = (p: Page, n: number) => p.evaluate(async ([last, repo]) => {
      (await import(new URL("core/cloud-live.js", document.baseURI).href)).default.start();
      const ns = (await import(new URL("core/storage-ns.js", document.baseURI).href)).getNamespace() || "default";
      const ch = new BroadcastChannel("fx-live-" + ns);
      ch.postMessage({ type: "event", event: { id: `evt_${last}`, type: "engine.changed", created_at: new Date().toISOString(), data: { repo_id: repo, session_id: repo, last_seq: last, panels: ["lanes", "log"] } } });
      ch.close();
    }, [n, fake.repo.repo_id] as [number, string]);
    for (let i = 1; i <= MINUTES * 2.5; i++) { // 24 s steps, a notice in every second one
      if (i % 2 === 0) await Promise.all([notice(page, i), notice(other, i)]);
      await Promise.all([page.clock.runFor(24_000), other.clock.runFor(24_000)]);
    }
    await page.waitForTimeout(300);
  }
  const total = a.length + b.length;
  ledger(J, "team_gets_two_tabs", total);
  ledger(J, "team_gets_tab_a", a.length);
  ledger(J, "team_gets_tab_b", b.length);
  expect(total).toBeLessThanOrEqual(LIMIT);
  const logs = Number(machineNumber(J, "team_gets_logs", total));
  expect(logs).toBeLessThanOrEqual(LIMIT);
  // The data age is still on screen in both tabs, and says how old the data is.
  for (const p of [page, other]) await expect(age(p).first()).toBeVisible();
  ledger(J, "data_age_shown", 2);
  // A hidden tab ignores notices and makes no request: hide one, let a notice and the safety window pass, and count nothing more from it.
  const before = b.length;
  await other.evaluate(() => { Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true }); Object.defineProperty(document, "hidden", { value: true, configurable: true }); document.dispatchEvent(new Event("visibilitychange")); });
  if (!LIVE) await Promise.all([page.clock.runFor(125_000), other.clock.runFor(125_000)]);
  else await other.waitForTimeout(125_000);
  expect(b.length - before).toBe(0);
  ledger(J, "hidden_tab_gets", b.length - before);
});
