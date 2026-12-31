import path from "node:path";
import { fileURLToPath } from "node:url";
import { withWorkflow } from "workflow/next";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// D#37 WS-C criterion 13: the exact CSP and headers on `/`, the static
// shell prefix (`/s/:path*`, WS-D) and `/api/*`. This is a plain-JS copy
// of apps/web/lib/shell/headers.ts's SHELL_SECURITY_HEADERS -- next.config.mjs
// is loaded by plain Node before Next's own TypeScript pipeline exists,
// so it cannot `import` a `.ts` file directly (see that file's own
// header comment for the full reasoning). Every dynamic route handler
// also applies these directly via that module, so this array is really
// a safety net for `/` and the future static shell prefix, which have
// no dynamic handler to call it from yet.
//
// Kept in the exact order criterion 13 lists them; if you change one
// copy, change the other -- apps/web/test/headers.test.ts imports this
// file's own `headers()` and pins its output, alongside
// lib/shell/headers.ts's SHELL_SECURITY_HEADERS, to exact literal
// values, so the two copies drifting apart fails a unit test (security
// fix round item 2). The PR description's `next start` curl transcript
// is a live, one-time wire check on top of that, not a substitute.
// D#37 Correction C16c / WS-C4: require-trusted-types-for 'script' moved
// here from the (now removed) Report-Only header, alongside trusted-types
// 'none' (C16c criterion 3 -- the shell needs no policy, so none is
// allowed to be created). See lib/shell/headers.ts's own copy for the
// full reasoning.
// Forge FA-04 (G8): frame-src is 'self', plus the usercontent domain's installs when FX_USERCONTENT_DOMAIN is set. Same builder and hostname test as
// lib/shell/headers.ts (buildWorkspaceCsp); headers.test.ts pins both. Built when this file loads, so a change takes effect at the next deploy.
const USERCONTENT_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const usercontentDomain = process.env.FX_USERCONTENT_DOMAIN?.trim().toLowerCase();
const FRAME_SRC = usercontentDomain && USERCONTENT_DOMAIN_RE.test(usercontentDomain) ? `'self' https://*.${usercontentDomain}` : "'self'";
const WORKSPACE_CSP = `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src ${FRAME_SRC}; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; require-trusted-types-for 'script'; trusted-types 'none'; form-action 'self' https://github.com; upgrade-insecure-requests; report-to csp`;

const SHELL_SECURITY_HEADERS = [
  { key: "Content-Security-Policy", value: WORKSPACE_CSP },
  { key: "Reporting-Endpoints", value: 'csp="/api/csp-report"' },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
];

// D#37 WS-D criterion 3: "/s/**" (the content-hashed static prefix) is
// served public, max-age=31536000, immutable, on top of the same
// criterion-13 headers -- see lib/shell/headers.ts's own copy
// (SHELL_STATIC_ASSET_HEADERS) for the full reasoning. Kept as its own
// list, not folded into SHELL_SECURITY_HEADERS, so "/" and "/api/*" never
// inherit a cache header meant only for the hashed prefix.
const SHELL_STATIC_ASSET_HEADERS = [
  ...SHELL_SECURITY_HEADERS,
  { key: "Cache-Control", value: "public, max-age=31536000, immutable" },
];

// D#3 K10: the one same-origin page the shell may frame is a site's preview render. It is served with a response policy of its own
// (sandbox, default-src 'none', no scripts), so the shell's own policy is not added on top of it: its frame-ancestors 'none' would
// refuse the frame. A CSP source cannot carry a path under 'self', so frame-src above is 'self', and this path rule is what keeps
// every other /api/* answer on the shell policy. Every non-CSP header stays on the render.
// Next matches header sources case-insensitively and a source cannot opt out, so this exemption also covers case variants of the
// render path; middleware.ts (renderPathCaseStep) answers those with a 404 that carries the shell policy.
const RENDER_PATH = "v1/sites/[^/]+/preview/render";
const RENDER_FRAME_HEADERS = SHELL_SECURITY_HEADERS.filter((entry) => entry.key !== "Content-Security-Policy");

// PH-4.9 F2 (CWE-1021): the React pages outside "/", "/s/*" and "/api/*" (the machine-link consent page "/link", "/site-kit") were served with no
// framing policy at all. They need Next's own inline runtime, so the shell's script-src 'self' policy would break them; they get the framing and
// sniffing protections without it: a CSP that only forbids framing, plugins, a changed base and a foreign form target, plus X-Frame-Options for
// older browsers. Nothing frames either page (no iframe in the app points at them), so 'none' is exact, not a compromise.
const PAGE_CSP = "frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'";
const PAGE_SECURITY_HEADERS = [
  { key: "Content-Security-Policy", value: PAGE_CSP },
  { key: "X-Frame-Options", value: "DENY" },
  ...SHELL_SECURITY_HEADERS.filter((entry) => entry.key !== "Content-Security-Policy" && entry.key !== "Reporting-Endpoints"),
];
// Every path that has no rule of its own above: not "/", not "/s", "/s/*", "/api", "/api/*", and not Next's own "/_next/*" assets.
const PAGE_SOURCE = "/:path((?!api(?:/|$)|s(?:/|$)|_next(?:/|$)).+)";

// Forge FA-04: the usercontent hosts carry their own policy on every answer, so no rule below may add to it or override it there.
const NOT_USERCONTENT = FRAME_SRC === "'self'" ? {} : { missing: [{ type: "host", value: `[^.]+\\.${usercontentDomain.replaceAll(".", "\\.")}` }] };

