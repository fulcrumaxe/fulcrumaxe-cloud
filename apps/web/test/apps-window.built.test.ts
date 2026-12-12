import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { createRequire } from "node:module";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * D#473 FA-08a, the window path end to end on the BUILT server: `next start` over a build made with FX_USERCONTENT_DOMAIN=content-fake.localhost, a throwaway
 * Postgres this file starts itself, and real Chromium. A signed-in owner opens the Apps window, sees the sample published through the catalogue's own runner-publish
 * function, approves its permission, opens it (its frame loads from the install's own host and lists the account's repos through the bridge), then uninstalls: no
 * install row and no approved-scope row is left, and the install's host answers 404. Two uploads under one name are told apart. A second test (FA-08b) does the same
 * with the engine-timeline sample: the owner approves engine:timeline:read (with engine:repos:read, which the sample needs to find the repo id), the app lists the events of a
 * ticked engine repo, and after uninstall the host answers 404.
 *
 * Skipped unless FX_APPS_WINDOW_BUILT=1 (it needs the build). How to run it, from apps/web:
 *   node ../workspace/build/build.mjs && node scripts/copy-workspace.mjs && node scripts/build-plane-publish.mjs
 *   FX_USERCONTENT_DOMAIN=content-fake.localhost next build
 *   FX_APPS_WINDOW_BUILT=1 vitest run test/apps-window.built.test.ts
 * The Chromium part needs @playwright/test and a browser.
 */
/** The page-side predicates below run in the browser, where `window` and `document` exist; this project's type setup has no DOM lib, so they are reached through globalThis. */
type PageGlobals = { currentStep?: string; document: { getElementById(id: string): { textContent: string | null } | null } };
const ON = process.env.FX_APPS_WINDOW_BUILT === "1";
const DOMAIN = "content-fake.localhost";
const SECRET = "c".repeat(40);
const PORT = 44000 + Math.floor(Math.random() * 3000);
const TLS_PORT = PORT + 1;
// The shell and every install's host are https on the default port, as in production: a TLS front (below) takes the connections the browser's resolver rule sends to it and
// hands them to `next start` unchanged, so the origins the server builds (`https://<installId>.<domain>`) are the ones the browser really loads.
const APP_ORIGIN = "https://app-fake.localhost";
const WEB = path.join(__dirname, "..");
const SAMPLE = path.join(WEB, "..", "workspace", "examples", "forge-apps", "repo-board");

/** The child gets named variables only: the worker's login-reader scan refuses a spread of the whole environment under apps/. */
const PASSED_ENV = ["PATH", "HOME", "TMPDIR", "LANG", "NODE_OPTIONS", "FX_DEPLOY_ENV", "FX_DEPLOY_KIND", "VERCEL_ENV"];
const passedEnv = (): Record<string, string> => Object.fromEntries(PASSED_ENV.flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k] as string]])));

