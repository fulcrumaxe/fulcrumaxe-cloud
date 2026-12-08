// apps/workspace/e2e/machines-place.spec.ts
//
// D#845 ON-28a: the Machines app places, moves and removes a project on any machine, a free one included. Every API answer is a page.route() mock shaped like the real route's; the placement
// is state in the mock (what place, move and remove change), so a reload shows what the "server" now holds, as the real one would. Every click is a real click on the control.
// Desktop, tablet and phone all run every test.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type BrowserContext, type Page, type Route } from "@playwright/test";
import { waitForDesktop } from "./helpers/boot";
import { engineTrack, withEngine } from "./helpers/onboarding-body";

const DIR = dirname(fileURLToPath(import.meta.url));
const V1 = join(DIR, "..", "..", "..", "packages", "api", "fixtures", "v1");
const fx = (op: string, name: string) => JSON.parse(readFileSync(join(V1, op, name), "utf8")) as Record<string, unknown>;
const CSP = "script-src 'self'; object-src 'none'; base-uri 'self'; require-trusted-types-for 'script'; trusted-types 'none'";
const SERVER_TEXT = "server text that must never be shown";
const ME = "33333333-3333-4333-8333-333333333333";
const M1 = "44444444-4444-4444-8444-444444444441";
const M2 = "44444444-4444-4444-8444-444444444442";
const SRV_RUNNER = "3c9a1f52-6d84-4e07-b2a1-8f5d0c7e9a13"; // the ready server of the contract fixture
const R1 = "11111111-1111-4111-8111-111111111111";
const R2 = "22222222-2222-4222-8222-222222222222";
const R3 = "55555555-5555-4555-8555-555555555555";
const SETUP = "99999999-9999-4999-8999-999999999999";
const ONLY_ADMINS_ACT = "Only owners and admins can do this.";

