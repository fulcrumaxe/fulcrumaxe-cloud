// apps/workspace/e2e/journey-machines-real.spec.ts
//
// The machines journeys J6, J7, J9, J10 and the Stop and Start journeys JP-1 to JP-4, for ONE run on real Hetzner with the staging account's own token
// (D#845 Ruling 58 as amended). Every journey acts through the Servers tab's buttons, reloads and reads the result back. Ledger rows say `real`.
//
// The gate: a real run needs FX_JOURNEY_REAL_HETZNER=1 and a staging origin (playwright.machines-real.config.ts). With neither it is a dry run against
// MockHz (helpers/real-hetzner.ts): same clicks, no network, nothing created. A dry run on a staging host, or a real run anywhere else, refuses.
//
// SPEND SAFETY: every server a journey creates is registered the moment the create answers; afterAll deletes whatever this run made (and any new server
// since the start, such as a create whose answer was lost), then fails loudly if one remains. Servers that existed before the run are never touched.
// Steps and manual hand-offs: e2e/journeys/machines-real.md.
import { existsSync } from "node:fs";
import { test, expect, type Page } from "@playwright/test";
import { waitForDesktop } from "./helpers/boot";
import { MockHz, POLL_MS, REAL, Spend, WAIT, call, gate, hourlyEur, ledger, money, pageBackend, realOrigin, say, sumMoney, type Backend } from "./helpers/real-hetzner";

const WIN = `#windows-container .fulc-window[data-app-id="runners"]`;
const t = (page: Page, id: string) => page.locator(`${WIN} [data-testid="${id}"]`);
const dlg = (page: Page) => page.locator("dialog[open]");
const yes = (page: Page) => dlg(page).locator('[data-testid="runners-confirm-yes"]');
const card = (page: Page, name: string) => t(page, "runners-server").filter({ has: page.locator('[data-testid="runners-server-name"] bdi', { hasText: new RegExp(`^${name}$`) }) });
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const ONLINE = ["Ready", "Needs a Claude sign-in"];
const STOP_LABEL = "Stop (keeps your engine, stops server billing)";
const START_SENTENCE = "A new server is made from your snapshot in your Hetzner project, and your engine comes back on it. This needs a free engine on your plan.";
// The card's own list of stop steps (PARK_STEPS in runners-fleet.js) has seven, with `powering_off` between pausing and snapshotting. Ruling 60 says "of 6": checked softly, reported.
const PARK_TOTAL = 7;

const mock = new MockHz();
let spend: Spend;
let baseURL = "";
let origin = "";
let closeBackend: (() => Promise<void>) | null = null;

test.describe.configure({ mode: "serial" });
test.beforeAll(async ({ browser }, info) => {
  baseURL = String(info.project.use.baseURL ?? "");
  gate(baseURL);
  if (REAL) origin = realOrigin();
  let be: Promise<Backend> | null = null;
  spend = new Spend(() => {
    if (!REAL) return Promise.resolve(mock);
    be ??= (async () => {
      const ctx = await browser.newContext({ baseURL, storageState: process.env.JOURNEY_STORAGE_STATE });
      closeBackend = () => ctx.close();
      const page = await ctx.newPage();
      await page.goto("/");
      return pageBackend(page);
    })();
    return be;
  });
  await spend.start();
});
test.beforeEach(async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "one device is enough for a journey");
  if (!REAL) await mock.install(page);
  await page.goto("/");
  await waitForDesktop(page);
});
test.afterAll(async () => {
  // The spend guard. Deletes only what this run registered (see Spend.cleanup), then fails loudly: a made server still there, or any other new server (named, never deleted).
  mock.dispose();
  if (!(spend as Spend | undefined)) { await closeBackend?.(); return; } // the gate failed before anything was made
  let r: { left: string[]; foreign: string[] };
  try { r = await spend.cleanup((s) => process.env.JOURNEY_ORPHAN_NAME === s.name || (!REAL && s.name === "fx-orphan")); } finally { await closeBackend?.(); }
  const left = r.left;
  ledger("spend", "servers_left", left.length);
  ledger("spend", "other_new_servers_not_touched", r.foreign.length);
  if (r.foreign.length > 0) console.log(`SPEND NOTE: new servers this run did not make were NOT deleted: ${r.foreign.join(", ")}`);
  if (r.foreign.length > 0 && left.length === 0) throw new Error(`NEW SERVERS THAT THIS RUN DID NOT MAKE (left alone, check whose they are): ${r.foreign.join(", ")}`);
  if (left.length > 0) throw new Error(`SERVERS LEFT BEHIND, STILL BILLED: ${left.join(", ")}. Delete them in the Servers tab, or in the Hetzner console (project of the connected token).`);
});

