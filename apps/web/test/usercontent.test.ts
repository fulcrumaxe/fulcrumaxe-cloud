import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { readUsercontentFile, type UsercontentResult } from "@fx/db/src/appUsercontent";
import { APP_CONSENT_LINE } from "@fx/features/src/appConsent";
import { installFromHost, usercontentConfig, usercontentDomainConflict } from "../lib/usercontent/config";
import { serveUsercontent, USERCONTENT_CSP, type UsercontentDeps, type UsercontentRequest } from "../lib/usercontent/serve";
import { TICKET_HEADER, usercontentHostStep } from "../lib/usercontent/step";
import { mintTicket, TICKET_TTL_MS, verifyTicket } from "../lib/usercontent/ticket";
import { middleware } from "../middleware";
import { GET } from "../app/usercontent/[[...path]]/route";

/** Forge FA-04: the usercontent host. Written out by hand (not imported from the source), so a weakened directive has something to disagree with. */

const DOMAIN = "apps.usercontent-fake.test";
const APP_ORIGIN = "https://cloud.example.test";
const cfg = { domain: DOMAIN, appOrigin: APP_ORIGIN };
const A = "0b6a1c5e-1111-4222-8333-444455556666";
const B = "9d3f7a10-aaaa-4bbb-8ccc-ddddeeeeffff";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const ACCOUNT = "c1c1c1c1-2222-4333-8444-555566667777";

const SECRET = "s".repeat(32);
const NOW = 1_700_000_000_000;
const ticketFor = (install: string, hash: string, at = NOW): string => mintTicket(SECRET, install, hash, at).ticket;

const EXPECTED_CSP = `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; frame-src 'none'; frame-ancestors ${APP_ORIGIN}; form-action 'none'; base-uri 'none'; object-src 'none'`;

/** Two installs, each with one approved bundle hash and one file. Anything else is not found, as the database answers. */
const STORE = new Map<string, { hash: string; path: string; result: UsercontentResult }>([
  [A, { hash: HASH_A, path: "index.html", result: { kind: "file", file: { bytes: new TextEncoder().encode("<html>A</html>"), contentType: "text/html; charset=utf-8" } } }],
  [B, { hash: HASH_B, path: "index.html", result: { kind: "file", file: { bytes: new TextEncoder().encode("<html>B</html>"), contentType: "text/html; charset=utf-8" } } }],
]);
const logs: unknown[] = [];
const deps: UsercontentDeps = {
  ticketValid: (ticket, install, hash) => verifyTicket(SECRET, ticket, install, hash, NOW),
  read: async (install, hash, path) => {
    const row = STORE.get(install);
    return row && row.hash === hash && row.path === path ? row.result : { kind: "not_found" };
  },
  log: (event) => logs.push(event),
};
const req = (over: Partial<UsercontentRequest> = {}): UsercontentRequest => ({ host: `${A}.${DOMAIN}`, segments: [HASH_A, "index.html"], secFetchSite: "cross-site", secFetchDest: "iframe", ticket: ticketFor(A, HASH_A), ...over });
const serve = (over?: Partial<UsercontentRequest>, d: UsercontentDeps = deps) => serveUsercontent(cfg, req(over), d);

afterEach(() => {
  vi.unstubAllEnvs();
  logs.length = 0;
});