function get(host: string, urlPath: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: PORT, path: urlPath, headers: { host: `${host}:${PORT}`, ...headers } }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe.skipIf(!ON)("the Apps window on the built server, with a real database and real Chromium", () => {
  let server: ChildProcess | undefined;
  let front: https.Server | undefined;
  let cleanup: () => Promise<void> = async () => undefined;
  type Pool = import("pg").Pool;
  let admin: Pool;
  let account = "";
  let user = "";
  let repoName = "";
  const published: { appId: string; hash: string }[] = [];
  let runnerId = "";
  let ownRepoId = "";
  /** Publishes a sample directory as one app through the runner-publish function itself, as app_user, as the real route calls it. */
  async function publishSample(dir: string, appPath: string, bump?: string): Promise<{ appId: string; hash: string }> {
    const { PgBundleStore } = await import("@fx/db/src/appBlobs");
    const { AppCatalog } = await import("@fx/db/src/appCatalog");
    const { validateBundle } = await import("../../../packages/app-manifest/src/index");
    const manifest = JSON.parse(readFileSync(path.join(dir, "manifest.json"), "utf8"));
    const inputs = ["index.html", "app.js"].map((f) => ({ path: f, bytes: new Uint8Array(readFileSync(path.join(dir, f))) }));
    const checked = validateBundle(manifest, inputs);
    if (!checked.ok) throw new Error(`the sample is not a valid bundle: ${checked.code}`);
    const bytes = new Map(inputs.map((i) => [i.path, i.bytes]));
    const m = bump ? { ...checked.manifest, version: bump } : checked.manifest;
    const again = bump ? validateBundle(m, inputs) : checked;
    if (!again.ok) throw new Error(`the sample is not a valid bundle: ${again.code}`);
    const db = await admin.connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT set_config('app.account_id', $1, true)", [account]);
      const store = new PgBundleStore(db);
      for (const f of checked.files) await store.put(bytes.get(f.path)!, f.contentType);
      await db.query("SELECT set_config('app.runner_id', $1, true)", [runnerId]);
      await db.query("SET LOCAL ROLE app_user");
      const r = await new AppCatalog(db).publishFromRunner({ repoId: ownRepoId, path: appPath, commit: "a".repeat(40), manifest: m as never, bundleSha256: again.versionHash, files: checked.files, limit: 5 });
      await db.query("COMMIT");
      return { appId: r.appId, hash: again.versionHash };
    } catch (e) {
      await db.query("ROLLBACK");
      throw e;
    } finally {
      db.release();
    }
  }

  beforeAll(async () => {
    const { provisionEphemeralPostgres } = await import("@fx/db/test/support/ephemeral-pg");
    const { createPool } = await import("@fx/db/src/pool");
    const { runMigrations } = await import("@fx/db/src/migrate");
    const { seedAccount } = await import("@fx/db/test/helpers/seed");
    const { insertRunner } = await import("@fx/db/test/helpers/runnerFixtures");
    const { randomUUID } = await import("node:crypto");
    const pg = await provisionEphemeralPostgres({ database: "fx_apps_window", tmpPrefix: "fx-apps-window-pg-" });
    admin = createPool(pg.url);
    await runMigrations(admin);
    const db = await admin.connect();
    const refs = await seedAccount(db, randomUUID());
    account = refs.accountId;
    user = refs.userId;
    await db.query("UPDATE users SET name = 'Olive Owner', github_login = 'olive-owner' WHERE id = $1", [user]);
    await db.query("UPDATE account_members SET role = 'owner' WHERE account_id = $1 AND user_id = $2", [account, user]);
    repoName = (await db.query<{ product: string }>("SELECT product FROM repos WHERE id = $1", [refs.repoId])).rows[0]!.product;
    runnerId = await insertRunner(db, account, user, { keepPlan: true });
    ownRepoId = refs.repoId;
    db.release();
    // The sample, published twice under one name (two paths).
    published.push(await publishSample(SAMPLE, "apps/repo-board"));
    published.push(await publishSample(SAMPLE, "apps/repo-board-copy", "1.0.1"));
    const { generateSelfSignedCert } = await import("../../../packages/webhooks/test/helpers/selfSignedCert");
    const cert = generateSelfSignedCert("app-fake.localhost");
    front = https.createServer({ key: cert.keyPem, cert: cert.certPem }, (req, res) => {
      const up = http.request({ host: "127.0.0.1", port: PORT, path: req.url, method: req.method, headers: { ...req.headers, "x-forwarded-proto": "https" } }, (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      });
      up.on("error", () => { res.statusCode = 502; res.end(); });
      req.pipe(up);
    });
    await new Promise<void>((r) => front!.listen(TLS_PORT, "127.0.0.1", r));
    server = spawn(path.join(WEB, "node_modules/.bin/next"), ["start", "-p", String(PORT)], {
      cwd: WEB,
      env: {
        ...passedEnv(), DATABASE_URL: pg.url, DATABASE_URL_APP_USER: pg.appUserUrl, DATABASE_URL_PLATFORM_OPS: pg.platformOpsUrl,
        FX_PLAN_DATA: JSON.stringify({ ...JSON.parse(readFileSync(path.join(WEB, "..", "..", "packages", "plan-data", "fixtures", "plan-data.scaled.fixture.json"), "utf8")), fixture: false }), // invented figures; a production server refuses a blob that calls itself a fixture
        FX_USERCONTENT_DOMAIN: DOMAIN, FX_APP_ORIGIN: APP_ORIGIN, FX_SESSION_SECRET: SECRET, NODE_ENV: "production",
        STRIPE_PRICE_ID_STARTER: "price_fakestarter0000", STRIPE_PRICE_ID_TEAM: "price_faketeam0000", STRIPE_PRICE_ID_SCALE: "price_fakescale0000",
      },
      stdio: process.env.FX_APPS_WINDOW_LOG ? "inherit" : "ignore",
    });
    for (let i = 0; i < 100; i++) {
      if (await get("127.0.0.1", "/api/health").then(() => true, () => false)) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    cleanup = async () => {
      await admin.end();
      pg.cleanup();
    };
  }, 120_000);
  afterAll(async () => {
    // Stopped by its own pid, never by a pattern.
    if (server?.pid) process.kill(server.pid, "SIGTERM");
    front?.close();
    await cleanup();
  });

  /** A real Chromium that loads the shell from the app origin as the signed-in owner and opens the Apps window. Every .localhost name is sent to the TLS front, whatever the port: the browser loads `https://app-fake.localhost` and `https://<installId>.content-fake.localhost` exactly as it would in production, with its own Sec-Fetch-* headers. */
  async function openAppsWindow() {
    const { chromium, expect: pw } = await import(createRequire(path.join(WEB, "..", "workspace", "package.json")).resolve("@playwright/test"));
    const { signSession, SESSION_COOKIE_NAME } = await import("@fx/core/src/auth/session");
    process.env.FX_SESSION_SECRET = SECRET;
    const cookie = await signSession({ accountId: account, userId: user });
    const me = await get("app-fake.localhost", "/api/cloud/auth/me", { cookie: `${SESSION_COOKIE_NAME}=${cookie}` });
    expect([me.status, me.body.slice(0, 200)]).toEqual([200, expect.any(String)]);
    const browser = await chromium.launch({ args: [`--host-resolver-rules=MAP *.localhost 127.0.0.1:${TLS_PORT}`] });
    const seen: string[] = [];
    try {
      const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
      // The shell's own "maybe signed in" hint (a plain cookie that sign-in sets next to the real one) and the real session cookie. Playwright's addCookies always sends a
      // Domain attribute, which a `__Host-` cookie refuses, so the page sets both itself (it is https, so Secure is allowed).
      await ctx.addInitScript(`try { document.cookie = "fx_has_session=1; path=/"; document.cookie = ${JSON.stringify(`__Host-fx_session=${cookie}; Secure; Path=/; SameSite=Lax`)}; } catch { /* an app frame has no cookie jar */ }`);
      const page = await ctx.newPage();
      page.on("console", (m: { type(): string; text(): string }) => { if (m.type() === "error") seen.push(`console: ${m.text()}`); });
      page.on("pageerror", (e: Error) => seen.push(`pageerror: ${e.message}`));
      page.on("response", (r: { status(): number; url(): string }) => { if (r.status() >= 400) seen.push(`${r.status()} ${r.url()}`); });
      await page.goto(APP_ORIGIN + "/");
      await page
        .waitForFunction(() => (globalThis as unknown as PageGlobals).currentStep === "DESKTOP", undefined, { timeout: 60_000 })
        .catch(async (e: Error) => { throw new Error(`${e.message}\nstep: ${await page.evaluate("window.currentStep")}\n${seen.join("\n")}\n${(await page.locator("body").innerText()).slice(0, 400)}`); });
      await page.locator('.dock-icon[data-app-id="custom-apps"]').click();
      const win = page.locator('#windows-container .fulc-window[data-app-id="custom-apps"]');
      const tid = (id: string) => win.locator(`[data-testid="${id}"]`);
      return { browser, page, pw, seen, win, tid };
    } catch (e) {
      await browser.close();
      throw e;
    }
  }
  /** The frame of the one open app window, once it has loaded from its own install host. */
  type AppFrame = { url(): string; waitForFunction(f: unknown, arg?: unknown, o?: unknown): Promise<unknown>; evaluate(f: string): Promise<string> };
  async function appFrame(page: { frames(): AppFrame[] }, appWin: { locator(s: string): { evaluateAll(f: string): Promise<string[]> } }, seen: string[]): Promise<AppFrame> {
    for (let i = 0; i < 100; i++) {
      const f = page.frames().find((x) => x.url().includes(`.${DOMAIN}`));
      if (f) return f;
      await new Promise((r) => setTimeout(r, 200));
    }
    seen.push(await appWin.locator("iframe").evaluateAll("(l) => l.map((e) => e.outerHTML.slice(0, 300))").then((x: string[]) => x.join("|")), page.frames().map((x: { url(): string }) => x.url()).join(" "));
    throw new Error("the app's frame never loaded from its own host");
  }

  it("upload, approve, open and see the account's repos; two uploads of one name differ; uninstall leaves no row and the host answers 404", async () => {
    const { browser, page, pw, seen: seenAll, win, tid } = await openAppsWindow();
    try {
      await pw(tid("ca-card")).toHaveCount(2, { timeout: 30_000 });
      const identities = await tid("ca-identity").allTextContents();
      expect(new Set(identities).size).toBe(2); // same name, told apart
      expect(identities.join("\n")).toContain("by Olive Owner");
      expect(await win.innerText()).not.toMatch(/\bnull\b|undefined/);
      const first = win.locator(`[data-app-id="${published[0]!.appId}"]`);
      await first.locator('[data-testid="ca-install"]').click();
      await pw(tid("ca-consent")).toContainText("Read your repos");
      await tid("ca-approve").click();
      await pw(first.locator('[data-testid="ca-state"]')).toHaveText("Installed");
      await first.locator('[data-testid="ca-open"]').click();
      const appWin = page.locator('#windows-container .fulc-window[data-app-id="custom-app"]');
      await pw(appWin.locator("[data-app-badge]")).toHaveText("Third-party app");
      await pw(appWin.locator("iframe")).toHaveAttribute("sandbox", "allow-scripts");
      const frame = await appFrame(page, appWin, seenAll);
      await frame.waitForFunction((n: string) => (globalThis as unknown as PageGlobals).document.getElementById("repos")?.textContent?.includes(n), repoName, { timeout: 30_000 });
      const host = new URL(frame.url()).host;
      expect(host).toMatch(new RegExp(`^[0-9a-f-]{36}\\.${DOMAIN.replace(/\./g, "\\.")}$`));
      const installId = host.split(".")[0]!;
      const { mintTicket } = await import("../lib/usercontent/ticket");
      const fetchDocument = (): Promise<{ status: number }> => get(host, `/${published[0]!.hash}/index.html?t=${mintTicket(SECRET, installId, published[0]!.hash, Date.now()).ticket}`, { "sec-fetch-site": "cross-site", "sec-fetch-dest": "iframe" });
      expect((await fetchDocument()).status).toBe(200); // with a valid ticket the install's page is served while it is installed
      // uninstall through the window
      await win.locator(".window-titlebar").click(); // the Apps window comes back to the front
      await first.locator('[data-testid="ca-uninstall"]').click();
      await page.locator("#fulc-modal-yes").click();
      await pw(first.locator('[data-testid="ca-state"]')).toHaveText("Not installed");
      expect((await admin.query("SELECT count(*)::int AS n FROM app_installs WHERE app_id = $1", [published[0]!.appId])).rows[0].n).toBe(0);
      expect((await admin.query("SELECT count(*)::int AS n FROM app_install_scopes WHERE install_id = $1", [installId])).rows[0].n).toBe(0);
      // the same request, with a fresh valid ticket, now answers 404: nothing is reachable at the install's host
      expect((await fetchDocument()).status).toBe(404);
      expect((await admin.query("SELECT count(*)::int AS n FROM app_versions WHERE app_id = $1", [published[0]!.appId])).rows[0].n).toBe(1); // the app and its version stay, so it can be installed again
    } catch (e) {
      throw new Error(`${(e as Error).message}\nbrowser saw:\n${seenAll.join("\n")}`);
    } finally {
      await browser.close();
    }
  }, 180_000);

  it("FA-08b: approve the engine timeline permission, the app lists the engine's events, uninstall, and the install's host answers 404", async () => {
    const { randomUUID } = await import("node:crypto");
    const { mintTicket } = await import("../lib/usercontent/ticket");
    // A ticked engine repo of the account with one session and one event, as the engine's own ingest leaves them (the same rows the API's bridge tests seed). The
    // account is hosted-paid here: whether an Engine-plan account may hold custom apps is the owner's call, and this test does not depend on it.
    const engineRepo = randomUUID();
    await admin.query(`INSERT INTO repos (id, account_id, gh_repo_id, product) VALUES ($1, $2, $3, $4)`, [engineRepo, account, 900_000_000 + Math.floor(Math.random() * 1e6), "engine-timeline-repo"]);
    await admin.query(`INSERT INTO engine_bridge_repos (account_id, repo_id) VALUES ($1, $2)`, [account, engineRepo]);
    const session = randomUUID();
    await admin.query(
      `INSERT INTO engine_sessions (id, account_id, runner_id, repo_id, engine_instance_id, engine_version, first_event_at, last_event_at, last_heard_at, last_heartbeat_at, session_kind)
       VALUES ($1, $2, $3, $4, $5, '1.0.0', now() - interval '1 hour', now(), now(), now(), 'engine')`,
      [session, account, runnerId, engineRepo, randomUUID()],
    );
    await admin.query(`INSERT INTO engine_events (session_id, seq, account_id, ts, kind, body) VALUES ($1, 1, $2, now(), 'agent_started', $3)`, [
      session, account, JSON.stringify({ spawn_id: "toolu_abc", role: "executor", discussion: 473, background: false, isolation: "worktree", model: "sonnet-5" }),
    ]);
    const engineSample = await publishSample(path.join(WEB, "..", "workspace", "examples", "forge-apps", "engine-timeline"), "apps/engine-timeline");
    const { browser, page, pw, seen, win, tid } = await openAppsWindow();
    try {
      const card = win.locator(`[data-app-id="${engineSample.appId}"]`);
      await pw(card).toBeVisible({ timeout: 30_000 });
      await card.locator('[data-testid="ca-install"]').click();
      await pw(tid("ca-consent")).toContainText("See the timeline of what your engine is doing");
      await pw(tid("ca-consent")).toContainText("See the repos your engine works on");
      await tid("ca-approve").click();
      await pw(card.locator('[data-testid="ca-state"]')).toHaveText("Installed");
      await card.locator('[data-testid="ca-open"]').click();
      const appWin = page.locator('#windows-container .fulc-window[data-app-id="custom-app"]');
      await pw(appWin.locator("[data-app-badge]")).toHaveText("Third-party app");
      const frame = await appFrame(page, appWin, seen);
      await frame
        .waitForFunction(() => (globalThis as unknown as PageGlobals).document.getElementById("status")?.textContent === "1 event(s).", undefined, { timeout: 30_000 })
        .catch(async (e: Error) => { throw new Error(`${e.message}\nthe app said: ${await frame.evaluate("document.getElementById('status').textContent")}`); });
      expect(await frame.evaluate("document.getElementById('events').textContent")).toBe("agent_started");
      const host = new URL(frame.url()).host;
      const installId = host.split(".")[0]!;
      expect((await admin.query("SELECT scope FROM app_install_scopes WHERE install_id = $1 ORDER BY scope", [installId])).rows.map((r) => r.scope)).toEqual(["engine:repos:read", "engine:timeline:read"]);
      const fetchDocument = (): Promise<{ status: number }> => get(host, `/${engineSample.hash}/index.html?t=${mintTicket(SECRET, installId, engineSample.hash, Date.now()).ticket}`, { "sec-fetch-site": "cross-site", "sec-fetch-dest": "iframe" });
      expect((await fetchDocument()).status).toBe(200);
      await win.locator(".window-titlebar").click();
      await card.locator('[data-testid="ca-uninstall"]').click();
      await page.locator("#fulc-modal-yes").click();
      await pw(card.locator('[data-testid="ca-state"]')).toHaveText("Not installed");
      expect((await admin.query("SELECT count(*)::int AS n FROM app_installs WHERE app_id = $1", [engineSample.appId])).rows[0].n).toBe(0);
      expect((await admin.query("SELECT count(*)::int AS n FROM app_install_scopes WHERE install_id = $1", [installId])).rows[0].n).toBe(0);
      expect((await fetchDocument()).status).toBe(404);
    } catch (e) {
      throw new Error(`${(e as Error).message}\nbrowser saw:\n${seen.join("\n")}`);
    } finally {
      await browser.close();
    }
  }, 180_000);
});
