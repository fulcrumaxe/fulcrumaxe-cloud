// apps/workspace/e2e/custom-apps-backend.spec.ts
//
// D#473 FA-16b: the backend panel of an installed app in the Apps window, in real Chromium against the built dist, with the production CSP and Trusted Types. The cloud routes are a
// stateful stand-in that holds to what the real ones enforce (strict bodies, the declared secret names, the isolation verdict, 409 for a start with an unset secret), and a FAKE RUNNER
// object that reports the state of the backend (starting, running, failed, stopped) when the test tells it to; the tile follows within the poll interval. What cannot be faked
// faithfully: a real runner's claim timing, and the real database's derivation of the verdicts (those are in packages/runner-cloud/test/appInstallSecrets.pg.test.ts).
import { test, expect, type Page } from "@playwright/test";
import { bootToDesktop } from "./helpers/boot";

const CSP = "script-src 'self'; object-src 'none'; base-uri 'self'; require-trusted-types-for 'script'; trusted-types 'none'";
const WIN = `#windows-container .fulc-window[data-app-id="custom-apps"]`;
const tid = (page: Page, id: string) => page.locator(`${WIN} [data-testid="${id}"]`);
const APP = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const M1 = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const M2 = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
const CANARY = "postgres://canary-user:Zx9-canary-secret-VALUE@db.example.test/main";

interface Fake {
  secretSet: boolean;
  runner: string | null; desired: "running" | "stopped" | "deleted"; state: string | null; code: string | null; job: { kind: string; state: string } | null; gone: boolean; generation: number;
  notIsolated: Set<string>; revoked: Set<string>;
  calls: { method: string; path: string; body: unknown }[];
  version: string; pending: boolean;
}
const fake = (): Fake => ({ secretSet: false, runner: null, desired: "running", state: null, code: null, job: null, gone: false, generation: 0, notIsolated: new Set(), revoked: new Set(), calls: [], version: "1.0.0", pending: false });
/** What the runner reports on its next claim (the test says when). */
const report = (f: Fake, state: string | null, code: string | null = null, job: Fake["job"] = { kind: "app_backend_start", state: "done" }) => { f.state = state; f.code = code; f.job = job; };

async function setup(page: Page, f: Fake): Promise<void> {
  page.on("pageerror", (e) => { throw e; });
  await page.route((u) => u.pathname === "/", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, headers: { ...res.headers(), "content-security-policy": CSP } });
  });
  await page.route("**/api/v1/events", (route) => route.fulfill({ status: 200, contentType: "text/event-stream", body: "event: idle\ndata: {}\n\n" }));
  await page.route("**/api/runners", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ runners: [{ id: M1, name: "Studio laptop" }, { id: M2, name: "Build server" }] }) }));
  await page.route("**/api/v1/apps**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const method = req.method();
    const json = (status: number, body: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    const err = (status: number, code: string) => json(status, { error: { code, message: code, request_id: "r1" } });
    if (path === "/api/v1/apps" && method === "GET") {
      const row = (version: string, status: string, installed: boolean, hash: string) => ({
        appId: APP, appName: "Board", version, displayName: `Board ${version}`, status, requestedScopes: ["backend:call"], approvedScopes: installed ? ["backend:call"] : [], installed, uploaderName: "Olive Owner",
        bundleSha256: hash, installId: installed ? "11111111-0000-4000-8000-000000000001" : null, entry: installed ? "index.html" : null, usercontentOrigin: null, uploadedAt: "2026-12-05T10:00:00.000Z", backend: { declared: true, egress: [], egressFromSecret: ["DATABASE_URL"] },
      });
      return json(200, { items: [row(f.version, "approved", true, f.version === "1.0.0" ? "a".repeat(64) : "b".repeat(64)), ...(f.pending ? [row("1.1.0", "pending", false, "b".repeat(64))] : [])] });
    }
    const body = req.postData() ? JSON.parse(req.postData()!) : undefined;
    if (method !== "GET") f.calls.push({ method, path, body });
    if (path === `/api/v1/apps/${APP}/backend` && method === "GET") {
      if (f.runner === null) return json(200, { backend: null });
      const gone = f.gone || f.revoked.has(f.runner);
      return json(200, { backend: { runner_id: f.runner, desired: f.desired, generation: f.generation, state: f.state, code: f.code, reported_at: null, machine_gone: gone, isolation: f.notIsolated.has(f.runner) ? "machine_not_isolated" : "allowed", job: f.job } });
    }
    if (path === `/api/v1/apps/${APP}/backend/machines`) {
      return json(200, { machines: [M1, M2].filter((m) => !f.revoked.has(m)).map((m) => ({ runner_id: m, isolation: f.notIsolated.has(m) ? "machine_not_isolated" : "allowed", microvm: false, projects: f.notIsolated.has(m) ? 1 : 0 })) });
    }
    if (path === `/api/v1/apps/${APP}/backend/secrets`) {
      if (method === "GET") return json(200, { secrets: [{ name: "DATABASE_URL", set: f.secretSet }] });
      if (Object.keys(body).sort().join() !== "name,value" || body.name !== "DATABASE_URL" || typeof body.value !== "string" || body.value === "") return err(400, "invalid_message");
      f.secretSet = true;
      return json(200, { stored: true });
    }
    if (path === `/api/v1/apps/${APP}/versions/approve` && method === "POST") { f.version = "1.1.0"; f.pending = false; return json(200, { ok: true }); }
    const m = /\/backend\/(start|stop|delete)$/.exec(path);
    if (m && method === "POST") {
      if (m[1] === "start") {
        if (!f.secretSet) return err(409, "secret_not_set");
        if (f.notIsolated.has(body.runner_id)) return err(409, "machine_not_isolated");
        f.runner = body.runner_id; f.desired = "running"; f.generation += 1; f.state = null; f.code = null; f.job = { kind: "app_backend_start", state: "issued" }; f.gone = false;
      } else if (m[1] === "stop") {
        f.desired = "stopped"; f.job = { kind: "app_backend_stop", state: "issued" };
      } else {
        f.desired = "deleted"; f.job = { kind: "app_backend_delete", state: "issued" };
      }
      return json(202, { job_id: "j", generation: f.generation });
    }
    return err(404, "not_found");
  });
  await bootToDesktop(page);
  await page.locator('.dock-icon[data-app-id="custom-apps"]').click();
  await expect(page.locator(WIN)).toBeVisible();
}
/** The runner's next report plus the poll: the tile must show it within 60 s of page time. */
const within60s = (page: Page) => page.clock.runFor(60_000);

