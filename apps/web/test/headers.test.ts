import { afterEach, describe, expect, it, vi } from "vitest";
import { SHELL_SECURITY_HEADERS, SHELL_STATIC_ASSET_HEADERS } from "../lib/shell/headers";
import nextConfig from "../next.config.mjs";
import { middleware } from "../middleware";
import { NextRequest } from "next/server";
// Next's own header-source matcher, the one the router uses.
import { getPathMatch } from "next/dist/shared/lib/router/utils/path-match";

/**
 * Security fix round item 2 (CWE-693, Protection Mechanism Failure):
 * pins both criterion-13 header copies (lib/shell/headers.ts's TS copy
 * and next.config.mjs's plain-JS copy) to their exact expected literal
 * values, so the two of them silently drifting apart -- or either one
 * weakening -- fails a unit test instead of passing the whole suite.
 * Written by hand here, deliberately NOT imported from either source
 * file, so a mutation to either copy's CSP/header values has something
 * independent to disagree with.
 *
 * D#37 Correction C16c / WS-C4: require-trusted-types-for 'script' (plus
 * trusted-types 'none', C16c criterion 3) moved into the enforced
 * Content-Security-Policy value, and the Content-Security-Policy-Report-Only
 * header is gone entirely -- both copies.
 */
const EXPECTED_HEADERS: ReadonlyArray<{ key: string; value: string }> = [
  {
    key: "Content-Security-Policy",
    value:
      "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; require-trusted-types-for 'script'; trusted-types 'none'; form-action 'self' https://github.com; upgrade-insecure-requests; report-to csp",
  },
  { key: "Reporting-Endpoints", value: 'csp="/api/csp-report"' },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
];

// D#37 WS-D criterion 3: "/s/**" is served public, max-age=31536000,
// immutable, on top of the same criterion-13 headers.
const EXPECTED_STATIC_ASSET_HEADERS: ReadonlyArray<{ key: string; value: string }> = [
  ...EXPECTED_HEADERS,
  { key: "Cache-Control", value: "public, max-age=31536000, immutable" },
];

// PH-4.9 F2 (CWE-1021): the pages outside "/", "/s/*" and "/api/*" (the machine-link consent page, the site kit) cannot take the shell's script-src 'self' policy (Next
// inlines its runtime), so they carry a framing-only CSP and X-Frame-Options. Written out by hand, not imported from the config.
const EXPECTED_PAGE_SOURCE = "/:path((?!api(?:/|$)|s(?:/|$)|_next(?:/|$)).+)";
const EXPECTED_PAGE_HEADERS: ReadonlyArray<{ key: string; value: string }> = [
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
];

describe("D#37 WS-C criterion 13: lib/shell/headers.ts pinned to exact literal values", () => {
  it("SHELL_SECURITY_HEADERS matches the expected keys/values, in order", () => {
    expect(SHELL_SECURITY_HEADERS).toEqual(EXPECTED_HEADERS);
  });

  it("carries no Access-Control-* header (C1: no route sends one)", () => {
    expect(SHELL_SECURITY_HEADERS.some((h) => h.key.toLowerCase().startsWith("access-control"))).toBe(false);
  });

  it("D#37 WS-D criterion 3: SHELL_STATIC_ASSET_HEADERS is the same list plus one immutable Cache-Control", () => {
    expect(SHELL_STATIC_ASSET_HEADERS).toEqual(EXPECTED_STATIC_ASSET_HEADERS);
  });
});

describe("D#37 WS-C criterion 13: next.config.mjs's plain-JS copy agrees exactly", () => {
  it("headers() returns the exact same values for /, /s/:path* and /api/:path*", async () => {
    const entries = await nextConfig.headers!();
    expect(entries).toEqual([
      { source: "/", headers: EXPECTED_HEADERS },
      { source: "/s/:path*", headers: EXPECTED_STATIC_ASSET_HEADERS },
      // D#3 K10: every /api/* answer except a site's preview render keeps the shell policy; the render has its own (set by its route).
      { source: "/api", headers: EXPECTED_HEADERS },
      { source: "/api/:path((?!v1/sites/[^/]+/preview/render$).*)", headers: EXPECTED_HEADERS },
      { source: "/api/v1/sites/:id/preview/render", headers: EXPECTED_HEADERS.filter((entry) => entry.key !== "Content-Security-Policy") },
      // PH-4.9 F2: every other page.
      { source: EXPECTED_PAGE_SOURCE, headers: EXPECTED_PAGE_HEADERS },
    ]);
  });
});

