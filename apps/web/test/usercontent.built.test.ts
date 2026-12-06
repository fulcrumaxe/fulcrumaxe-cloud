import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mintTicket } from "../lib/usercontent/ticket";

/**
 * Forge FA-04 built-server tests (FA-04.1, C12): `next start` over a build made with FX_USERCONTENT_DOMAIN=content-fake.localhost, real Host and Sec-Fetch-* headers.
 * Skipped unless FX_USERCONTENT_BUILT=1 (the build is not part of the unit run). The database part also needs DATABASE_URL (a role that can migrate) and
 * DATABASE_URL_APP_USER on the same database; the Chromium part also needs @playwright/test and a browser. How to run it:
 *   FX_USERCONTENT_DOMAIN=content-fake.localhost next build   (in apps/web)
 *   FX_USERCONTENT_BUILT=1 DATABASE_URL=... DATABASE_URL_APP_USER=... vitest run test/usercontent.built.test.ts
 */
const ON = process.env.FX_USERCONTENT_BUILT === "1";
const DB = !!process.env.DATABASE_URL && !!process.env.DATABASE_URL_APP_USER;
const DOMAIN = "content-fake.localhost";
const SECRET = "b".repeat(40);
const PORT = 41000 + Math.floor(Math.random() * 3000);
const SHELL_PORT = PORT + 1;
const APP_ORIGIN = `http://app-fake.localhost:${SHELL_PORT}`;
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
const WEB = path.join(__dirname, "..");

let server: ChildProcess | undefined;

interface Answer { status: number; headers: http.IncomingHttpHeaders; body: string }
function get(host: string, urlPath: string, headers: Record<string, string> = {}, method = "GET"): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: PORT, path: urlPath, method, headers: { host: `${host}:${PORT}`, ...headers } }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

/** The child gets named variables only: the worker's login-reader scan refuses a spread of the whole environment under apps/. */
const PASSED_ENV = ["PATH", "HOME", "TMPDIR", "LANG", "NODE_OPTIONS", "DATABASE_URL", "DATABASE_URL_APP_USER", "FX_DEPLOY_ENV", "FX_DEPLOY_KIND", "VERCEL_ENV"];
const passedEnv = (): Record<string, string> => Object.fromEntries(PASSED_ENV.flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k] as string]])));

beforeAll(async () => {
  if (!ON) return;
  server = spawn(path.join(WEB, "node_modules/.bin/next"), ["start", "-p", String(PORT)], {
    cwd: WEB,
    env: { ...passedEnv(), FX_USERCONTENT_DOMAIN: DOMAIN, FX_APP_ORIGIN: APP_ORIGIN, FX_SESSION_SECRET: SECRET, NODE_ENV: "production", STRIPE_PRICE_ID_STARTER: "price_fakestarter0000", STRIPE_PRICE_ID_TEAM: "price_faketeam0000", STRIPE_PRICE_ID_SCALE: "price_fakescale0000" },
    stdio: "ignore",
  });
  for (let i = 0; i < 100; i++) {
    if (await get("127.0.0.1", "/api/health").then(() => true, () => false)) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("next start did not come up");
}, 60_000);
// Stopped by its own pid, never by a pattern.
afterAll(() => {
  if (server?.pid) process.kill(server.pid, "SIGTERM");
});

const CSP = `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; frame-src 'none'; frame-ancestors ${APP_ORIGIN}; form-action 'none'; base-uri 'none'; object-src 'none'`;
const A = "0b6a1c5e-1111-4222-8333-444455556666";
const H = "a".repeat(64);
const FETCH_DOC = { "sec-fetch-site": "cross-site", "sec-fetch-dest": "iframe" };

describe.skipIf(!ON)("built server: an install's host answers every path itself", () => {
  it.each(["/_next/static/chunks/main.js", "/favicon.ico", "/_next/image?url=%2Fx&w=64&q=75", "/api/v1/runs", "/api/health", "/", "/s/app.js", `/${H}/index.html`, "/usercontent/x"])(
    "%s: the same empty 404 with the usercontent policy, no shell page, no cookie, no frame header",
    async (p) => {
      const res = await get(`${A}.${DOMAIN}`, p, FETCH_DOC);
      expect([res.status, res.body]).toEqual([404, ""]);
      expect(res.headers["content-security-policy"]).toBe(CSP);
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["x-dns-prefetch-control"]).toBe("off");
      expect(res.headers["referrer-policy"]).toBe("no-referrer");
      expect(res.headers["set-cookie"]).toBeUndefined();
      expect(res.headers["x-frame-options"]).toBeUndefined();
    },
  );

  it("a document with no ticket, a bad ticket or a ticket for another install gets that 404, and a POST is refused", async () => {
    const t = (install: string, hash: string) => mintTicket(SECRET, install, hash, Date.now()).ticket;
    for (const q of ["", "?t=garbage", `?t=${t("9d3f7a10-aaaa-4bbb-8ccc-ddddeeeeffff", H)}`, `?t=${t(A, "b".repeat(64))}`]) {
      const res = await get(`${A}.${DOMAIN}`, `/${H}/index.html${q}`, FETCH_DOC);
      expect([res.status, res.body, res.headers["content-security-policy"]]).toEqual([404, "", CSP]);
    }
    expect((await get(`${A}.${DOMAIN}`, `/${H}/index.html`, FETCH_DOC, "POST")).status).toBe(405);
  });

  it("the app host serves no bundle file and keeps the shell policy and its frame header", async () => {
    const res = await get("app-fake.localhost", `/usercontent/${H}/index.html`, FETCH_DOC);
    expect(res.status).toBe(404);
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["content-security-policy"]).not.toBe(CSP);
  });
});