describe("FA-04 items 10 and 11: the answer to a file request", () => {
  it("serves the approved file with the exact CSP, nosniff, DNS prefetch off, ETag equal to the hash, and no cookie", async () => {
    const res = await serve();
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<html>A</html>");
    expect(res.headers.get("content-security-policy")).toBe(EXPECTED_CSP);
    expect(USERCONTENT_CSP(APP_ORIGIN)).toBe(EXPECTED_CSP);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-dns-prefetch-control")).toBe("off");
    expect(res.headers.get("etag")).toBe(`"${HASH_A}"`);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("vary")).toBe("Sec-Fetch-Site, Sec-Fetch-Dest");
    const script = await serve({ secFetchDest: "script", secFetchSite: "same-origin", ticket: null, segments: [HASH_A, "index.html"] });
    expect([script.status, script.headers.get("cache-control"), script.headers.get("vary")]).toEqual([200, "public, max-age=300", "Sec-Fetch-Site, Sec-Fetch-Dest"]);
  });

  it("frame-ancestors names the app origin and nothing else may frame it, and every other directive is closed", () => {
    const directives = Object.fromEntries(EXPECTED_CSP.split("; ").map((d) => [d.split(" ")[0], d.split(" ").slice(1).join(" ")]));
    expect(directives["frame-ancestors"]).toBe(APP_ORIGIN);
    for (const name of ["connect-src", "frame-src", "form-action", "base-uri", "object-src", "default-src"]) expect(directives[name], name).toBe("'none'");
    expect(EXPECTED_CSP).not.toMatch(/unsafe-|\*|https?:\/\/(?!cloud\.example\.test)/);
  });

  it("answers one identical 404 for a missing install, another install's hash, a pending or other hash, an unlisted path and a non-install host", async () => {
    const answers = [
      await serve({ host: `${randomId()}.${DOMAIN}` }),
      await serve({ segments: [HASH_B, "index.html"] }),
      await serve({ segments: ["c".repeat(64), "index.html"] }),
      await serve({ segments: [HASH_A, "secret.js"] }),
      await serve({ segments: [HASH_A] }),
      await serve({ segments: [] }),
      await serve({ segments: ["not-a-hash", "index.html"] }),
      await serve({ host: `www.${DOMAIN}` }),
      await serve({ host: DOMAIN }),
      await serve({ host: "cloud.example.test" }),
    ];
    for (const res of answers) {
      expect(res.status).toBe(404);
      expect(res.headers.get("set-cookie")).toBeNull();
      expect(res.headers.get("content-security-policy")).toBe(EXPECTED_CSP);
    }
    const shape = async (res: Response) => JSON.stringify([res.status, [...res.headers.entries()].sort(), await res.text()]);
    const first = await shape(answers[0]!);
    for (const res of answers) expect(await shape(res)).toBe(first);
  });

  it("install A's host with install B's hash answers 404 although B's file exists", async () => {
    expect((await serve({ host: `${B}.${DOMAIN}`, segments: [HASH_B, "index.html"], ticket: ticketFor(B, HASH_B) })).status).toBe(200);
    expect((await serve({ host: `${A}.${DOMAIN}`, segments: [HASH_B, "index.html"] })).status).toBe(404);
  });

  it("a file whose bytes no longer match answers 500 with no body and logs the event without the account id", async () => {
    const tampered: UsercontentDeps = { ...deps, read: async () => ({ kind: "tampered", path: "index.html" }) };
    const res = await serve({}, tampered);
    expect(res.status).toBe(500);
    expect(await res.text()).toBe("");
    expect(logs).toEqual([{ event: "usercontent_tampered", install: A, path: "index.html" }]);
  });
});

describe("FA-04 G4: documents are served only to the shell or the app's own page", () => {
  it.each([
    ["cross-site", "iframe", 200],
    ["same-origin", "iframe", 200],
    ["cross-site", "document", 200],
    ["same-site", "iframe", 404],
    ["same-site", "document", 404],
    ["none", "document", 404],
    [null, "iframe", 404],
    [null, null, 404],
    ["cross-site", "frame", 200],
    ["same-site", "embed", 404],
    ["same-site", "object", 404],
  ])("Sec-Fetch-Site %s with Sec-Fetch-Dest %s answers %i", async (site, dest, status) => {
    expect((await serve({ secFetchSite: site, secFetchDest: dest })).status).toBe(status);
  });

  it("a script, style or image the page loads is not a document, so the rule leaves it to the page's own policy", async () => {
    for (const dest of ["script", "style", "image", "font"]) expect((await serve({ secFetchSite: "same-origin", secFetchDest: dest })).status, dest).toBe(200);
  });
});

describe("FA-04 G4: a document needs a load ticket for THAT install", () => {
  it("refuses a document with no ticket, a ticket for another install, another hash, an expired one and a tampered one, with the one 404", async () => {
    const good = ticketFor(A, HASH_A);
    const [exp, sig] = good.split(".");
    const refused = [
      await serve({ ticket: null }),
      await serve({ ticket: "" }),
      await serve({ ticket: ticketFor(B, HASH_A) }),
      await serve({ ticket: ticketFor(A, HASH_B) }),
      await serve({ ticket: ticketFor(A, HASH_A, NOW - TICKET_TTL_MS - 1) }),
      await serve({ ticket: `${Number(exp) + 1}.${sig}` }),
      await serve({ ticket: `${exp}.${sig!.slice(0, -1)}${sig!.endsWith("A") ? "B" : "A"}` }),
      await serve({ ticket: "garbage" }),
    ];
    for (const res of refused) expect(res.status).toBe(404);
    expect((await serve({ ticket: good })).status).toBe(200);
    const shape = async (res: Response) => JSON.stringify([res.status, [...res.headers.entries()].sort(), await res.text()]);
    expect(await shape(refused[0]!)).toBe(await shape(await serve({ host: `${randomId()}.${DOMAIN}` })));
  });

  it("the sandboxed frame case: a request that looks like the shell's (cross-site iframe) is still refused without the ticket the shell fetched", async () => {
    // Chromium labels a self-navigation of an allow-scripts-only frame cross-site, like the shell's own load; only the ticket tells them apart.
    expect((await serve({ host: `${B}.${DOMAIN}`, segments: [HASH_B, "index.html"], secFetchSite: "cross-site", secFetchDest: "iframe", ticket: null })).status).toBe(404);
    expect((await serve({ host: `${B}.${DOMAIN}`, segments: [HASH_B, "index.html"], ticket: ticketFor(A, HASH_A) })).status).toBe(404);
  });

  it("verifyTicket: needs a real secret, a live expiry no further out than the lifetime, and an exact signature", () => {
    const t = ticketFor(A, HASH_A);
    expect(verifyTicket(SECRET, t, A, HASH_A, NOW)).toBe(true);
    expect(verifyTicket(SECRET, t, A, HASH_A, NOW + TICKET_TTL_MS)).toBe(false);
    expect(verifyTicket(undefined, t, A, HASH_A, NOW)).toBe(false);
    expect(verifyTicket("short", t, A, HASH_A, NOW)).toBe(false);
    expect(verifyTicket("x".repeat(32), t, A, HASH_A, NOW)).toBe(false);
    const far = mintTicket(SECRET, A, HASH_A, NOW + 10 * TICKET_TTL_MS).ticket;
    expect(verifyTicket(SECRET, far, A, HASH_A, NOW)).toBe(false);
  });
});

