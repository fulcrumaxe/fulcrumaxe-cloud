// apps/workspace/e2e/journey-onboarding-j11.spec.ts
//
// D#845 ON-17b: journey J11, the Team app on push (v0.1 §J, ON-23b). Two Team tabs stay open for 15 minutes on a busy engine, and the GETs on the Team routes are counted: at most 350, with the data age
// still showing in both tabs. A hidden tab makes none. A dry run drives the real app on a fake clock (15 minutes in a few seconds) against the operate journeys' FakeCloud, with a notice to each tab about every 48 s
// (75 batches an hour, half of ON-23b's 150-an-hour stress, so the count keeps a margin under the limit; the stress itself is ON-23b's own test), and counts the requests the two pages make (`ui`). A live run waits the 15 minutes in real time (`JOURNEY_J11_MINUTES`, default 15) and takes the number the spec names, the
// Team GETs counted from the function logs for the two tabs, from `J11.team_gets_logs` in JOURNEY_MACHINE_FILE (the Team Lead reads the logs); the pages' own count is checked as well.
// The fake clock belongs to the browser context, so the two tabs share it: it is paused, moved one second at a time by ONE runFor per step (a call per tab would move it twice), and the pages are left to answer between steps, so the count does not depend on how fast the machine is.
// Live: JOURNEY_REPO (as the Team picker names it). Steps: e2e/journeys/onboarding.md.
import { test, expect, type Page, type Route } from "@playwright/test";
import { waitForDesktop } from "./helpers/boot";
import { FakeCloud } from "./helpers/journey";
import { LIVE, gate, ledger, machineNumber } from "./helpers/onboarding-journey";

const J = "J11";
const MINUTES = LIVE ? Number(process.env.JOURNEY_J11_MINUTES ?? 15) : 15;
const LIMIT = 350;
const DRY_GETS = 300; // 296 by the arithmetic below, with a few to spare
/** The fake clock moves this much at a time, and the page is left to answer before it moves again. */
const STEP = 1000;
const WIN = `#windows-container .fulc-window[data-app-id="team"]`;
const repoName = LIVE ? process.env.JOURNEY_REPO ?? "" : "acme-labs/widgets";
const fake = new FakeCloud();
const t = (page: Page, id: string) => page.locator(`${WIN} [data-testid="${id}"]`);
/** The routes the Team app reads: the engine's, and the dials. Nothing else counts (the stream and the shell's own reads are not the Team's). */
const isTeamRoute = (path: string) => path.startsWith("/api/v1/engine/") || (path.startsWith("/api/v1/repos/") && path.includes("/decision-settings"));
const KNOWN = new Set(["settings", "repos", "commands", "agents", "asks", "lanes", "gates"]);

/** The requests each page has out. */
const out = new Map<Page, number>();
/**
 * Waits until the page has nothing out and its script has had a few turns to act on the answers, using a MessageChannel turn (the fake clock does not drive it).
 * A fake clock that is paused and moved only by `runFor` makes the count depend on the app's own timers alone; without this wait, how many reads are queued
 * behind one that is still out would depend on how fast the machine answers.
 */
async function quiet(page: Page): Promise<void> {
  for (let calm = 0; calm < 3;) {
    await page.evaluate(() => new Promise<void>((done) => { const c = new MessageChannel(); c.port1.onmessage = () => done(); c.port2.postMessage(0); }));
    calm = (out.get(page) ?? 0) === 0 ? calm + 1 : 0;
    if (calm === 0) await new Promise((r) => setTimeout(r, 5));
  }
}
/** Time moves only when the test moves it, and the page has settled before and after. */
async function advance(pages: Page[], ms: number): Promise<void> {
  await Promise.all(pages.map(quiet));
  // One second at a time, with the page left to finish what it started before the next: a long `runFor` lets answers arrive between its timers, at a moment that depends on the machine.
  for (let left = ms; left > 0; left -= STEP) {
    await pages[0].clock.runFor(Math.min(STEP, left)); // the clock belongs to the browser context both tabs share: one call moves both
    await Promise.all(pages.map(quiet));
  }
}