describe.skipIf(!ON || !DB)("built server with a database and real Chromium", () => {
  const ids: Record<string, { install: string; hash: string; version: string }> = {};
  const accounts: string[] = [];
  let cleanup: () => Promise<void> = async () => undefined;

  beforeAll(async () => {
    const { createPool } = await import("@fx/db/src/pool");
    const { runMigrations } = await import("@fx/db/src/migrate");
    const { AppCatalog } = await import("@fx/db/src/appCatalog");
    const { PgBundleStore } = await import("@fx/db/src/appBlobs");
    const pool = createPool(process.env.DATABASE_URL!);
    await runMigrations(pool);
    const db = await pool.connect();
    for (const tag of ["B", "A"]) {
      const acct = randomUUID();
      await db.query(`INSERT INTO accounts (id, plan) VALUES ($1, 'starter')`, [acct]);
      accounts.push(acct);
      await db.query(`SELECT set_config('app.account_id', $1, false)`, [acct]);
      const cat = new AppCatalog(db);
      const store = new PgBundleStore(db);
      const files = [];
      // A's page runs a script that navigates its own frame to B's page: the attack. B's page is plain.
      const other = tag === "A" ? () => ids.B! : undefined;
      for (const [file, make, ct] of [["index.html", () => `<html><script src="app.js"></script>${tag}</html>`, "text/html; charset=utf-8"], ["app.js", () => (other ? `setTimeout(()=>{location.href=${JSON.stringify(`http://${other().install}.${DOMAIN}:${PORT}/${other().hash}/index.html`)}},200)` : "// B"), "text/javascript; charset=utf-8"]] as const) {
        const text = make();
        await store.put(new TextEncoder().encode(text), ct);
        files.push({ path: file, sha256: sha(text), contentType: ct });
      }
      const U = randomUUID();
      const app = await cat.create(`App ${tag}`, U, 99);
      const hash = sha(`bundle ${tag}`);
      const manifest = { manifest_version: 1, name: "B", version: "1.0.0", entry: "index.html", scopes: ["repos:read"] } as never;
      const version = await cat.createVersion(app, U, { version: "1.0.0", manifest, bundleSha256: hash, files });
      ids[tag] = { install: await cat.install(app, U, hash, ["repos:read"]), hash, version };
    }
    db.release();
    cleanup = async () => {
      await pool.query(`DELETE FROM accounts WHERE id = ANY($1::uuid[])`, [accounts]);
      await pool.end();
    };
  }, 60_000);
  afterAll(async () => {
    await cleanup();
  });

  it("serves the file with a ticket, and never a document without one", async () => {
    const { install, hash } = ids.B!;
    const ticket = mintTicket(SECRET, install, hash, Date.now()).ticket;
    const ok = await get(`${install}.${DOMAIN}`, `/${hash}/index.html?t=${ticket}`, FETCH_DOC);
    expect([ok.status, ok.headers["content-security-policy"], ok.headers.etag, ok.headers["set-cookie"], ok.headers["x-frame-options"]]).toEqual([200, CSP, `"${hash}"`, undefined, undefined]);
    expect(ok.body).toContain("<html>");
    expect((await get(`${install}.${DOMAIN}`, `/${hash}/index.html`, FETCH_DOC)).status).toBe(404);
    const script = await get(`${install}.${DOMAIN}`, `/${hash}/app.js`, { "sec-fetch-site": "same-origin", "sec-fetch-dest": "script" });
    expect(script.status).toBe(200);
  });

  it("in Chromium, a frame sandboxed like the shell's (allow-scripts only) that navigates itself to another install gets the 404", async () => {
    const { chromium } = await import(createRequire(path.join(WEB, "..", "workspace", "package.json")).resolve("@playwright/test"));
    const a = ids.A!;
    const b = ids.B!;
    const ticket = mintTicket(SECRET, a.install, a.hash, Date.now()).ticket;
    // The shell page comes from a real server on the app origin: with Playwright's request interception on, Chromium leaves the Sec-Fetch-* headers off.
    const shell = http.createServer((_q, res) => {
      res.setHeader("content-type", "text/html");
      res.end(`<iframe sandbox="allow-scripts" src="http://${a.install}.${DOMAIN}:${PORT}/${a.hash}/index.html?t=${ticket}"></iframe>`);
    });
    await new Promise<void>((r) => shell.listen(SHELL_PORT, "127.0.0.1", r));
    // A .localhost name is trustworthy to the browser (Sec-Fetch-* headers are sent) and is mapped to this machine.
    const browser = await chromium.launch({ args: ["--host-resolver-rules=MAP *.localhost 127.0.0.1"] });
    try {
      const page = await browser.newPage();
      const seen: { url: string; status: number }[] = [];
      page.on("response", (r: { url(): string; status(): number }) => seen.push({ url: r.url(), status: r.status() }));
      await page.goto(`${APP_ORIGIN}/shell`);
      for (let i = 0; i < 50 && !seen.some((x) => x.url.includes(`${b.install}.${DOMAIN}`)); i++) await new Promise((r) => setTimeout(r, 200));
      const own = seen.find((x) => x.url.includes(`${a.install}.${DOMAIN}`) && x.url.endsWith(`index.html?t=${ticket}`));
      const attack = seen.find((x) => x.url.includes(`${b.install}.${DOMAIN}`));
      // The page loaded with its ticket, and its own script's navigation to the other install was refused: the browser labels that request like the
      // shell's own load (cross-site, see serve.ts), so only the missing ticket stops it.
      expect(own?.status).toBe(200);
      expect(attack?.status).toBe(404);
    } finally {
      await browser.close();
      shell.close();
    }
  }, 60_000);
});