describe("FA-04 item 8 and the host: domain checks", () => {
  it.each([
    ["cloud.example.test", "https://cloud.example.test", true],
    ["example.test", "https://cloud.example.test", true],
    ["apps.example.test", "https://cloud.example.test", true],
    ["a.b.cloud.example.test", "https://cloud.example.test", true],
    ["apps.other-content.test", "https://cloud.example.test", false],
    ["apps.example.test", "not an origin", true],
  ])("%s against app origin %s: conflict %s", (domain, app, conflict) => {
    expect(usercontentDomainConflict(domain, app)).toBe(conflict);
  });

  it("the host routing is off when the domain is unset, malformed or inside the app's", () => {
    expect(usercontentConfig({ FX_APP_ORIGIN: APP_ORIGIN })).toBeNull();
    expect(usercontentConfig({ FX_USERCONTENT_DOMAIN: DOMAIN })).toBeNull();
    expect(usercontentConfig({ FX_USERCONTENT_DOMAIN: "https://x.test", FX_APP_ORIGIN: APP_ORIGIN })).toBeNull();
    expect(usercontentConfig({ FX_USERCONTENT_DOMAIN: "apps.example.test", FX_APP_ORIGIN: APP_ORIGIN })).toBeNull();
    expect(usercontentConfig({ FX_USERCONTENT_DOMAIN: DOMAIN.toUpperCase(), FX_APP_ORIGIN: APP_ORIGIN })).toEqual(cfg);
  });

  it("installFromHost takes one uuid label under the domain, ignores a port, and tells the app host from a bad label", () => {
    expect(installFromHost(`${A}.${DOMAIN}`, DOMAIN)).toBe(A);
    expect(installFromHost(`${A.toUpperCase()}.${DOMAIN}:3000`, DOMAIN)).toBe(A);
    expect(installFromHost(`x.${A}.${DOMAIN}`, DOMAIN)).toBe("");
    expect(installFromHost(`${A}.${DOMAIN}.evil.test`, DOMAIN)).toBeNull();
    expect(installFromHost(`${A}evil${DOMAIN}`, DOMAIN)).toBeNull();
    expect(installFromHost(null, DOMAIN)).toBeNull();
  });
});