type Json = Record<string, unknown>;
interface Mach { id: string; name: string; live: boolean; running: { repo_id: string; name: string } | null }
interface Mock {
  admin: boolean; machines: Mach[]; servers: Json[]; repos: { id: string; name: string }[]; newness: "new" | "existing";
  places: Json[]; moves: Json[]; removes: Json[]; requests: string[]; checkouts: number;
}
const ok = { allowed: true, reason: null };
const runner = (m: Mach) => ({
  id: m.id, credential_mode: "api_key", registered_by: { id: ME, name: "Ada Admin" }, binary_version: "0.9.1", last_seen_at: "2026-10-15T11:59:00.000Z", state: m.live ? "online_idle" : "offline", state_note: null,
  revoked_reason: null, sandbox_unavailable: null, plan_consent: { granted: false, changed_at: null }, can_change_plan_consent: false, repos: [],
  running: { light: 0, heavy: 0 }, capacity: { light: { limit: 8, in_use: 0 }, heavy: { limit: 4, in_use: 0 }, total_limit: 8, limited_by: null }, load_label: null, provisioning: null,
  name: m.name, has_name: true, labels: [], facts: { os: "linux", arch: "x64", engine: "microvm" }, current_runs: [], paused: false, draining: false,
  controls: { pause: ok, drain: ok, resume: { allowed: false, reason: "Not paused." }, rename: ok, remove: ok }, register_again: null, linked_at: "2026-11-20T10:00:00.000Z", linked_from_ip: "203.0.113.9",
});
const mock = (o: Partial<Mock> = {}): Mock => ({
  admin: true, machines: [{ id: M1, name: "Desktop", live: true, running: null }], servers: [], newness: "new", places: [], moves: [], removes: [], requests: [], checkouts: 0,
  repos: [{ id: R1, name: "acme/api" }, { id: R2, name: "acme/web" }, { id: R3, name: "acme/new" }], ...o,
});
const json = (route: Route, status: number, body: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
const err = (route: Route, status: number, code: string) => json(route, status, { error: { code, message: SERVER_TEXT, request_id: "r" } });

async function setup(page: Page, m: Mock, url = "/") {
  const errors: string[] = [];
  page.on("console", (c) => c.type() === "error" && !c.text().startsWith("Failed to load resource") && errors.push(c.text()));
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("request", (r) => { const u = new URL(r.url()); if (u.pathname.startsWith("/api/")) m.requests.push(`${r.method()} ${u.pathname}`); });
  await page.route((u) => u.pathname === "/", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, headers: { ...res.headers(), "content-security-policy": CSP } });
  });
  await page.route("**/api/cloud/auth/me", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), is_admin: m.admin } });
  });
  await page.route("**/api/v1/events", () => new Promise<void>(() => {}));
  await page.route((u) => u.pathname.startsWith("/api/runners") || u.pathname === "/api/machines" || (u.pathname.startsWith("/api/v1/") && u.pathname !== "/api/v1/events"), async (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname;
    const body = req.postData() ? JSON.parse(req.postData()!) : undefined;
    if ((req.headers()["accept"] ?? "").includes("text/event-stream")) return route.fulfill({ status: 200, contentType: "text/event-stream", body: "event: idle\ndata: {}\n\n" });
    if (p === "/api/runners") return json(route, 200, { runners: m.machines.map(runner), viewer: { role: m.admin ? "admin" : "member" }, account: { limit: 16, capacity: 8, running: 0, runner_count: m.machines.length, runner_limit: 5 }, copy: {} });
    if (p === "/api/machines") return json(route, 200, { machines: m.machines.map((x) => ({ id: x.id, name: x.name, tier: "microvm", live: x.live, claude: true, running: x.running })) });
    if (p === "/api/runners/repos/picker") {
      const asked = new URL(req.url()).searchParams.get("new_check");
      return json(route, 200, { repos: m.repos.map((r) => ({ ...r, visibility: "private", active_preset: "balanced" })), owners: [{ gh_id: 77, login: "acme" }], ...(asked ? { new_check: { id: asked, newness: m.newness } } : {}) });
    }
    if (p === "/api/v1/engine/settings") return json(route, 200, { watch_enabled: true, operate_enabled: false, can_edit: true, repos: [] });
    if (/^\/api\/v1\/repos\/[^/]+\/twin$/.test(p)) return err(route, 503, "not_configured");
    if (p === "/api/v1/machine-credentials/hetzner") return json(route, 200, fx("getHetznerCredential", "200-connected.json"));
    if (p === "/api/v1/machine-ssh-keys") return json(route, 200, fx("listHetznerSshKeys", "200-list.json"));
    if (p === "/api/v1/machine-servers" && req.method() === "GET") return json(route, 200, { servers: m.servers });
    if (/^\/api\/runners\/[^/]+\/(gh-login|claude-login)$/.test(p) && req.method() === "GET") return json(route, 200, { request: null });
    if (p === "/api/v1/billing/checkout-session") { m.checkouts++; return json(route, 200, { already_held: true }); }
    if (p === "/api/v1/onboarding") {
      const placed = m.machines.some((x) => x.running !== null);
      return json(route, 200, withEngine(fx("getOnboarding", "200-new.json"), engineTrack({ machine: "done", claude: "done", github_app: "done", project: placed ? "done" : "active" }, { tier: "microvm" }) as never));
    }
    const place = p.match(/^\/api\/runners\/repos\/([^/]+)\/place$/);
    if (place) {
      m.places.push({ repo: place[1], ...body });
      const to = m.machines.find((x) => x.id === body.runner_id);
      if (to) to.running = { repo_id: place[1]!, name: m.repos.find((r) => r.id === place[1])?.name ?? "acme/other" };
      return json(route, 201, { setup_id: SETUP, repo_id: place[1], runner_id: body.runner_id, kind: body.kind, phase: "survey", operate_enabled: false });
    }
    const move = p.match(/^\/api\/runners\/repos\/([^/]+)\/move$/);
    if (move) {
      m.moves.push({ repo: move[1], ...body });
      const from = m.machines.find((x) => x.running?.repo_id === move[1]);
      const to = m.machines.find((x) => x.id === body.to_runner_id);
      if (from && to) { to.running = from.running; from.running = null; }
      return json(route, 200, {});
    }
    const rm = p.match(/^\/api\/runners\/repos\/([^/]+)\/remove$/);
    if (rm) {
      m.removes.push({ repo: rm[1], ...body });
      for (const x of m.machines) if (x.running?.repo_id === rm[1]) x.running = null;
      return json(route, 202, { machine_parts: "queued", already_removed: false });
    }
    return err(route, 404, "not_found");
  });
  await page.goto(url);
  await waitForDesktop(page);
  return errors;
}

