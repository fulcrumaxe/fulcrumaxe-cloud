// apps/workspace/e2e/custom-apps-window.spec.ts
//
// D#473 FA-08a: the Apps window in real Chromium, against the built cloud dist served by fixture-server.mjs, with the production CSP and Trusted Types
// directives on the document. The owner routes are answered by a small stateful stand-in that holds to what the real routes enforce (strict bodies, the hash
// compared with the stored version's, scopes a subset of what the manifest asks for, the named refusals), and every list row it sends must carry exactly the
// properties the OpenAPI document gives a listApps row. The built-server run with a real database and the real usercontent host is apps/web/test/apps-window.built.test.ts.
// Every state is checked here: loading, empty, error, not set up, over the plan, installed, update waiting, revoked.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { test, expect, type Page } from "@playwright/test";
import { bootToDesktop } from "./helpers/boot";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const OPENAPI = JSON.parse(readFileSync(join(SCRIPT_DIR, "..", "..", "..", "packages", "api", "openapi.json"), "utf8"));
const ROW_KEYS: string[] = Object.keys(OPENAPI.paths["/api/v1/apps"].get.responses["200"].content["application/json"].schema.properties.items.items.properties).sort();

const CSP = "script-src 'self'; object-src 'none'; base-uri 'self'; require-trusted-types-for 'script'; trusted-types 'none'";
const WIN = `#windows-container .fulc-window[data-app-id="custom-apps"]`;
const tid = (page: Page, id: string) => page.locator(`${WIN} [data-testid="${id}"]`);
const A = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const hash = (c: string) => c.repeat(64);

interface Ver { status?: "pending" | "approved"; appId: string; name: string; version: string; hash: string; scopes: string[]; backend: { declared: boolean; egress: string[]; egressFromSecret: string[] }; uploader: string; at: string }
interface State { apps: Map<string, { versions: Ver[]; installed: string | null; approved: string[] }>; calls: { method: string; path: string; body: unknown }[]; listStatus?: number; listCode?: string; pipelineOff?: boolean; gate?: Promise<void>; installRefusal?: string }

/** What the real list leaves out while the account's pipeline is off (FA-06.4 b): the scopes whose ops all sit on the pipeline. */
const PIPELINE_SCOPES = ["runs:read", "runs:cancel", "work_items:read", "work_items:write", "discussions:read", "comments:write"];
const offered = (s: State, scopes: string[]): string[] => (s.pipelineOff ? scopes.filter((x) => !PIPELINE_SCOPES.includes(x)) : scopes);

function rows(s: State): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const [appId, a] of s.apps) {
    for (const v of a.versions) {
      const installed = a.installed === v.hash;
      out.push({
        appId, appName: v.name, version: v.version, displayName: `${v.name} ${v.version}`, status: v.status ?? "pending",
        requestedScopes: offered(s, v.scopes), approvedScopes: installed ? offered(s, a.approved) : [], installed, uploaderName: v.uploader, bundleSha256: v.hash,
        installId: installed ? `${appId.slice(0, 8)}-0000-4000-8000-000000000001` : null, entry: installed ? "index.html" : null, usercontentOrigin: null, uploadedAt: v.at, backend: v.backend,
      });
    }
  }
  return out;
}

const ver = (appId: string, over: Partial<Ver> = {}): Ver => ({ appId, name: "Triage board", version: "1.0.0", hash: hash("a"), scopes: ["repos:read", "engine:timeline:read"], backend: { declared: false, egress: [], egressFromSecret: [] }, uploader: "Olive Owner", at: "2026-12-05T10:00:00.000Z", ...over });