// D#6: an unknown FX_DEPLOY_PROFILE fails the build and `next start`. The same rule as parseDeployProfile (packages/features/src/surfaces.ts),
// restated because plain Node loads this file; apps/web/test/machinesProfile.test.ts holds the two together.
const DEPLOY_PROFILE = (process.env.FX_DEPLOY_PROFILE ?? "").trim();
if (DEPLOY_PROFILE !== "" && DEPLOY_PROFILE !== "machines") {
  throw new Error('FX_DEPLOY_PROFILE is set to a value this app does not know. Unset it for the whole product, or set it to "machines". The app does not start with any other value.');
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Pin the tracing root to the monorepo root. Next inferred the wrong
  // workspace root when a worktree and the main checkout both have a
  // pnpm-lock.yaml ("Detected additional lockfiles"), which broke the
  // middleware `NextResponse.rewrite()` under a real `next start`; pinning
  // fixed that. It must be the MONOREPO root, not this app's directory:
  // `next` itself lives in the root node_modules/.pnpm store, and with the
  // root at apps/web the file traces dropped files next-server requires
  // lazily (e.g. next/dist/compiled/source-map), so every Vercel function
  // crashed on its first request. scripts/check-next-trace.mjs (run by
  // scripts/check.sh after the build) fails if that happens again.
  outputFileTracingRoot: path.join(__dirname, "../.."),
  // The interview API reads the template bundle the deploy writes next to this app (interview-bundle.json, named by
  // FX_INTERVIEW_MANIFESTS_FILE) at request time. Output tracing only packs files the code imports, so the bundle is
  // listed for the one function that serves the API: every /api/v1 route is the catch-all handler. A glob that matches
  // no file is not an error, so the public tree, which never has the bundle, builds as before.
  outputFileTracingIncludes: {
    // Next matches these keys as picomatch globs against "/app/api/v1/[...path]", so the brackets are escaped: unescaped,
    // "[...path]" is a character class and the key never matches the route.
    "/api/v1/\\[...path\\]": ["./interview-bundle.json"],
  },
  // Root-level ESLint (flat config) is the lint pass/fail check; keep the
  // Next.js build focused on building.
  eslint: {
    ignoreDuringBuilds: true,
  },
  // @fx/design ships TS/TSX source (no separate build step, like every
  // other workspace package) — Next needs to transpile it itself.
  transpilePackages: ["@fx/design"],
  async headers() {
    return [
      { source: "/", headers: SHELL_SECURITY_HEADERS, ...NOT_USERCONTENT },
      { source: "/s/:path*", headers: SHELL_STATIC_ASSET_HEADERS, ...NOT_USERCONTENT },
      { source: "/api", headers: SHELL_SECURITY_HEADERS, ...NOT_USERCONTENT },
      { source: `/api/:path((?!${RENDER_PATH}$).*)`, headers: SHELL_SECURITY_HEADERS, ...NOT_USERCONTENT },
      { source: "/api/v1/sites/:id/preview/render", headers: RENDER_FRAME_HEADERS, ...NOT_USERCONTENT },
      { source: PAGE_SOURCE, headers: PAGE_SECURITY_HEADERS, ...NOT_USERCONTENT },
    ];
  },
  // D#37 WS-C criterion 5's "reached through rewrites" is implemented in
  // apps/web/middleware.ts (a `NextResponse.rewrite()` step,
  // shellSessionRewriteStep in lib/shell/shell-paths.ts), not here. A
  // `next.config.mjs`-level `rewrites()` rule's `destination` query
  // string does not propagate to `req.nextUrl.searchParams` inside the
  // destination App Router route handler -- confirmed empirically
  // against a real `next start` during this PR's Gate 2 verification
  // (see the PR description): the handler saw an empty search string
  // even though Next correctly dispatched to the right file. Middleware
  // carries the original path in a request HEADER instead (see
  // shell-paths.ts's SHELL_PATH_HEADER comment for the full story,
  // including why a header -- not just "middleware instead of config" --
  // was also necessary).
  webpack: (config) => {
    // Workspace packages write relative imports with an explicit ".js"
    // extension for a ".ts"/".tsx" source file on disk. Two independent
    // cases now rely on this working under webpack:
    //  - @fx/core and @fx/db use NodeNext moduleResolution, where this is
    //    correct by rule (tsc and vitest/esbuild both already resolve it
    //    that way). H06 was the first cross-package import of these into
    //    apps/web, so nothing exercised the gap before now.
    //  - @fx/design uses the same ".js"-for-".ts"/".tsx" convention as
    //    other Bundler-resolution workspace packages (e.g.
    //    packages/sitekit-template); vitest/esbuild already resolve it.
    // Webpack's default resolver has no such rule and fails "Module not
    // found" on any of them, so it needs the same extensionAlias mapping
    // Node's ESM loader and TypeScript already apply.
    config.resolve.extensionAlias = {
      ...config.resolve.extensionAlias,
      ".js": [".ts", ".tsx", ".js"],
    };
    return config;
  },
};

// D#2 H14c-3b: the Workflow SDK's builder compiles the `"use workflow"` / `"use step"`
// directives in apps/web/workflows. `withWorkflow` returns an async (phase, ctx) function,
// which would hide `headers` from apps/web/test/headers.test.ts, so `headers` is re-attached
// to the exported function and the wrap leaves headers() itself untouched.
export default Object.assign((phase, ctx) => withWorkflow(nextConfig)(phase, ctx), {
  headers: nextConfig.headers,
  outputFileTracingIncludes: nextConfig.outputFileTracingIncludes,
});
