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
 * install row and no approved-scope row is left, and the install's host answers 404. Two uploads under one name are told apart. This row's final acceptance (the
 * engine timeline) is FA-08b, once the engine ops exist.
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

  beforeAll(async () => {
    const { provisionEphemeralPostgres } = await import("@fx/db/test/support/ephemeral-pg");
    const { createPool } = await import("@fx/db/src/pool");
    const { runMigrations } = await import("@fx/db/src/migrate");
    const { AppCatalog } = await import("@fx/db/src/appCatalog");
    const { PgBundleStore } = await import("@fx/db/src/appBlobs");
    const { seedAccount } = await import("@fx/db/test/helpers/seed");
    const { insertRunner } = await import("@fx/db/test/helpers/runnerFixtures");
    const { validateBundle } = await import("../../../packages/app-manifest/src/index");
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
    const runner = await insertRunner(db, account, user, { keepPlan: true });
    // The sample, published twice under one name (two paths), through the runner-publish function itself, as app_user, as the real route calls it.
    const manifest = JSON.parse(readFileSync(path.join(SAMPLE, "manifest.json"), "utf8"));
    const inputs = ["index.html", "app.js"].map((f) => ({ path: f, bytes: new Uint8Array(readFileSync(path.join(SAMPLE, f))) }));
    const checked = validateBundle(manifest, inputs);
    if (!checked.ok) throw new Error(`the sample is not a valid bundle: ${checked.code}`);
    const bytes = new Map(inputs.map((i) => [i.path, i.bytes]));
    for (const [n, appPath] of [["1", "apps/repo-board"], ["2", "apps/repo-board-copy"]] as const) {
      await db.query("BEGIN");
      await db.query("SELECT set_config('app.account_id', $1, true)", [account]);
      const store = new PgBundleStore(db);
      for (const f of checked.files) await store.put(bytes.get(f.path)!, f.contentType);
      await db.query("SELECT set_config('app.runner_id', $1, true)", [runner]);
      await db.query("SET LOCAL ROLE app_user");
      const m = n === "1" ? checked.manifest : { ...checked.manifest, version: "1.0.1" };
      const version = n === "1" ? checked.versionHash : validateBundle(m, inputs).ok ? (validateBundle(m, inputs) as { versionHash: string }).versionHash : "";
      const r = await new AppCatalog(db).publishFromRunner({ repoId: refs.repoId, path: appPath, commit: "a".repeat(40), manifest: m as never, bundleSha256: version, files: checked.files, limit: 5 });
      await db.query("COMMIT");
      published.push({ appId: r.appId, hash: version });
    }
    db.release();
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

  it("upload, approve, open and see the account's repos; two uploads of one name differ; uninstall leaves no row and the host answers 404", async () => {
    const { chromium, expect: pw } = await import(createRequire(path.join(WEB, "..", "workspace", "package.json")).resolve("@playwright/test"));
    const { signSession, SESSION_COOKIE_NAME } = await import("@fx/core/src/auth/session");
    process.env.FX_SESSION_SECRET = SECRET;
    const cookie = await signSession({ accountId: account, userId: user });
    const me = await get("app-fake.localhost", "/api/cloud/auth/me", { cookie: `${SESSION_COOKIE_NAME}=${cookie}` });
    expect([me.status, me.body.slice(0, 200)]).toEqual([200, expect.any(String)]);
    // Every .localhost name is sent to the TLS front, whatever the port: the browser loads `https://app-fake.localhost` and `https://<installId>.content-fake.localhost`
    // exactly as it would in production, with its own Sec-Fetch-* headers.
    const browser = await chromium.launch({ args: [`--host-resolver-rules=MAP *.localhost 127.0.0.1:${TLS_PORT}`] });
    const seenAll: string[] = [];
    try {
      const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
      // The shell's own "maybe signed in" hint (a plain cookie that sign-in sets next to the real one) and the real session cookie. Playwright's addCookies always sends a
      // Domain attribute, which a `__Host-` cookie refuses, so the page sets both itself (it is https, so Secure is allowed).
      await ctx.addInitScript(`try { document.cookie = "fx_has_session=1; path=/"; document.cookie = ${JSON.stringify(`__Host-fx_session=${cookie}; Secure; Path=/; SameSite=Lax`)}; } catch { /* an app frame has no cookie jar */ }`);
      const page = await ctx.newPage();
      const seen = seenAll;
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
      const frame = await (async () => {
        for (let i = 0; i < 100; i++) {
          const f = page.frames().find((x: { url(): string }) => x.url().includes(`.${DOMAIN}`));
          if (f) return f;
          await new Promise((r) => setTimeout(r, 200));
        }
        seenAll.push(await appWin.locator("iframe").evaluateAll("(l) => l.map((e) => e.outerHTML.slice(0, 300))").then((x: string[]) => x.join("|")), page.frames().map((x: { url(): string }) => x.url()).join(" "), (await appWin.innerHTML()).slice(0, 900));
        throw new Error("the app's frame never loaded from its own host");
      })();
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
});