async function setup(page: Page, s: State): Promise<void> {
  page.on("pageerror", (e) => { throw e; });
  await page.addInitScript(() => {
    const g = window as unknown as { __tt: string[] };
    g.__tt = [];
    document.addEventListener("securitypolicyviolation", (e) => g.__tt.push(`${e.violatedDirective} ${e.blockedURI}`));
  });
  await page.route((u) => u.pathname === "/", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, headers: { ...res.headers(), "content-security-policy": CSP } });
  });
  await page.route("**/api/v1/events", (route) => route.fulfill({ status: 200, contentType: "text/event-stream", body: "event: idle\ndata: {}\n\n" }));
  await page.route("**/api/v1/apps**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const method = req.method();
    const json = (status: number, body: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    const err = (status: number, code: string) => json(status, { error: { code, message: code, request_id: "r1" } });
    if (path === "/api/v1/apps" && method === "GET") {
      if (s.gate) await s.gate;
      if (s.listStatus) return err(s.listStatus, s.listCode ?? "internal_error");
      const items = rows(s);
      for (const r of items) expect(Object.keys(r).sort()).toEqual(ROW_KEYS);
      return json(200, { items });
    }
    // FA-16b: an installed app that declares a backend reads its backend panel; these specs are about the window around it (e2e/custom-apps-backend.spec.ts covers the panel), so the reads answer "nothing yet".
    const read = /^\/api\/v1\/apps\/[^/]+\/backend(\/machines|\/secrets)?$/.exec(path);
    if (read && method === "GET") return json(200, read[1] === "/machines" ? { machines: [] } : read[1] === "/secrets" ? { secrets: [] } : { backend: null });
    const body = req.postData() ? JSON.parse(req.postData()!) : {};
    // the routes with no body schema refuse any body (400 invalid_request), as the real ones do
    if (!/\/(install|versions\/approve|scopes\/revoke)$/.test(path) && req.postData()) return err(400, "invalid_request");
    s.calls.push({ method, path, body });
    const m = /^\/api\/v1\/apps\/([^/]+)(\/.*)?$/.exec(path);
    const app = m ? s.apps.get(m[1]!) : undefined;
    if (!app) return err(404, "app_not_found");
    const rest = m![2] ?? "";
    if (method === "DELETE") { s.apps.delete(m![1]!); return json(200, { ok: true }); }
    if (rest === "/install") {
      if (s.installRefusal) return err(409, s.installRefusal);
      if (app.installed) return err(409, "already_installed");
      const v = app.versions.find((x) => x.hash === body.bundleSha256);
      if (!v) return err(409, "version_mismatch");
      if (Object.keys(body).sort().join() !== "bundleSha256,scopes" || (body.scopes as string[]).some((x) => !v.scopes.includes(x))) return err(422, "scope_not_requested");
      app.installed = v.hash; app.approved = body.scopes; v.status = "approved";
      return json(201, { installId: "i" });
    }
    if (rest === "/versions/approve") {
      const v = app.versions.find((x) => x.hash === body.bundleSha256 && x.hash !== app.installed);
      if (!app.installed || !v) return err(409, "no_pending_version");
      app.installed = v.hash; app.approved = body.scopes; v.status = "approved"; app.versions = [v];
      return json(200, { ok: true });
    }
    if (rest === "/versions/reject") { app.versions = app.versions.filter((x) => x.hash === app.installed); return json(200, { ok: true }); }
    if (rest === "/scopes/revoke") { if (!app.approved.includes(body.scope)) return err(409, "scope_not_approved"); app.approved = app.approved.filter((x) => x !== body.scope); return json(200, { ok: true }); }
    if (rest === "/uninstall") { app.installed = null; app.approved = []; return json(200, { ok: true }); }
    return err(404, "not_found");
  });
  await bootToDesktop(page);
  await page.locator('.dock-icon[data-app-id="custom-apps"]').click();
  await expect(page.locator(WIN)).toBeVisible();
}
const state = (apps: [string, State["apps"] extends Map<string, infer V> ? V : never][] = []): State => ({ apps: new Map(apps), calls: [] });
const yes = (page: Page) => page.locator("#fulc-modal-yes").click();