/**
 * The same matcher Next runs on header sources (strict, case-insensitive by default), applied to the real sources, so the test
 * exercises what a request path actually gets and not the config text.
 */
async function configCsp(pathname: string): Promise<string | null> {
  const entries = await nextConfig.headers!();
  let csp: string | null = null;
  for (const entry of entries) {
    if (!getPathMatch(entry.source, { removeUnnamedParams: true, strict: true })(pathname)) continue;
    for (const header of entry.headers) if (header.key === "Content-Security-Policy") csp = header.value;
  }
  return csp;
}

const SHELL_CSP = EXPECTED_HEADERS[0]!.value;

describe("D#3 K10: which paths lose the shell policy", () => {
  it.each([
    "/api",
    "/api/",
    "/api/x",
    "/api/v1/sites/x/preview",
    "/api/v1/sites/x/preview/render/",
    "/api/v1/sites/x/preview/render/x",
    "/api/v1/sites/x/preview/render%2Fx",
    "/api/v1/sites/x/preview/render%2F",
    "/api/v1/sites/x/preview/render;x",
    "/api/v1/sites/x/preview/rend%65r",
    "/api/v1/sites//preview/render",
    "/api/v1/sites/x/y/preview/render",
    "/api/api/v1/sites/x/preview/render",
    "/api/v1/sites/preview/render",
  ])("%s keeps the shell policy", async (pathname) => {
    expect(await configCsp(pathname)).toBe(SHELL_CSP);
  });

  it.each(["/api/v1/sites/x/preview/render", "/api/v1/sites/0b6a1c5e-1111-4222-8333-444455556666/preview/render"])(
    "%s is the one path without it",
    async (pathname) => {
      expect(await configCsp(pathname)).toBeNull();
    },
  );

  // Next cannot match a header source case-sensitively, so the config exempts these too; middleware answers them with the shell policy.
  it.each(["/api/V1/sites/x/preview/render", "/api/v1/sites/x/preview/RENDER", "/API/v1/sites/x/Preview/render"])(
    "%s: exempt in the config, so middleware answers it with a 404 that carries the shell policy",
    async (pathname) => {
      const res = await middleware(new NextRequest(`https://example.test${pathname}`));
      expect(res.status).toBe(404);
      for (const { key, value } of EXPECTED_HEADERS) expect(res.headers.get(key)).toBe(value);
    },
  );

  it("middleware leaves the exact lowercase render path to the route", async () => {
    const res = await middleware(new NextRequest("https://example.test/api/v1/sites/x/preview/render"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBeNull();
    expect(res.headers.get("x-middleware-next")).toBe("1");
  });
});

/** Every header the config sets for a path, the last matching rule winning per key, using Next's own matcher. */
async function configHeaders(pathname: string): Promise<Record<string, string>> {
  const entries = await nextConfig.headers!();
  const out: Record<string, string> = {};
  for (const entry of entries) {
    if (!getPathMatch(entry.source, { removeUnnamedParams: true, strict: true })(pathname)) continue;
    for (const header of entry.headers) out[header.key] = header.value;
  }
  return out;
}

describe("PH-4.9 F2: every non-API page is frame-protected", () => {
  it.each(["/link", "/site-kit", "/site-kit/anything", "/some/other/page", "/Link", "/apix", "/style", "/_nextish"])("%s gets the page policy (no framing, no sniffing)", async (pathname) => {
    const headers = await configHeaders(pathname);
    for (const { key, value } of EXPECTED_PAGE_HEADERS) expect(headers[key]).toBe(value);
    expect(headers["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
    expect(headers["X-Frame-Options"]).toBe("DENY");
  });

  it.each(["/", "/s/app.js", "/s", "/api", "/api/x", "/_next/static/chunk.js"])("%s does not get the page policy", async (pathname) => {
    const headers = await configHeaders(pathname);
    expect(headers["Content-Security-Policy"]).not.toBe(EXPECTED_PAGE_HEADERS[0]!.value);
  });

  it("the shell and API paths still carry exactly the shell policy", async () => {
    for (const pathname of ["/", "/s/app.js", "/api/x"]) expect((await configHeaders(pathname))["Content-Security-Policy"]).toBe(SHELL_CSP);
  });
});

/**
 * Forge FA-04 (G8): with FX_USERCONTENT_DOMAIN set, `frame-src` is the only directive that changes, in both copies; unset, the policy is main's string.
 * The expected strings are written out by hand from main's value, not built from either source.
 */
describe("FA-04 G8: frame-src follows FX_USERCONTENT_DOMAIN in both copies", () => {
  const MAIN_CSP = EXPECTED_HEADERS[0]!.value;
  const WITH_DOMAIN = MAIN_CSP.replace("frame-src 'self';", "frame-src 'self' https://*.apps.usercontent-fake.test;");
  const load = async (domain: string | undefined) => {
    vi.resetModules();
    if (domain === undefined) vi.unstubAllEnvs();
    else vi.stubEnv("FX_USERCONTENT_DOMAIN", domain);
    const headers = await import("../lib/shell/headers");
    const config = (await import("../next.config.mjs")).default;
    const entries = await config.headers!();
    return { ts: headers.WORKSPACE_CSP, js: entries[0]!.headers.find((h: { key: string }) => h.key === "Content-Security-Policy")!.value, entries };
  };
  afterEach(() => vi.unstubAllEnvs());

  it("unset: both copies are main's string", async () => {
    const { ts, js } = await load(undefined);
    expect([ts, js]).toEqual([MAIN_CSP, MAIN_CSP]);
  });

  it("set: both copies differ from main only in frame-src, which names the domain's installs", async () => {
    const { ts, js } = await load("Apps.Usercontent-Fake.test");
    expect([ts, js]).toEqual([WITH_DOMAIN, WITH_DOMAIN]);
    const split = (csp: string) => csp.split("; ");
    const changed = split(ts).filter((d, i) => d !== split(MAIN_CSP)[i]);
    expect(changed).toEqual(["frame-src 'self' https://*.apps.usercontent-fake.test"]);
    expect(split(ts)).toHaveLength(split(MAIN_CSP).length);
  });

  it("a malformed value changes nothing, so a header cannot be injected through it", async () => {
    for (const bad of ["a.test; script-src *", "https://a.test", "a b.test", "*.a.test", "localhost"]) {
      const { ts, js } = await load(bad);
      expect([bad, ts, js]).toEqual([bad, MAIN_CSP, MAIN_CSP]);
    }
  });

  it("set: the page rule skips the usercontent hosts so X-Frame-Options: DENY never reaches an app; unset, the rules are main's", async () => {
    const set = await load("apps.usercontent-fake.test");
    const page = set.entries.find((e: { source: string }) => e.source === EXPECTED_PAGE_SOURCE) as { missing?: { type: string; value: string }[] };
    expect(page.missing).toHaveLength(1);
    expect(new RegExp(`^${page.missing![0]!.value}$`).test("0b6a1c5e-1111-4222-8333-444455556666.apps.usercontent-fake.test")).toBe(true);
    expect(new RegExp(`^${page.missing![0]!.value}$`).test("cloud.example.test")).toBe(false);
    const unset = await load(undefined);
    expect(unset.entries.find((e: { source: string }) => e.source === EXPECTED_PAGE_SOURCE)).not.toHaveProperty("missing");
  });
});

describe("FA-04: with the setting on, no shell rule reaches a usercontent host", () => {
  it("every rule gains the same host exemption, and with it unset none has one", async () => {
    vi.resetModules();
    vi.stubEnv("FX_USERCONTENT_DOMAIN", "apps.usercontent-fake.test");
    const on = await (await import("../next.config.mjs")).default.headers!();
    expect(on).toHaveLength(6);
    for (const entry of on as { missing?: { value: string }[] }[]) expect(entry.missing).toEqual([{ type: "host", value: "[^.]+\\.apps\\.usercontent-fake\\.test" }]);
    vi.unstubAllEnvs();
    vi.resetModules();
    const off = await (await import("../next.config.mjs")).default.headers!();
    for (const entry of off) expect(entry).not.toHaveProperty("missing");
  });
});