describe("FA-04 item 7: host routing in the middleware and the route", () => {
  const stub = () => {
    vi.stubEnv("FX_USERCONTENT_DOMAIN", DOMAIN);
    vi.stubEnv("FX_APP_ORIGIN", APP_ORIGIN);
  };
  const request = (host: string, path: string) => new NextRequest(`https://${host}${path}`, { headers: { host, cookie: "fx_session=abc" } });

  it("sends every path on an install's host to the usercontent route, drops the query, and never reads the session", async () => {
    stub();
    const res = await middleware(request(`${A}.${DOMAIN}`, `/${HASH_A}/index.html?token=secret-zq9`));
    const target = res.headers.get("x-middleware-rewrite")!;
    expect(new URL(target).pathname).toBe(`/usercontent/${HASH_A}/index.html`);
    expect(target).not.toContain("secret-zq9");
    const withTicket = await middleware(request(`${A}.${DOMAIN}`, `/${HASH_A}/index.html?t=tkt-zq9&x=1`));
    expect(withTicket.headers.get("x-middleware-request-" + TICKET_HEADER)).toBe("tkt-zq9");
    expect(withTicket.headers.get("x-middleware-rewrite")).not.toContain("tkt-zq9");
    const spoofed = new NextRequest(`https://${A}.${DOMAIN}/${HASH_A}/index.html`, { headers: { host: `${A}.${DOMAIN}`, [TICKET_HEADER]: "spoofed" } });
    expect((await middleware(spoofed)).headers.get("x-middleware-request-" + TICKET_HEADER)).toBeNull();
    expect(res.headers.get("x-middleware-request-x-fx-user-id")).toBeNull();
    for (const path of ["/api/v1/runs", "/usercontent/x"]) expect(new URL((await middleware(request(`${A}.${DOMAIN}`, path))).headers.get("x-middleware-rewrite")!).pathname).toBe(`/usercontent${path}`);
  });

  it("leaves the app host alone, and does nothing at all with the setting off", async () => {
    stub();
    expect(usercontentHostStep(request("cloud.example.test", "/"))).toBeUndefined();
    expect((await middleware(request("cloud.example.test", `/${HASH_A}/index.html`))).headers.get("x-middleware-rewrite")).toBeNull();
    vi.unstubAllEnvs();
    expect(usercontentHostStep(request(`${A}.${DOMAIN}`, "/"))).toBeUndefined();
  });

  it("the route refuses a request that did not come by the usercontent host, so the app host serves no bundle file", async () => {
    stub();
    const direct = new NextRequest(`https://cloud.example.test/usercontent/${HASH_A}/index.html`, { headers: { host: "cloud.example.test", "sec-fetch-site": "cross-site", "sec-fetch-dest": "iframe" } });
    const res = await GET(direct, { params: Promise.resolve({ path: [HASH_A, "index.html"] }) });
    expect(res.status).toBe(404);
    vi.unstubAllEnvs();
    const off = await GET(new NextRequest(`https://${A}.${DOMAIN}/x`, { headers: { host: `${A}.${DOMAIN}` } }), { params: Promise.resolve({ path: [] }) });
    expect(off.status).toBe(404);
  });
});

describe("FA-04: the account id never leaves the web tier", () => {
  it("a file read through the real reader carries no account id into the response, its headers or the log", async () => {
    const bytes = Buffer.from("<html>A</html>");
    const sha = (await import("node:crypto")).createHash("sha256").update(bytes).digest("hex");
    const queries: string[] = [];
    const client = {
      query: async (sql: string) => {
        queries.push(sql);
        if (sql.includes("app_usercontent_resolve")) return { rows: [{ account_id: ACCOUNT, version_id: B, bundle_sha256: HASH_A, path: "index.html", sha256: sha, content_type: "text/html; charset=utf-8" }] };
        if (sql.includes("app_blob_read")) return { rows: [{ bytes }] };
        return { rows: [] };
      },
      release: () => undefined,
    };
    const real: UsercontentDeps = { ticketValid: deps.ticketValid, read: (i, h, p) => readUsercontentFile({ connect: async () => client as never }, i, h, p), log: (e) => logs.push(e) };
    const res = await serve({}, real);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<html>A</html>");
    expect(JSON.stringify([...res.headers.entries()]) + JSON.stringify(logs)).not.toContain(ACCOUNT);
    // The account is set for the one transaction that reads the bytes, and for nothing else.
    expect(queries.some((q) => q.includes("set_config('app.account_id'"))).toBe(true);
    const tampered = await serve({}, { ...real, read: (i, h, p) => readUsercontentFile({ connect: async () => ({ ...client, query: async (sql: string) => (sql.includes("app_blob_read") ? { rows: [{ bytes: Buffer.from("other") }] } : client.query(sql)) }) as never }, i, h, p) });
    expect(tampered.status).toBe(500);
    expect(JSON.stringify(logs)).not.toContain(ACCOUNT);
  });
});

describe("FA-04 item 7: the matcher reaches every path on an install's host", () => {
  it("has the entry that catches the shell's static assets and favicon there, matched by the shape of the host", async () => {
    const { config } = await import("../middleware");
    const entry = config.matcher.find((m) => typeof m !== "string") as { source: string; has: { type: string; value: string }[] };
    expect(entry.source).toBe("/:path*");
    const re = new RegExp(`^${entry.has[0]!.value}$`);
    expect(re.test(`${A}.${DOMAIN}`)).toBe(true);
    expect(re.test("cloud.example.test")).toBe(false);
    expect(config.matcher[0]).toBe("/((?!_next/static|_next/image|favicon.ico).*)");
  });
});

describe("FA-04 consent line", () => {
  it("is the one sentence every app's consent screen shows", () => {
    expect(APP_CONSENT_LINE).toBe("This app can see the data its permissions allow, and could send it elsewhere.");
  });
});

function randomId(): string {
  return "d4d4d4d4-5555-4666-8777-888899990000";
}