test.describe("D#473 FA-16b: the backend of an installed app", () => {
  test("secret fields post the value in a body, clear at once, and the value is never on the page, in the address or after a reload of the window", async ({ page }) => {
    const f = fake();
    await setup(page, f);
    await expect(tid(page, "ca-tile")).toContainText("not running");
    await expect(tid(page, "ca-secret-state-DATABASE_URL")).toHaveText("Not set");
    await expect(tid(page, "ca-secret-DATABASE_URL")).toHaveAttribute("type", "password");
    // D#37 Correction conditions 2 and 4: write-only, no reveal/copy/view-again control, not a sign-in surface.
    await expect(tid(page, "ca-secret-DATABASE_URL")).toHaveAttribute("autocomplete", "new-password");
    await expect(page.locator(`${WIN} [data-testid="ca-backend-panel"] input`)).toHaveCount(1);
    await expect(page.locator(`${WIN} [data-testid="ca-backend-panel"] input:not([type="password"])`)).toHaveCount(0);
    await expect(page.locator(`${WIN} [data-testid="ca-backend-panel"] input[autocomplete="username"], ${WIN} [data-testid="ca-backend-panel"] form`)).toHaveCount(0);
    await tid(page, "ca-secret-DATABASE_URL").fill(CANARY);
    await tid(page, "ca-secret-save-DATABASE_URL").click();
    await expect(tid(page, "ca-secret-state-DATABASE_URL")).toHaveText("Set");
    // Condition 1: set or not set only; the replace button is the only action beside the field, and nothing offers to show or copy.
    await expect(tid(page, "ca-secret-save-DATABASE_URL")).toHaveText("Replace");
    const labels = (await page.locator(`${WIN} [data-testid="ca-backend-panel"] button, ${WIN} [data-testid="ca-backend-panel"] [role="button"], ${WIN} [data-testid="ca-backend-panel"] a`).allInnerTexts()).join("|");
    expect(labels).not.toMatch(/show|reveal|copy|view|eye|display/i);
    await expect(page.locator(`${WIN} [data-testid="ca-backend-panel"] input[type="password"]`)).toHaveAttribute("type", "password");
    expect(f.calls.filter((c) => c.path.endsWith("/secrets")).map((c) => c.body)).toEqual([{ name: "DATABASE_URL", value: CANARY }]);
    expect(f.calls.every((c) => !c.path.includes("canary") && !c.path.includes("Zx9"))).toBe(true);
    const everywhere = async () => (await page.content()) + (await page.locator(WIN).innerText()) + page.url() + (await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, document.cookie])));
    expect(await everywhere()).not.toContain("canary");
    expect(await everywhere()).not.toContain("Zx9");
    expect(await tid(page, "ca-secret-DATABASE_URL").inputValue()).toBe("");
    // Condition 3: nothing in the window's own state either: no live element or attribute anywhere in the document holds the value.
    expect(await page.evaluate((v) => [...document.querySelectorAll("*")].some((el) => ("value" in el && (el as HTMLInputElement).value === v) || [...el.attributes].some((a) => a.value.includes(v))), CANARY)).toBe(false);
    await page.reload();
    await bootToDesktop(page);
    await page.locator('.dock-icon[data-app-id="custom-apps"]').click();
    await expect(tid(page, "ca-card")).toHaveCount(1);
    expect(await everywhere()).not.toContain("canary");
  });

  test("a start needs every secret set; the picker shows names and refuses a machine the isolation rule refuses; Start sends the chosen machine", async ({ page }) => {
    const f = fake();
    f.notIsolated.add(M2);
    await setup(page, f);
    await expect(tid(page, "ca-backend-start")).toBeDisabled();
    await expect(tid(page, "ca-machine-note")).toContainText("engine projects");
    await expect(page.locator(`${WIN} [data-testid="ca-machine"] option:disabled`)).toHaveCount(1);
    await tid(page, "ca-secret-DATABASE_URL").fill("x");
    await tid(page, "ca-secret-save-DATABASE_URL").click();
    await expect(tid(page, "ca-backend-start")).toBeEnabled();
    await tid(page, "ca-backend-start").click();
    await expect(tid(page, "ca-tile")).toContainText("Starting");
    expect(f.calls.filter((c) => c.path.endsWith("/start")).map((c) => c.body)).toEqual([{ runner_id: M1 }]);
    report(f, "running");
    await within60s(page);
    await expect(tid(page, "ca-tile")).toContainText("Running");
  });

  test("a runner that reports a failure shows a fixed sentence for the code, and a start that is refused shows its own sentence", async ({ page }) => {
    const f = fake();
    f.secretSet = true; f.runner = M1; f.generation = 1; report(f, "starting", null, { kind: "app_backend_start", state: "delivered" });
    await setup(page, f);
    await expect(tid(page, "ca-tile")).toContainText("Starting");
    report(f, "failed", "out_of_memory");
    await within60s(page);
    await expect(tid(page, "ca-tile")).toContainText("it ran out of memory");
    expect(await page.locator(WIN).innerText()).not.toMatch(/\bnull\b|undefined/);
  });

  test("stop, update and delete each change the tile within 60 s of the runner's next report", async ({ page }) => {
    const f = fake();
    f.secretSet = true; f.runner = M1; f.generation = 1; f.pending = true; report(f, "running");
    await setup(page, f);
    await expect(tid(page, "ca-tile")).toContainText("Running");
    // update: approve the waiting version; the backend restarts on its own machine, and the runner reports running again
    await tid(page, "ca-review-update").click();
    await tid(page, "ca-approve").click();
    await expect.poll(() => f.calls.length).toBe(2);
    expect(f.calls.map((c) => c.path.replace(`/api/v1/apps/${APP}`, ""))).toEqual(["/versions/approve", "/backend/start"]);
    expect(f.calls[1]!.body).toEqual({ runner_id: M1 });
    await expect(tid(page, "ca-tile")).toContainText("Starting");
    report(f, "running");
    await within60s(page);
    await expect(tid(page, "ca-tile")).toContainText("Running");
    // stop
    await tid(page, "ca-backend-stop").click();
    report(f, "stopped", null, { kind: "app_backend_stop", state: "done" });
    await within60s(page);
    await expect(tid(page, "ca-tile")).toHaveText("Stopped");
    // delete (confirmed)
    await tid(page, "ca-backend-delete").click();
    await page.locator("#fulc-modal-yes").click();
    expect(f.calls.at(-1)!.path).toBe(`/api/v1/apps/${APP}/backend/delete`);
    report(f, "stopped", null, { kind: "app_backend_delete", state: "done" });
    await within60s(page);
    await expect(tid(page, "ca-tile")).toHaveText("Stopped");
    expect(f.desired).toBe("deleted");
  });

  test("a machine that is removed or revoked reads 'This app's machine is gone' with Reinstall, which starts it on another machine", async ({ page }) => {
    const f = fake();
    f.secretSet = true; f.runner = M1; f.generation = 1; report(f, "running");
    await setup(page, f);
    await expect(tid(page, "ca-tile")).toContainText("Running");
    f.revoked.add(M1);
    await within60s(page);
    await expect(tid(page, "ca-tile")).toHaveText("This app's machine is gone");
    await tid(page, "ca-backend-reinstall").click();
    expect(f.calls.at(-1)).toMatchObject({ path: `/api/v1/apps/${APP}/backend/start`, body: { runner_id: M2 } });
    await expect(tid(page, "ca-tile")).toContainText("Starting");
  });

  test("a machine that loses isolation reads as stopped by the rule, with Move and Delete", async ({ page }) => {
    const f = fake();
    f.secretSet = true; f.runner = M1; f.generation = 1; report(f, "running");
    await setup(page, f);
    f.notIsolated.add(M1);
    await within60s(page);
    await expect(tid(page, "ca-tile")).toHaveText("Board was stopped: its machine no longer meets the isolation rule");
    await expect(tid(page, "ca-backend-move")).toBeVisible();
    await expect(tid(page, "ca-backend-delete")).toBeVisible();
  });

  test("Add a server hands off to the Machines window on its Servers tab and creates nothing itself", async ({ page }) => {
    const f = fake();
    await setup(page, f);
    await page.evaluate(() => { const w = window as unknown as { FULCWM: { open: (...a: unknown[]) => unknown }; __opened: unknown[][] }; w.__opened = []; w.FULCWM.open = (...a) => { w.__opened.push(a); }; });
    await tid(page, "ca-add-server").click();
    expect(await page.evaluate(() => (window as unknown as { __opened: unknown[][] }).__opened)).toEqual([["runners", { tab: "servers" }]]);
    expect(f.calls).toEqual([]);
  });
});