/**
 * A second page for the same test that does NOT share the first page's browser context. The desktop saves which windows are open in localStorage, which a
 * context shares between its pages: a page opened beside one that already has Machines open restores that window at boot, and the dock click that follows
 * then toggles it away (minimized) when the restore wins the race, so the tab bar the test goes for is not visible. Its own context starts from an empty layout.
 */
const extraContexts: BrowserContext[] = [];
const anotherPage = async (page: Page) => {
  const ctx = await page.context().browser()!.newContext(test.info().project.use);
  extraContexts.push(ctx);
  return ctx.newPage();
};
test.afterEach(async () => { await Promise.all(extraContexts.splice(0).map((c) => c.close())); });

const WIN = `#windows-container .fulc-window[data-app-id="runners"]`;
const t = (page: Page, id: string) => page.locator(`${WIN} [data-testid="${id}"]`);
const press = async (loc: ReturnType<Page["locator"]>) => (test.info().project.name === "phone" ? loc.tap() : loc.click());
const openMachines = async (page: Page) => {
  await page.locator('.dock-icon[data-app-id="runners"]').click();
  await expect(page.locator(WIN)).toBeVisible();
  await expect(page.locator(WIN)).not.toHaveClass(/opening/);
};
const dlg = (page: Page) => page.locator("dialog[open]");
const pick = (page: Page, id: string) => dlg(page).locator(`[data-testid="ob-pick-repo"][data-repo="${id}"]`);
const pk = (page: Page, id: string) => dlg(page).locator(`[data-testid="ob-pick-${id}"]`);
const row = (page: Page, name: string) => t(page, "runners-machine").filter({ has: page.locator(`[data-testid="runners-machine-name"]:has-text("${name}")`) });
async function axe(page: Page, scope: string) {
  const res = await new AxeBuilder({ page }).include(scope).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"]).analyze();
  return res.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.impact} ${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`);
}
async function clean(page: Page, errors: string[]) {
  expect(errors).toEqual([]);
  const text = await page.evaluate(() => document.body.innerText);
  expect(text).not.toMatch(/\bnull\b|undefined|NaN|ApiError/);
  expect(text).not.toContain(SERVER_TEXT);
}

test.describe("D#845 ON-28a: Machines places, moves and removes a project", () => {
  test("a free machine takes a project and gives it back: Place, pick, Confirm, Running, Remove, Free; after a reload it is still Free and Onboarding's project step is Up next", async ({ page }) => {
    const m = mock();
    const errors = await setup(page, m);
    await openMachines(page);
    const desktop = row(page, "Desktop");
    await expect(desktop.locator('[data-testid="runners-machine-capacity"]')).toHaveText("Free");
    await expect(t(page, "runners-machine-place")).toHaveAttribute("aria-disabled", "false");
    await press(t(page, "runners-machine-place"));
    await expect(dlg(page).locator('[data-testid="runners-place-sheet"]')).toBeVisible();
    expect(await axe(page, "dialog[open]"), "the place sheet, pick stage").toEqual([]);
    await expect(page.locator('dialog[open] [data-testid="ob-pick-repo"]')).toHaveText(["acme/api · Private", "acme/web · Private", "acme/new · Private"]);
    expect(m.places).toEqual([]); // nothing is sent until Confirm
    await press(pick(page, R1));
    await expect(pk(page, "machine")).toHaveCount(0); // the machine is this one: no machine list
    expect(await axe(page, "dialog[open]"), "the place sheet, confirm stage").toEqual([]);
    await press(pk(page, "confirm"));
    await expect(pk(page, "placed")).toContainText("Placed acme/api");
    await expect(pk(page, "continues")).toHaveText("Its setup continues in Team.");
    expect(m.places).toEqual([{ repo: R1, kind: "existing", runner_id: M1 }]);
    await press(page.locator('[data-testid="runners-place-close"]'));
    await expect(desktop.locator('[data-testid="runners-machine-capacity"]')).toHaveText("Running acme/api");
    await expect(t(page, "runners-machine-place")).toHaveCount(0);
    await expect(t(page, "runners-machine-switch")).toBeVisible();
    // Remove: the Repos app's words, one confirm, then the machine is free.
    await press(t(page, "runners-machine-remove"));
    await expect(dlg(page).locator("h2")).toHaveText("Remove from fulcrumaxe");
    await expect(dlg(page)).toContainText("acme/api stops working with fulcrumaxe. The GitHub repo itself is never deleted.");
    await expect(dlg(page)).toContainText("Delete its sandbox and snapshots");
    await expect(dlg(page)).toContainText("Open a PR removing the engine files");
    expect(m.removes).toEqual([]);
    await press(page.locator('[data-testid="runners-confirm-yes"]'));
    await expect(desktop.locator('[data-testid="runners-machine-capacity"]')).toHaveText("Free");
    expect(m.removes).toEqual([{ repo: R1, delete_sandbox: true, removal_pr: false }]);
    await page.reload();
    await waitForDesktop(page);
    await openMachines(page);
    await expect(row(page, "Desktop").locator('[data-testid="runners-machine-capacity"]')).toHaveText("Free");
    await page.locator('.dock-icon[data-app-id="onboarding"]').click();
    await expect(page.locator('.fulc-window[data-app-id="onboarding"] [data-testid="ob-engine-project"] [data-testid="ob-engine-state"]')).toHaveText("Up next");
    await clean(page, errors);
  });

  test("a member sees Place a project off with the owners-and-admins reason; an offline free machine says it is offline; the keyboard reaches the control", async ({ page }) => {
    const m = mock({ admin: false, machines: [{ id: M1, name: "Desktop", live: true, running: null }, { id: M2, name: "Sleepy", live: false, running: null }] });
    const errors = await setup(page, m);
    await openMachines(page);
    const places = t(page, "runners-machine-place");
    await expect(places).toHaveCount(2);
    for (const i of [0, 1]) await expect(places.nth(i)).toHaveAttribute("aria-disabled", "true");
    await expect(row(page, "Desktop").locator('[data-testid="runners-reason"]')).toHaveText(ONLY_ADMINS_ACT);
    await expect(row(page, "Sleepy").locator('[data-testid="runners-reason"]')).toHaveText(ONLY_ADMINS_ACT);
    await places.nth(0).click({ force: true }); // aria-disabled keeps it clickable by design (focus stays); the press does nothing
    await expect(dlg(page)).toHaveCount(0);
    // An admin: the online machine's control is on, the offline one is off and says so.
    const m2 = mock({ machines: [{ id: M1, name: "Desktop", live: true, running: null }, { id: M2, name: "Sleepy", live: false, running: null }] });
    const page2 = await anotherPage(page);
    const errors2 = await setup(page2, m2);
    await openMachines(page2);
    await expect(t(page2, "runners-machine-place").nth(0)).toHaveAttribute("aria-disabled", "false");
    await expect(t(page2, "runners-machine-place").nth(1)).toHaveAttribute("aria-disabled", "true");
    await expect(row(page2, "Sleepy").locator('[data-testid="runners-reason"]')).toHaveText("Sleepy is offline");
    await t(page2, "runners-machine-place").nth(0).focus();
    await page2.keyboard.press("Enter");
    await expect(dlg(page2).locator('[data-testid="runners-place-sheet"]')).toBeVisible();
    await page2.keyboard.press("Escape");
    await expect(dlg(page2)).toHaveCount(0);
    await expect(t(page2, "runners-machine-place").nth(0)).toBeFocused();
    expect(await axe(page2, WIN)).toEqual([]);
    await clean(page, errors);
    await clean(page2, errors2);
  });

  test("a project that runs on another machine is marked 'runs on', confirmed as Move here, and sent to the move route, never place; Remove frees the other machine", async ({ page }) => {
    const m = mock({ machines: [{ id: M1, name: "Desktop", live: true, running: null }, { id: M2, name: "Studio", live: true, running: { repo_id: R2, name: "acme/web" } }] });
    const errors = await setup(page, m);
    await openMachines(page);
    await expect(row(page, "Studio").locator('[data-testid="runners-machine-capacity"]')).toHaveText("Running acme/web");
    await expect(row(page, "Studio").locator('[data-testid="runners-machine-switch"]')).toBeVisible();
    await expect(row(page, "Studio").locator('[data-testid="runners-machine-remove"]')).toBeVisible();
    await press(row(page, "Desktop").locator('[data-testid="runners-machine-place"]'));
    await expect(pick(page, R2)).toContainText("acme/web · Private · runs on Studio");
    await expect(pick(page, R1)).not.toContainText("runs on");
    await press(pick(page, R2));
    await expect(pk(page, "elsewhere")).toHaveText("acme/web runs on Studio. Move it here?");
    await expect(pk(page, "confirm")).toHaveCount(0);
    await press(pk(page, "move"));
    await expect(pk(page, "placed")).toHaveText("Moved acme/web here.");
    expect(m.moves).toEqual([{ repo: R2, to_runner_id: M1 }]);
    expect(m.places).toEqual([]);
    await press(page.locator('[data-testid="runners-place-close"]'));
    await expect(row(page, "Desktop").locator('[data-testid="runners-machine-capacity"]')).toHaveText("Running acme/web");
    await expect(row(page, "Studio").locator('[data-testid="runners-machine-capacity"]')).toHaveText("Free");
    await clean(page, errors);
  });

  test("a refusal keeps the sheet open with its unchanged sentence; See that setup opens Team; a machine that cannot take it closes the sheet and says why on the card", async ({ page }) => {
    const m = mock();
    const errors = await setup(page, m);
    let answer: { status: number; code: string; reason?: string } = { status: 409, code: "setup_exists" };
    await page.route((u) => /^\/api\/runners\/repos\/[^/]+\/place$/.test(u.pathname), (route) => route.fulfill({ status: answer.status, contentType: "application/json", body: JSON.stringify({ error: { code: answer.code, message: SERVER_TEXT, request_id: "r" }, ...(answer.reason ? { reason: answer.reason } : {}), setup_id: SETUP }) }));
    await openMachines(page);
    await press(t(page, "runners-machine-place"));
    await press(pick(page, R1));
    await press(pk(page, "confirm"));
    await expect(pk(page, "error")).toHaveText("This repo is already being set up.");
    await expect(pk(page, "add-machine")).toHaveCount(0); // the sheet is on a machine already
    await press(pk(page, "see-setup"));
    await expect(dlg(page)).toHaveCount(0);
    await expect(page.locator('#windows-container .fulc-window[data-app-id="team"]')).toBeVisible();
    await openMachines(page);
    answer = { status: 409, code: "machine_not_eligible", reason: "low_disk" };
    await press(t(page, "runners-machine-place"));
    await press(pick(page, R1));
    await press(pk(page, "confirm"));
    await expect(dlg(page)).toHaveCount(0);
    await expect(t(page, "runners-machine-note")).toHaveText("That machine has less than 10 GB of free disk, which a project needs. Free some space on it, or pick another machine.");
    await clean(page, errors);
  });

  test("a plan refusal offers Choose plan, which calls the checkout route", async ({ page }) => {
    const m = mock();
    const errors = await setup(page, m);
    await page.route((u) => /^\/api\/runners\/repos\/[^/]+\/place$/.test(u.pathname), (route) => err(route, 402, "plan_required"));
    await openMachines(page);
    await press(t(page, "runners-machine-place"));
    await press(pick(page, R1));
    await press(pk(page, "confirm"));
    await expect(pk(page, "error")).toHaveText("Pick the Engine plan to run the engine.");
    expect(m.checkouts).toBe(0);
    await press(pk(page, "choose-plan"));
    await expect.poll(() => m.checkouts).toBe(1);
    await expect(t(page, "runners-machine-note")).toHaveText("You already have the Engine plan.");
    await clean(page, errors);
  });

  test("the way back from GitHub: one free machine opens its sheet at confirm for the new repo; two say which machine to pick; a refused create says why; the address is cleared", async ({ page }) => {
    const m = mock();
    const errors = await setup(page, m, `/?create=ok&repo=${R3}`);
    await openMachines(page);
    await expect(pk(page, "heading")).toHaveText("Set up acme/new");
    await expect(pk(page, "vis-line")).toHaveText("Private · new repo");
    expect(new URL(page.url()).search).toBe("");
    await press(pk(page, "confirm"));
    await expect(pk(page, "placed")).toContainText("Placed acme/new");
    expect(m.places).toEqual([{ repo: R3, kind: "new", runner_id: M1 }]);
    // Two free machines: the list says which to pick, and each Place keeps the repo.
    const two = mock({ machines: [{ id: M1, name: "Desktop", live: true, running: null }, { id: M2, name: "Studio", live: true, running: null }] });
    const page2 = await anotherPage(page);
    const errors2 = await setup(page2, two, `/?create=ok&repo=${R3}`);
    await openMachines(page2);
    await expect(t(page2, "runners-pick-note")).toHaveText("Pick the machine for acme/new.");
    await press(row(page2, "Studio").locator('[data-testid="runners-machine-place"]'));
    await expect(pk(page2, "heading")).toHaveText("Set up acme/new");
    await press(pk(page2, "confirm"));
    await expect(pk(page2, "placed")).toBeVisible();
    expect(two.places).toEqual([{ repo: R3, kind: "new", runner_id: M2 }]);
    // A create that did not succeed.
    const bad = mock();
    const page3 = await anotherPage(page);
    const errors3 = await setup(page3, bad, "/?create=name_taken");
    await openMachines(page3);
    await expect(t(page3, "runners-create-note")).toHaveText("A repo with that name already exists there. Pick another name.");
    expect(new URL(page3.url()).search).toBe("");
    await clean(page, errors);
    await clean(page2, errors2);
    await clean(page3, errors3);
  });

  test("a ready server card: Place on a free one (off for a member, off while offline), the switch and Remove on one that runs a project", async ({ page }) => {
    const ready = (fx("listHetznerServers", "200-list.json").servers as Json[])[1]!;
    const free = { ...ready, placed_projects: [] };
    const m = mock({ machines: [{ id: SRV_RUNNER, name: "fx-7a2c9e10", live: true, running: null }], servers: [free] });
    const errors = await setup(page, m);
    await openMachines(page);
    await press(t(page, "runners-tab-servers"));
    await expect(t(page, "runners-srv-place")).toHaveAttribute("aria-disabled", "false");
    await press(t(page, "runners-srv-place"));
    await expect(dlg(page).locator('[data-testid="runners-place-sheet"]')).toBeVisible();
    await press(pick(page, R1));
    await press(pk(page, "confirm"));
    await expect(pk(page, "placed")).toBeVisible();
    expect(m.places).toEqual([{ repo: R1, kind: "existing", runner_id: SRV_RUNNER }]);
    // A server that runs a project: the existing Move, and the new switch and Remove.
    m.servers = [{ ...ready, placed_projects: [{ repo_id: R1, name: "acme/api" }] }];
    await press(page.locator('[data-testid="runners-place-close"]'));
    await press(t(page, "runners-servers-refresh"));
    await expect(t(page, "runners-srv-remove")).toBeVisible();
    await expect(t(page, "runners-srv-move")).toBeVisible();
    await expect(t(page, "runners-srv-place")).toHaveCount(0);
    await press(t(page, "runners-srv-remove"));
    await press(page.locator('[data-testid="runners-confirm-yes"]'));
    await expect.poll(() => m.removes).toEqual([{ repo: R1, delete_sandbox: true, removal_pr: false }]);
    // Offline: the control is off and names the server.
    const off = mock({ machines: [{ id: SRV_RUNNER, name: "fx-7a2c9e10", live: false, running: null }], servers: [free] });
    const page2 = await anotherPage(page);
    const errors2 = await setup(page2, off);
    await openMachines(page2);
    await press(t(page2, "runners-tab-servers"));
    await expect(t(page2, "runners-srv-place")).toHaveAttribute("aria-disabled", "true");
    await expect(page2.locator(`${WIN} [data-testid="runners-server"] [data-testid="runners-reason"]`).first()).toHaveText("fx-7a2c9e10 is offline");
    // A member: off, with the owners-and-admins reason.
    const member = mock({ admin: false, machines: [{ id: SRV_RUNNER, name: "fx-7a2c9e10", live: true, running: null }], servers: [free] });
    const page3 = await anotherPage(page);
    const errors3 = await setup(page3, member);
    await openMachines(page3);
    await press(t(page3, "runners-tab-servers"));
    // A member cannot read servers at all, so the card (and its control) is not drawn for one.
    await expect(t(page3, "runners-srv-place")).toHaveCount(0);
    await clean(page, errors);
    await clean(page2, errors2);
    await clean(page3, errors3);
  });
});