/** One Team tab on its own fake clock (a dry run): the page boots, then the clock goes in, then the Team window opens, as the Team specs do. */
async function tab(page: Page, counts: string[]): Promise<void> {
  // Only a GET the page has had an answer to counts: one still out, or one that failed, is not a read of the Team's data.
  page.on("response", (r) => { const q = r.request(); if (q.method() === "GET" && isTeamRoute(new URL(q.url()).pathname)) counts.push(new URL(q.url()).pathname); });
  page.on("request", (r) => { if (r.url().includes("/api/v1/events")) return; out.set(page, (out.get(page) ?? 0) + 1); });
  page.on("requestfinished", (r) => { if (r.url().includes("/api/v1/events")) return; out.set(page, (out.get(page) ?? 1) - 1); });
  page.on("requestfailed", (r) => { if (r.url().includes("/api/v1/events")) return; out.set(page, (out.get(page) ?? 1) - 1); });
  if (!LIVE) {
    await fake.install(page);
    // The panels the fake does not model answer empty: the app asks for them all the same, and the count is of the asking.
    await page.route((u) => u.pathname.startsWith("/api/v1/engine/"), (route: Route) => (route.request().method() === "GET" && !KNOWN.has(new URL(route.request().url()).pathname.split("/").pop()!) ? route.fulfill({ json: fake.F.envelope([]) }) : route.fallback()));
  }
  // Reduced motion on a dry run: the shell's canvas effects re-arm a frame callback on every frame, and under the fake clock each virtual second then runs ~60 of them. They made the 15 virtual minutes cost
  // ~110 s of real time on a fast machine, about 240 s (the whole test timeout) on a CI runner. With them off the same 15 minutes take under 2 s, and the test no longer races its own timeout.
  if (!LIVE) await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await waitForDesktop(page);
  if (!LIVE) await page.clock.install();
  await page.evaluate(() => (window as unknown as { FULCWM: { open: (x: string) => void } }).FULCWM.open("team"));
  await expect(page.locator(WIN)).toBeVisible();
  await expect(t(page, "tm-loading")).toHaveCount(0);
  if (LIVE) await t(page, "tm-repo").selectOption({ label: repoName });
  await expect(t(page, "tm-operate")).toBeVisible();
  // Left running, the fake clock keeps real time (the seconds this machine takes to load, boot the other tab and answer), which adds ticks the 15 minutes do not have. Stop it where it is.
  if (!LIVE) {
    await quiet(page);
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
  }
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
    // A notice reaches the other tab through a BroadcastChannel, which delivers on its own time. Each page listens on a channel of its own as well and the test waits until both
    // notices have reached both pages before it moves the clock, so a notice is never handled in the step after the one it was sent in.
    const listen = (p: Page) => p.evaluate(async () => {
      (await import(new URL("core/cloud-live.js", document.baseURI).href)).default.start();
      const ns = (await import(new URL("core/storage-ns.js", document.baseURI).href)).getNamespace() || "default";
      const w = window as unknown as { __got: Map<string, number>; __wake: Array<() => void> };
      w.__got = new Map();
      w.__wake = [];
      const probe = new BroadcastChannel("fx-live-" + ns);
      probe.onmessage = (m) => { const id = m.data?.event?.id; if (id) w.__got.set(id, (w.__got.get(id) ?? 0) + 1); w.__wake.splice(0).forEach((f) => f()); };
    });
    const heard = (p: Page, n: number) => p.evaluate(async (id) => {
      const w = window as unknown as { __got: Map<string, number>; __wake: Array<() => void> };
      while ((w.__got.get(id) ?? 0) < 2) await new Promise<void>((r) => w.__wake.push(r));
    }, `evt_${n}`);
    await Promise.all([listen(page), listen(other)]);
    const notice = (p: Page, n: number) => p.evaluate(async ([last, repo]) => {
      const ns = (await import(new URL("core/storage-ns.js", document.baseURI).href)).getNamespace() || "default";
      const ch = new BroadcastChannel("fx-live-" + ns);
      ch.postMessage({ type: "event", event: { id: `evt_${last}`, type: "engine.changed", created_at: new Date().toISOString(), data: { repo_id: repo, session_id: repo, last_seq: last, panels: ["lanes", "log"] } } });
      ch.close();
    }, [n, fake.repo.repo_id] as [number, string]);
    await advance([page, other], 7_000); // off the 24 s grid, so no timer of the app lands on a step edge
    for (let i = 1; i <= MINUTES * 2.5; i++) { // 24 s steps, a notice in every second one
      if (i % 2 === 0) { await Promise.all([notice(page, i), notice(other, i)]); await Promise.all([heard(page, i), heard(other, i)]); }
      await advance([page, other], 24_000);
    }
    await advance([page, other], MINUTES * 60_000 - 7_000 - Math.floor(MINUTES * 2.5) * 24_000); // the rest of the 15 minutes
  }
  const total = a.length + b.length;
  ledger(J, "team_gets_two_tabs", total);
  ledger(J, "team_gets_tab_a", a.length);
  ledger(J, "team_gets_tab_b", b.length);
  expect(total).toBeLessThanOrEqual(LIMIT);
  // On the dry run the count is exact, so it is held to its own arithmetic and not only to the 350 a live engine gets. Per tab: one read of every part when the window opens and one every
  // SAFETY_MS (120 s) after, 1 + floor(900 / 120) = 8 of them, at 14 GETs each (12, and one each of lanes and log); plus the two GETs (lanes, log) of a notice, one every 48 s, floor(900 / 48) = 18.
  // 2 x (8 x 14 + 18 x 2) = 296. A page that polls faster, or reads on more than a notice and the safety window, goes over it.
  if (!LIVE) expect(total).toBeLessThanOrEqual(DRY_GETS);
  const logs = Number(machineNumber(J, "team_gets_logs", total));
  expect(logs).toBeLessThanOrEqual(LIMIT);
  // The data age is still on screen in both tabs, and says how old the data is.
  for (const p of [page, other]) await expect(age(p).first()).toBeVisible();
  ledger(J, "data_age_shown", 2);
  // A hidden tab ignores notices and makes no request: hide one, let a notice and the safety window pass, and count nothing more from it.
  const before = b.length;
  await other.evaluate(() => { Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true }); Object.defineProperty(document, "hidden", { value: true, configurable: true }); document.dispatchEvent(new Event("visibilitychange")); });
  if (!LIVE) await advance([page, other], 125_000);
  else await other.waitForTimeout(125_000);
  expect(b.length - before).toBe(0);
  ledger(J, "hidden_tab_gets", b.length - before);
});