test.describe("D#473 FA-08a: the Apps window", () => {
  test("empty: says so in words, with no null or undefined", async ({ page }) => {
    await setup(page, state());
    await expect(tid(page, "ca-empty")).toContainText("No apps yet");
    expect(await page.locator(WIN).innerText()).not.toMatch(/\bnull\b|undefined/);
  });

  test("loading is shown while the list is on its way, then the list replaces it", async ({ page }) => {
    let open!: () => void;
    const s = state([[A, { versions: [ver(A)], installed: null, approved: [] }]]);
    s.gate = new Promise<void>((r) => { open = r; });
    const boot = setup(page, s);
    await expect(tid(page, "ca-loading")).toHaveText("Loading apps…");
    open();
    await boot;
    await expect(tid(page, "ca-card")).toHaveCount(1);
  });

  test("a failed list says so and offers Try again, which recovers", async ({ page }) => {
    const s = state([[A, { versions: [ver(A)], installed: null, approved: [] }]]);
    s.listStatus = 500;
    await setup(page, s);
    await expect(tid(page, "ca-error")).toContainText("Could not load your apps.");
    s.listStatus = undefined;
    await tid(page, "ca-retry").click();
    await expect(tid(page, "ca-card")).toHaveCount(1);
  });

  test("apps switched off: the sentence says the feature is not part of the workspace, with no button", async ({ page }) => {
    const s = state();
    s.listStatus = 404; s.listCode = "surface_off";
    await setup(page, s);
    await expect(tid(page, "ca-error")).toHaveText("This feature is not part of your workspace yet.");
    await expect(tid(page, "ca-retry")).toHaveCount(0);
  });

  test("two uploads with one name are told apart by version, date, uploader and id", async ({ page }) => {
    const s = state([
      [A, { versions: [ver(A)], installed: null, approved: [] }],
      [B, { versions: [ver(B, { version: "1.1.0", hash: hash("b"), uploader: "Unknown", at: "2026-12-06T09:00:00.000Z" })], installed: null, approved: [] }],
    ]);
    await setup(page, s);
    const lines = await tid(page, "ca-identity").allTextContents();
    expect(lines).toHaveLength(2);
    expect(new Set(lines).size).toBe(2);
    expect(lines[0]).toBe("Version 1.0.0 · uploaded 2026-12-05 · by Olive Owner · id 11111111");
    expect(lines[1]).toContain("by Unknown");
    expect(await page.locator(WIN).innerText()).not.toMatch(/\bnull\b|undefined/);
  });

  test("consent names every permission in words, every host and the backend line, and installs only what stays ticked", async ({ page }) => {
    const backend = { declared: true, egress: ["api.example.com", "hooks.example.org"], egressFromSecret: ["DB_URL"] };
    const s = state([[A, { versions: [ver(A, { backend, scopes: ["repos:read", "engine:timeline:read", "usage:read"] })], installed: null, approved: [] }]]);
    await setup(page, s);
    await tid(page, "ca-install").click();
    const consent = tid(page, "ca-consent");
    await expect(consent).toContainText("See the timeline of what your engine is doing");
    await expect(consent).toContainText("Read your repos");
    await expect(consent).not.toContainText("usage"); // never offered
    const b = (await tid(page, "ca-backend").textContent()) ?? "";
    expect(b).toContain("runs on one of your machines, chosen when you install it");
    expect(b).toContain("api.example.com, hooks.example.org");
    expect(b).toContain("DB_URL");
    await expect(tid(page, "ca-residual")).toHaveText("This app can see the data its permissions allow, and could send it elsewhere.");
    await tid(page, "ca-scope-repos:read").locator("input").uncheck();
    await tid(page, "ca-approve").click();
    await expect(tid(page, "ca-state")).toHaveText("Installed");
    expect(s.calls).toEqual([{ method: "POST", path: `/api/v1/apps/${A}/install`, body: { bundleSha256: hash("a"), scopes: ["engine:timeline:read"] } }]);
    await expect(tid(page, "ca-granted-engine:timeline:read")).toBeVisible();
    await expect(tid(page, "ca-granted-repos:read")).toHaveCount(0);
  });

  test("with the pipeline off the consent offers no pipeline permission, and the install sends none (FA-06.4 b)", async ({ page }) => {
    const asked = ["runs:read", "work_items:write", "repos:read", "engine:repos:read"];
    const s = state([[A, { versions: [ver(A, { scopes: asked })], installed: null, approved: [] }]]);
    s.pipelineOff = true;
    await setup(page, s);
    await tid(page, "ca-install").click();
    const consent = tid(page, "ca-consent");
    await expect(consent).toContainText("Read your repos");
    await expect(consent).toContainText("See the repos your engine works on");
    for (const hidden of ["runs:read", "work_items:write"]) await expect(tid(page, `ca-scope-${hidden}`)).toHaveCount(0);
    await expect(consent).not.toContainText("pipeline runs");
    await expect(consent).not.toContainText("Change the priority");
    await tid(page, "ca-approve").click();
    await expect(tid(page, "ca-state")).toHaveText("Installed");
    expect(s.calls).toEqual([{ method: "POST", path: `/api/v1/apps/${A}/install`, body: { bundleSha256: hash("a"), scopes: ["repos:read", "engine:repos:read"] } }]);
  });

  test("an app with no backend says so, and the plan sentence shows when the plan has no room", async ({ page }) => {
    const s = state([[A, { versions: [ver(A)], installed: null, approved: [] }]]);
    s.installRefusal = "app_limit_reached";
    await setup(page, s);
    await tid(page, "ca-install").click();
    await expect(tid(page, "ca-backend")).toHaveText("This app has no backend of its own.");
    await tid(page, "ca-approve").click();
    await expect(tid(page, "ca-notice")).toHaveText("Your plan has no room for another custom app");
    await expect(tid(page, "ca-state")).toHaveText("Not installed");
  });

  const update = () => {
    const v1 = ver(A, { status: "approved" });
    const v2 = ver(A, { version: "2.0.0", hash: hash("b"), scopes: ["engine:timeline:read", "runs:read"] });
    return state([[A, { versions: [v1, v2], installed: v1.hash, approved: v1.scopes }]]);
  };

  test("an update shows what is new and what is dropped; rejecting leaves the running version", async ({ page }) => {
    const s = update();
    await setup(page, s);
    await expect(tid(page, "ca-update")).toHaveText("An update is waiting: version 2.0.0.");
    await tid(page, "ca-review-update").click();
    await expect(tid(page, "ca-scope-runs:read")).toContainText("(new in this version)");
    await expect(tid(page, "ca-scope-engine:timeline:read")).not.toContainText("new in this version");
    // Only what the owner already approved starts ticked; the scope this version adds is left for the owner to tick on purpose.
    await expect(tid(page, "ca-scope-engine:timeline:read").locator("input")).toBeChecked();
    await expect(tid(page, "ca-scope-runs:read").locator("input")).not.toBeChecked();
    await expect(tid(page, "ca-dropped")).toContainText("Read your repos");
    await tid(page, "ca-reject").click();
    await yes(page);
    await expect(tid(page, "ca-notice")).toHaveText("The update was rejected.");
    expect(s.calls.at(-1)).toMatchObject({ path: `/api/v1/apps/${A}/versions/reject` });
    await expect(tid(page, "ca-update")).toHaveCount(0);
    await expect(tid(page, "ca-identity")).toContainText("Version 1.0.0");
  });

  test("approving an update without ticking the new scope sends only what was already approved", async ({ page }) => {
    const s = update();
    await setup(page, s);
    await tid(page, "ca-review-update").click();
    await tid(page, "ca-approve").click();
    await expect(tid(page, "ca-notice")).toHaveText("Triage board was updated.");
    expect(s.calls.at(-1)).toMatchObject({ path: `/api/v1/apps/${A}/versions/approve`, body: { bundleSha256: hash("b"), scopes: ["engine:timeline:read"] } });
  });

  test("approving an update sends the scopes left ticked and pins the new version", async ({ page }) => {
    const s = update();
    await setup(page, s);
    await tid(page, "ca-review-update").click();
    await tid(page, "ca-scope-runs:read").locator("input").check();
    await tid(page, "ca-approve").click();
    await expect(tid(page, "ca-notice")).toHaveText("Triage board was updated.");
    await expect(tid(page, "ca-identity")).toContainText("Version 2.0.0");
    expect(s.calls.at(-1)).toMatchObject({ path: `/api/v1/apps/${A}/versions/approve`, body: { bundleSha256: hash("b"), scopes: ["engine:timeline:read", "runs:read"] } });
  });

  test("revoke, then uninstall, then delete: each asks first, shows its result, and the card follows the server", async ({ page }) => {
    const v1 = ver(A, { scopes: ["repos:read"], status: "approved" });
    const s = state([[A, { versions: [v1], installed: v1.hash, approved: ["repos:read"] }]]);
    await setup(page, s);
    await tid(page, "ca-revoke-repos:read").click();
    await page.locator("#fulc-modal-no").click();
    expect(s.calls).toHaveLength(0);
    await tid(page, "ca-revoke-repos:read").click();
    await yes(page);
    await expect(tid(page, "ca-no-scopes")).toContainText("No permissions are approved");
    await expect(tid(page, "ca-state")).toHaveText("Installed");
    await tid(page, "ca-uninstall").click();
    await yes(page);
    await expect(tid(page, "ca-state")).toHaveText("Not installed");
    await expect(tid(page, "ca-notice")).toHaveText("Triage board was uninstalled.");
    await tid(page, "ca-delete").click();
    await yes(page);
    await expect(tid(page, "ca-empty")).toBeVisible();
    expect(s.calls.map((c) => `${c.method} ${c.path.replace(A, ":id")}`)).toEqual(["POST /api/v1/apps/:id/scopes/revoke", "POST /api/v1/apps/:id/uninstall", "DELETE /api/v1/apps/:id"]);
  });

  test("the window broke no content rule and drew no sink", async ({ page }) => {
    const s = state([[A, { versions: [ver(A, { name: "<img src=x onerror=alert(1)>" })], installed: null, approved: [] }]]);
    await setup(page, s);
    await expect(tid(page, "ca-name")).toHaveText("<img src=x onerror=alert(1)>");
    expect(await page.locator(`${WIN} img`).count()).toBe(0);
    expect(await page.evaluate(() => (window as unknown as { __tt: string[] }).__tt)).toEqual([]);
  });
});