async function openServers(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((done) => setTimeout(done, 200))); // the shell puts the saved windows back 200 ms after the desktop is up
  await page.evaluate((id) => (window as unknown as { FULCWM: { open: (a: string) => void } }).FULCWM.open(id), "runners");
  await expect(page.locator(WIN)).toBeVisible();
  await expect(page.locator(WIN)).not.toHaveClass(/opening/);
  await t(page, "runners-tab-servers").click();
  await expect(t(page, "runners-cred-text")).toBeVisible();
}
async function reload(page: Page): Promise<void> {
  await page.reload();
  await waitForDesktop(page);
  await openServers(page);
}
const refresh = async (page: Page) => { if (await t(page, "runners-servers-refresh").count()) await t(page, "runners-servers-refresh").click(); await page.waitForTimeout(REAL ? 1500 : 100); };
async function read(page: Page, name: string) {
  const c = card(page, name);
  if ((await c.count()) === 0) return { status: "", lines: "" };
  const lines = (await c.locator('[data-testid="runners-stopstart-line"], [data-testid="runners-server-line"], [data-testid="runners-server-note"]').allTextContents()).join(" | ");
  return { status: ((await c.locator('[data-testid="runners-server-status"]').textContent()) ?? "").trim(), lines };
}
/** Reads the card again every POLL_MS (pressing Refresh), logging each change, until `done`; a card that says Failed ends the wait with its own words. */
async function until(page: Page, j: string, name: string, done: (status: string, lines: string) => boolean, label: string, onTick?: (status: string, lines: string) => Promise<void>): Promise<number> {
  const t0 = Date.now();
  let last = "";
  for (;;) {
    await refresh(page);
    const { status, lines } = await read(page, name);
    if (`${status}|${lines}` !== last) { last = `${status}|${lines}`; say(j, `${label}: ${status || "(no card)"} ${lines}`); }
    if (done(status, lines)) return Math.round((Date.now() - t0) / 1000);
    if (status === "Failed" || status === "Stop failed") throw new Error(`${j}: ${name} ${status} while waiting for ${label}: ${lines}`);
    if (onTick) await onTick(status, lines);
    if (Date.now() - t0 > WAIT) throw new Error(`${j}: timed out after ${Math.round(WAIT / 1000)} s waiting for ${label}; last: ${status} ${lines}`);
    await page.waitForTimeout(POLL_MS);
  }
}
async function clean(page: Page, errors: string[]) {
  expect(errors).toEqual([]);
  const text = await page.evaluate(() => document.body.innerText);
  expect(text).not.toMatch(/\bnull\b|undefined|NaN|ApiError/);
  expect(UUID.test(text)).toBe(false); // no id stands in for a name
}
const watch = (page: Page) => { const e: string[] = []; page.on("pageerror", (x) => e.push(x.message)); return e; };
const listApi = async (page: Page) => ((await call(page, "GET", "/api/v1/machine-servers")).body?.servers ?? []) as Array<Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** The create dialog on the cheapest x86 size the live catalog offers, checked against the live quote, then Create. Registers the server for cleanup before anything else is asserted. */
async function createServer(page: Page, j: string): Promise<{ id: string; name: string; hourly: number }> {
  await t(page, "runners-srv-create").click();
  const d = dlg(page);
  const go = d.locator('[data-testid="runners-create-go"]');
  await d.locator("#runners-helper-allow").click(); // D#587: nothing is created until the sandbox helper question is answered
  await expect(go).toHaveText(/^Create server, /);
  const loc = await d.locator("#runners-create-loc").inputValue();
  const cat = (await call(page, "GET", `/api/v1/machine-servers/catalog?location=${loc}`)).body as { server_types: Array<Record<string, any>> }; // eslint-disable-line @typescript-eslint/no-explicit-any
  const offered = cat.server_types
    .filter((s) => s.architecture === "x86")
    .map((s) => ({ name: s.name as string, at: (s.locations as Array<Record<string, any>>).find((l) => l.location === loc && l.available) })) // eslint-disable-line @typescript-eslint/no-explicit-any
    .filter((s) => s.at)
    .sort((a, b) => Number(a.at!.hourly_gross) - Number(b.at!.hourly_gross));
  expect(offered.length).toBeGreaterThan(0);
  const pick = offered[0]!.name;
  if (!(await d.locator(`#runners-size-${pick}`).isVisible())) await d.locator('[data-testid="runners-create-all"]').click();
  await d.locator(`#runners-size-${pick}`).click();
  await expect(d.locator(`#runners-size-${pick}`)).toBeChecked();
  const q = (await call(page, "GET", `/api/v1/machine-servers/quote?server_type=${pick}&location=${loc}`)).body as Record<string, string>;
  // The standard-tier sentence is shown once, before the price; the price and the button carry exactly the quote.
  await expect(d.locator('[data-testid="runners-create-tier"]')).toHaveCount(1);
  await expect(d.locator('[data-testid="runners-create-tier"]')).toHaveText(q.tier_notice!);
  expect(await d.locator('[data-testid="runners-create-tier"]').evaluate((el) => !!(el.compareDocumentPosition(document.querySelector('dialog [data-testid="runners-create-price"]')!) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
  await expect(d.locator('[data-testid="runners-create-price"]')).toHaveText(`€${money(q.monthly_gross!)} a month for the server and €${money(q.ipv4_monthly_gross!)} a month for its IPv4. ${q.billed_by}`);
  await expect(go).toHaveText(`Create server, €${sumMoney(q.monthly_gross!, q.ipv4_monthly_gross!)} a month`);
  const hourly = hourlyEur({ hourly_gross: q.hourly_gross!, ipv4_monthly_gross: q.ipv4_monthly_gross! });
  say(j, `EXPECTED COST: one ${pick} in ${loc} costs about EUR ${hourly.toFixed(4)} an hour (EUR ${sumMoney(q.monthly_gross!, q.ipv4_monthly_gross!)} a month); it is deleted at the end of this run`);
  ledger(j, "size", `${pick} ${loc}`);
  ledger(j, "expected_eur_per_hour", Number(hourly.toFixed(4)));
  spend.beginCreate(pick, loc);
  const [resp] = await Promise.all([page.waitForResponse((r) => new URL(r.url()).pathname === "/api/v1/machine-servers" && r.request().method() === "POST", { timeout: 120_000 }), go.click()]);
  const body = (await resp.json().catch(() => null)) as Record<string, any> | null; // eslint-disable-line @typescript-eslint/no-explicit-any
  if (resp.status() !== 201 || !body?.id) throw new Error(`${j}: the create answered ${resp.status()}; any server it made is removed by the cleanup`);
  spend.endCreate();
  spend.register(body.id, body.name);
  expect((resp.request().postDataJSON() as Record<string, any>).quoted.monthly_gross).toBe(q.monthly_gross); // eslint-disable-line @typescript-eslint/no-explicit-any
  await expect(dlg(page)).toHaveCount(0);
  return { id: body.id as string, name: body.name as string, hourly };
}
async function toOnline(page: Page, j: string, name: string): Promise<void> {
  const s = await until(page, j, name, (st) => ONLINE.includes(st), "online (a real boot, install and registration)");
  ledger(j, "seconds_to_online", s);
  ledger(j, "minutes_to_online", Number((s / 60).toFixed(1)));
}
async function deleteViaCard(page: Page, name: string): Promise<void> {
  await card(page, name).locator('[data-testid="runners-srv-delete"]').click();
  await expect(dlg(page).locator("h2")).toHaveText(`Delete ${name}?`);
  await dlg(page).locator('[data-testid="runners-del-name"]').fill(name);
  await yes(page).click();
  await expect(dlg(page)).toHaveCount(0);
}
async function stopAndWait(page: Page, j: string, name: string, onStep: (n: number, total: number, words: string) => void): Promise<{ seconds: number; reloaded: boolean }> {
  await card(page, name).locator('[data-testid="runners-srv-stop"]').click();
  await expect(dlg(page).locator("h2")).toHaveText(`Stop ${name}?`);
  await expect(dlg(page).locator('[data-testid="runners-stop-list"] li')).toHaveCount(4);
  const t0 = Date.now();
  await yes(page).click();
  await expect(dlg(page)).toHaveCount(0);
  let reloaded = false;
  await until(page, j, name, (st) => st === "Stopped", "Stopped", async (st, lines) => {
    const m = /step (\d+) of (\d+), ([^.|]+)/.exec(lines);
    if (st === "Stopping" && m) {
      onStep(Number(m[1]), Number(m[2]), m[3]!);
      if (!reloaded) { reloaded = true; await reload(page); await expect(card(page, name).locator('[data-testid="runners-stopstart-line"]').first()).toHaveText(/^Stopping: step \d of \d+, /); say(j, "reloaded during Stopping, the step is still on the card"); }
    }
  });
  return { seconds: Math.round((Date.now() - t0) / 1000), reloaded };
}
async function startAndWait(page: Page, j: string, name: string): Promise<{ seconds: number; priceInSheet: boolean }> {
  await card(page, name).locator('[data-testid="runners-srv-start"]').click();
  await expect(dlg(page).locator("h2")).toHaveText(`Start ${name}?`);
  await expect(dlg(page)).toContainText(START_SENTENCE);
  const priceInSheet = /€/.test((await dlg(page).textContent()) ?? "");
  const t0 = Date.now();
  await yes(page).click();
  await expect(dlg(page)).toHaveCount(0);
  if (await card(page, name).locator('[data-testid="runners-srv-add-engine"]').count()) throw new Error(`${j}: Start was refused: every engine on the plan is in use. Free one (or add one as the owner) and run again; this journey never adds an engine. The server stays Stopped and is deleted by the cleanup.`);
  let reloaded = false;
  await until(page, j, name, (st) => ONLINE.includes(st), "running again", async (st) => {
    if (st === "Starting" && !reloaded) { reloaded = true; await reload(page); await expect(card(page, name).locator('[data-testid="runners-server-status"]')).toHaveText(/Starting|Ready|Needs a Claude sign-in/); say(j, "reloaded during Starting"); }
  });
  return { seconds: Math.round((Date.now() - t0) / 1000), priceInSheet };
}

let s1 = { id: "", name: "", hourly: 0 };
let ipBefore = "";

test("the gate: a real run is on staging with the flag, a dry run is on neither", async () => {
  ledger("gate", "origin", REAL ? origin : "dry run on the built dist (mocks)");
  expect(REAL ? origin !== "" : true).toBe(true);
});

test("the spend guard deletes only what the run made (dry run: a failed baseline, a concurrent create, a sweep-made orphan, a lost create)", async () => {
  test.skip(REAL, "the guard's own cases run against the mock only");
  const fresh = () => { const m = new MockHz(); m.stepMs = 20; return { m, sp: new Spend(() => Promise.resolve(m)) }; };
  // A baseline that could not be read: nothing is deleted, and it says so loudly.
  { const { m, sp } = fresh(); const owner = m.make("owners-server");
    const broken = new Spend(() => Promise.reject(new Error("list failed")));
    await expect(broken.start()).rejects.toThrow("list failed");
    await expect(broken.cleanup()).rejects.toThrow(/NOTHING was deleted/);
    await expect(sp.cleanup()).rejects.toThrow(/NOTHING was deleted/);
    expect((await m.list()).map((x) => x.id)).toEqual([owner]); }
  // A server that was there before is never touched; a concurrent create and a sweep-made orphan are reported and left; the run's own server goes.
  { const { m, sp } = fresh(); const owner = m.make("owners-server"); await sp.start();
    const mineId = m.make("made-here"); sp.register(mineId, "made-here");
    const concurrent = m.make("made-by-someone-else"); m.addOrphan("sweep-made-orphan");
    const r = await sp.cleanup();
    expect(r.left).toEqual([]);
    expect(r.foreign.sort()).toEqual(["made-by-someone-else (ready)", "sweep-made-orphan (orphaned)"]);
    const rest = await m.list();
    expect(rest.map((x) => x.id)).toEqual(expect.arrayContaining([owner, concurrent]));
    expect(rest.some((x) => x.id === mineId)).toBe(false);
    expect(rest.some((x) => x.status === "orphaned")).toBe(true); }
  // A create whose answer was lost: its unknown new row (same size and place, inside the window) is deleted, an orphan made in the same window is not.
  const SAME = { server_type: "cx22", location: "fsn1" };
  { const { m, sp } = fresh(); await sp.start(); sp.beginCreate("cx22", "fsn1"); const lost = m.make("lost-answer", "ready", SAME); m.addOrphan("orphan-in-window");
    const r = await sp.cleanup();
    expect(r.left).toEqual([]);
    expect((await m.list()).some((x) => x.id === lost)).toBe(false);
    expect(r.foreign).toEqual(["orphan-in-window (orphaned)"]); }
  // Not deleted, whatever the window says: a different size, a different place, a row created after the window.
  { const { m, sp } = fresh(); await sp.start(); sp.beginCreate("cx22", "fsn1");
    const size = m.make("other-size", "ready", { server_type: "cx32", location: "fsn1" });
    const place = m.make("other-place", "ready", { server_type: "cx22", location: "nbg1" });
    const after = m.make("after-window", "ready", { ...SAME, created_at: new Date(Date.now() + 10 * 60_000).toISOString() });
    const r = await sp.cleanup();
    expect(r.left).toEqual([]);
    expect(r.foreign).toHaveLength(3);
    expect((await m.list()).map((x) => x.id)).toEqual(expect.arrayContaining([size, place, after])); }
  // Two matching candidates: NONE is deleted, both are reported as left.
  { const { m, sp } = fresh(); await sp.start(); sp.beginCreate("cx22", "fsn1"); m.make("twin-a", "ready", SAME); m.make("twin-b", "ready", SAME);
    const r = await sp.cleanup();
    expect(r.left.sort()).toEqual(["twin-a (ready)", "twin-b (ready)"]);
    expect(await m.list()).toHaveLength(2); }
  // Two matching candidates AND a server this run registered: the registered one is still deleted; both candidates are kept and reported as left.
  { const { m, sp } = fresh(); await sp.start(); sp.beginCreate("cx22", "fsn1");
    const mineId = m.make("made-here"); sp.register(mineId, "made-here");
    const twinA = m.make("twin-a", "ready", SAME); const twinB = m.make("twin-b", "ready", SAME);
    const r = await sp.cleanup();
    expect(r.left.sort()).toEqual(["twin-a (ready)", "twin-b (ready)"]);
    expect(r.foreign).toEqual([]);
    const rest = (await m.list()).map((x) => x.id);
    expect(rest).not.toContain(mineId);
    expect(rest.sort()).toEqual([twinA, twinB].sort()); }
  // A server that appears after the first cleanup list is not a candidate, even if it matches the window, size and place.
  { const m = new MockHz(); m.stepMs = 20; let armed = false; let calls = 0;
    const sp = new Spend(() => Promise.resolve({ list: async () => { if (armed && ++calls === 2) m.make("late", "ready", SAME); return m.list(); }, del: (id: string) => m.del(id) }));
    await sp.start(); armed = true; sp.beginCreate("cx22", "fsn1"); const first = m.make("first-lost", "ready", SAME);
    const r = await sp.cleanup();
    expect(r.left).toEqual([]);
    expect((await m.list()).some((x) => x.id === first)).toBe(false);
    expect(r.foreign).toEqual(["late (ready)"]);
    expect((await m.list()).some((x) => x.name === "late")).toBe(true); }
  // A create that answered 201 clears the flag: a later outside server is not swept.
  { const { m, sp } = fresh(); await sp.start(); sp.beginCreate("cx22", "fsn1"); sp.endCreate(); const outside = m.make("outside");
    const r = await sp.cleanup();
    expect(r.foreign).toEqual(["outside (ready)"]);
    expect((await m.list()).some((x) => x.id === outside)).toBe(true); }
  ledger("spend-guard", "cases_passed", 8);
});

test("J6 Hetzner is connected: the state and the 4-character hint, and the token text is nowhere", async ({ page }) => {
  const errors = watch(page);
  await openServers(page);
  await expect(t(page, "runners-cred-text")).toHaveText(/^Connected \(token …\S{4}\)$/);
  const cred = (await call(page, "GET", "/api/v1/machine-credentials/hetzner")).body as Record<string, string>;
  expect(cred.status).toBe("connected");
  expect(cred.token_hint).toMatch(/^\S{4}$/);
  ledger("J6", "hint_chars", cred.token_hint!.length);
  expect(await page.evaluate(() => document.body.innerText)).not.toMatch(/\bhz_[A-Za-z0-9]{20,}|[A-Za-z0-9]{64}/); // no token-shaped text in the page
  await reload(page);
  await expect(t(page, "runners-cred-text")).toHaveText(/^Connected \(token …\S{4}\)$/);
  if (REAL) {
    // The page offers Connect only when no token is connected, so Remove, a Read only token and reconnecting all need the owner to paste tokens (and would drop the working one).
    ledger("J6", "manual_remove_then_reconnect", "needs the owner to paste the token; not run");
    ledger("J6", "read_only_token", process.env.FX_JOURNEY_HETZNER_RO_TOKEN_FILE ? "a read-only token file was named, but it cannot be tried while the real token is connected; skipped" : "skipped: no second token");
  } else {
    // Dry run only: no token connected, a Read only token is refused, nothing is saved.
    mock.cred = "none";
    await reload(page);
    await t(page, "runners-hz-connect").click();
    await dlg(page).locator('[data-testid="runners-hz-token"]').fill("not-a-real-token");
    await dlg(page).locator('[data-testid="runners-hz-save"]').click();
    await expect(dlg(page).locator('[data-testid="runners-hz-error"]')).toHaveText("This token is Read only. Nothing was saved. Make a Read & Write token and try again");
    await expect(t(page, "runners-cred-text")).toHaveText("No Hetzner token is connected.");
    await page.keyboard.press("Escape");
    mock.cred = "connected";
  }
  await clean(page, errors);
});

test("J7 create a server: the tier sentence before the price, the button equals the quote, Create, and a real boot to online", async ({ page }) => {
  test.setTimeout(REAL ? 60 * 60_000 : 90_000);
  const errors = watch(page);
  await openServers(page);
  s1 = await createServer(page, "J7");
  await expect(card(page, s1.name)).toHaveCount(1);
  await expect(t(page, "runners-servers-created")).toHaveCount(0); // the notice ends once the server is in the list
  await toOnline(page, "J7", s1.name);
  ipBefore = String((await listApi(page)).find((s) => s.id === s1.id)?.public_ipv4 ?? "");
  ledger("J7", "ipv4_before_stop", ipBefore);
  await reload(page);
  await expect(card(page, s1.name).locator('[data-testid="runners-server-status"]')).toHaveText(new RegExp(ONLINE.join("|")));
  await clean(page, errors);
});

test("JP-1 stop: the sheet, the step counter with powering off, a reload during Stopping, then Stopped", async ({ page }) => {
  test.setTimeout(REAL ? 60 * 60_000 : 90_000);
  const errors = watch(page);
  await openServers(page);
  await expect(card(page, s1.name).locator('[data-testid="runners-srv-stop"]')).toHaveText(STOP_LABEL);
  const seen = new Set<string>();
  const totals = new Set<number>();
  const r = await stopAndWait(page, "JP-1", s1.name, (_n, total, words) => { seen.add(words); totals.add(total); });
  expect.soft([...totals], "the stop's step total (Ruling 60 says 6, the card's list has 7)").toEqual([PARK_TOTAL]);
  ledger("JP-1", "step_total", [...totals].join(","));
  ledger("JP-1", "saw_powering_off", seen.has("powering the server off"));
  ledger("JP-1", "steps_seen", [...seen].join("; "));
  ledger("JP-1", "seconds_click_to_stopped", r.seconds);
  expect(r.reloaded).toBe(true);
  await reload(page);
  const c = card(page, s1.name);
  await expect(c.locator('[data-testid="runners-server-status"]')).toHaveText("Stopped");
  await expect(c).toContainText("Stopped. Your engine is saved.");
  await expect(c).toContainText("Hetzner no longer bills for this server.");
  expect(UUID.test((await c.textContent()) ?? "")).toBe(false); // no server id on the card
  expect((await listApi(page)).find((s) => s.id === s1.id)?.status).toBe("parked");
  await clean(page, errors);
});

test("JP-2 start: the sheet, a reload during Starting, then running again on a new server", async ({ page }) => {
  test.setTimeout(REAL ? 60 * 60_000 : 90_000);
  const errors = watch(page);
  await openServers(page);
  const r = await startAndWait(page, "JP-2", s1.name);
  ledger("JP-2", "seconds_click_to_running", r.seconds);
  ledger("JP-2", "price_shown_in_start_sheet", r.priceInSheet); // the Start sheet is the sentence only; the brief asked for a price confirm, so this records what it really does
  await reload(page);
  await expect(card(page, s1.name).locator('[data-testid="runners-server-status"]')).toHaveText(new RegExp(ONLINE.join("|")));
  const after = String((await listApi(page)).find((s) => s.id === s1.id)?.public_ipv4 ?? "");
  ledger("JP-2", "ipv4_after_start", after);
  ledger("JP-2", "ipv4_changed", after !== "" && after !== ipBefore);
  await clean(page, errors);
});

test("JP-3 a stop that fails keeps the server and offers Retry, which completes (dry run: needs a fault in the provider)", async ({ page }) => {
  test.skip(REAL, "a real run cannot make Hetzner fail a snapshot; the dry run covers the card's failure and Retry");
  const errors = watch(page);
  await openServers(page);
  mock.fault = "snapshotting";
  await card(page, s1.name).locator('[data-testid="runners-srv-stop"]').click();
  await yes(page).click();
  await until(page, "JP-3", s1.name, (st) => st === "Stop failed", "Stop failed");
  await expect(card(page, s1.name)).toContainText("Your server still exists and is still billed.");
  mock.fault = null;
  await card(page, s1.name).locator('[data-testid="runners-srv-park-retry"]').click();
  await until(page, "JP-3", s1.name, (st) => st === "Stopped", "Stopped after Retry");
  expect((await listApi(page)).filter((s) => s.status === "parked")).toHaveLength(1);
  await startAndWait(page, "JP-3", s1.name);
  ledger("JP-3", "retry_completed", true);
  await clean(page, errors);
});

test("JP-4 a reload mid-stop finds the same job and finishes with one stopped server (dry run: the worker crash itself cannot be induced)", async ({ page }) => {
  test.skip(REAL, "killing the cloud's worker mid-stop is not possible in a real run");
  const errors = watch(page);
  await openServers(page);
  await stopAndWait(page, "JP-4", s1.name, () => undefined); // reloads at the first step it sees and still ends Stopped
  expect((await listApi(page)).filter((s) => s.status === "parked")).toHaveLength(1);
  await startAndWait(page, "JP-4", s1.name);
  ledger("JP-4", "one_stopped_server", true);
  await clean(page, errors);
});

test("J9 delete the server on its card; a reload shows it gone", async ({ page }) => {
  test.setTimeout(REAL ? 60 * 60_000 : 90_000);
  const errors = watch(page);
  await openServers(page);
  await deleteViaCard(page, s1.name);
  const s = await until(page, "J9", s1.name, (st) => st === "", "gone from the list");
  ledger("J9", "seconds_to_gone", s);
  await reload(page);
  await expect(card(page, s1.name)).toHaveCount(0);
  expect((await listApi(page)).some((x) => x.id === s1.id)).toBe(false);
  spend.forget(s1.id);
  await clean(page, errors);
});

test("J10 a server deleted outside is swept off the card, and an orphan can be kept", async ({ page }) => {
  test.setTimeout(REAL ? 90 * 60_000 : 90_000);
  test.skip(REAL && process.env.FX_JOURNEY_J10 !== "1", "J10 needs the owner to delete a server in the Hetzner console: set FX_JOURNEY_J10=1 when they are ready");
  const errors = watch(page);
  await openServers(page);
  const s2 = await createServer(page, "J10");
  await toOnline(page, "J10", s2.name);
  if (REAL) {
    const file = process.env.JOURNEY_J10_DONE_FILE ?? "test-results/j10-console-deleted";
    say("J10", `MANUAL STEP: delete the server named ${s2.name} in the Hetzner console now (Cloud Console, project of the connected token), then run: touch ${file}`);
    const t0 = Date.now();
    while (!existsSync(file)) { if (Date.now() - t0 > 30 * 60_000) throw new Error("J10: the console delete was not confirmed within 30 minutes; the cleanup deletes the server"); await page.waitForTimeout(5000); }
    const secret = process.env.JOURNEY_CRON_SECRET;
    if (secret) {
      const r = await fetch(`${origin}/api/cron/reconcile`, { headers: { authorization: `Bearer ${secret}` } }); // the secret is never printed
      say("J10", `the reconcile cron answered ${r.status}`);
      ledger("J10", "sweep_trigger", `cron route, answered ${r.status}`);
    } else {
      say("J10", "MANUAL STEP: run the sweep (see journeys/machines-real.md), then the journey keeps reading the card");
      ledger("J10", "sweep_trigger", "manual");
    }
  } else {
    mock.consoleDelete(s2.id);
    mock.sweep();
  }
  const s = await until(page, "J10", s2.name, (st) => st === "", "gone after the sweep");
  ledger("J10", "seconds_sweep_to_gone", s);
  await reload(page);
  await expect(card(page, s2.name)).toHaveCount(0);
  expect((await listApi(page)).some((x) => x.id === s2.id)).toBe(false);
  spend.forget(s2.id);
  // The orphan: a labelled server nobody made here. Dry run: the mock makes one. Real: only when the owner made one by hand and named it.
  const orphan = REAL ? process.env.JOURNEY_ORPHAN_NAME ?? "" : "fx-orphan";
  if (orphan === "") ledger("J10", "orphan_keep_it", "skipped: set JOURNEY_ORPHAN_NAME to a hand-made labelled server");
  else {
    if (!REAL) mock.addOrphan(orphan);
    await until(page, "J10", orphan, (st) => st === "A server we created that isn't linked any more", "orphaned");
    const c = card(page, orphan);
    await c.locator('[data-testid="runners-srv-keep"]').click();
    await expect(c.locator('[data-testid="runners-server-line"]')).toHaveText("You chose to keep it. We leave it alone.");
    await expect(c.locator('[data-testid="runners-srv-keep"]')).toHaveCount(0);
    await expect(c.locator('[data-testid="runners-srv-delete-orphan"]')).toBeVisible(); // never pressed: the server is the owner's
    await reload(page);
    await expect(card(page, orphan).locator('[data-testid="runners-server-line"]')).toHaveText("You chose to keep it. We leave it alone.");
    ledger("J10", "orphan_keep_it", "kept; shown after reload");
  }
  await clean(page, errors);
});
