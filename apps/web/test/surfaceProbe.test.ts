import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ROUTES } from "@fx/api/src/routes/index.js";
import { surfaceOfOperation } from "@fx/api/src/routeSurfaces";
import { classifyWebRoute } from "@fx/features/src/surfaceClassification";
import { SURFACE_KEYS } from "@fx/features/src/surfaces";
import { CLOUD_ROUTE_SURFACES, WEB_ROUTE_SURFACES, surfaceOfRoute } from "../lib/surfaces/routeSurfaces";

/**
 * D#893 PR-12, the `apps/web` half: the probe is generated from the allowlist, so a cloud-only route file cannot exist without being probed.
 *
 * The behaviour of each gated file (404 `surface_off` engine-only, not refused all-on) is held by the suites that own its family:
 * `runnerSurfaceInventory.test.ts` (runner and runners), `cloudRouteSurfaceInventory.test.ts` (partner branding, the site kit page, the dispatcher-gated session
 * routes), `cronSurfaceGate.test.ts` (the gated crons skip their tick). Those suites each cover only the families they map. This file closes the seam between them: it walks EVERY
 * line of `ROUTES.allowlist`, asks the catalogue (`classifyWebRoute`) what the line is, and fails when a cloud-only line has no gate.
 * The `/api/v1` operations themselves are probed through the real dispatcher in `packages/api/test/surfaceProbe.test.ts`.
 */
const API = path.join(__dirname, "..", "app", "api");
const allowlist = readFileSync(path.join(API, "ROUTES.allowlist"), "utf8").split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
const isCloud = (s: string | undefined): boolean => s !== undefined && s !== "engine" && s !== "always";

/**
 * Cloud-only route files that are not gated by a path map yet, each with the reason. A line leaves this list when its gate lands; a line that is gated but still listed
 * fails below, so the list can only shrink.
 */
const KNOWN_UNGATED: Readonly<Record<string, string>> = {
  "gh-proxy/[...path]/route.ts": "closed by its own auth, not by a path gate: credentials are required, it answers 503 when it is not configured in production, and the sandbox path is refused with a 403 for an account with `pipeline` off (`gateRunResolverBySurface`); tickets are signed only for leased `runner_verified` runs, which a pipeline-off account cannot claim because the claim hands out only `runner_local` survey runs",
};

/** The statement that wraps the proxy's sandbox run resolver in the surface gate. Whitespace is ignored so a reformat does not trip the check. */
const hasGhProxyGate = (source: string): boolean => source.replace(/\s+/g, "").includes("built.resolveSandboxRun=gateRunResolverBySurface(");

describe("every cloud-only line of the route allowlist is gated", () => {
  it("the gh-proxy exception holds only while its route wraps the sandbox run resolver in the surface gate, and the check fails without it", () => {
    const source = readFileSync(path.join(API, "gh-proxy", "[...path]", "route.ts"), "utf8");
    expect(hasGhProxyGate(source)).toBe(true);
    expect(hasGhProxyGate(source.replace("gateRunResolverBySurface(", "("))).toBe(false);
    expect(hasGhProxyGate(source.replace(/built\.resolveSandboxRun\s*=\s*gateRunResolverBySurface\(/, "built.resolveSandboxRun = ("))).toBe(false);
  });

  it("reads the whole allowlist (a guard against an emptied list)", () => {
    expect(allowlist.length).toBeGreaterThan(100);
    expect(new Set(allowlist).size).toBe(allowlist.length);
  });

  it("classifies every line: a line the catalogue does not know is a failure, never a default", () => {
    expect(allowlist.filter((entry) => classifyWebRoute(entry) === undefined)).toEqual([]);
  });

  it("a cloud-only line is in a path map on the catalogue's surface, or is on the named exception list", () => {
    const bad: string[] = [];
    for (const entry of allowlist) {
      const rule = classifyWebRoute(entry)!;
      if (rule.neverGate === true || rule.gate === "content" || !isCloud(rule.surface)) continue;
      if (Object.hasOwn(KNOWN_UNGATED, entry)) continue;
      if (surfaceOfRoute(entry) !== rule.surface) bad.push(`${entry}: catalogue ${rule.surface}, map ${String(surfaceOfRoute(entry))}`);
    }
    expect(bad).toEqual([]);
  });

  it("an exception that is gated after all, or no longer exists, is removed from the list", () => {
    for (const entry of Object.keys(KNOWN_UNGATED)) {
      expect(allowlist, entry).toContain(entry);
      expect(surfaceOfRoute(entry), entry).toBeUndefined();
      expect(isCloud(classifyWebRoute(entry)?.surface), entry).toBe(true);
    }
  });

  it("the two path maps never both claim a line, and neither claims a line that is not on the allowlist", () => {
    for (const entry of Object.keys(CLOUD_ROUTE_SURFACES)) expect(Object.hasOwn(WEB_ROUTE_SURFACES, entry), entry).toBe(false);
    for (const entry of [...Object.keys(CLOUD_ROUTE_SURFACES), ...Object.keys(WEB_ROUTE_SURFACES)]) expect(allowlist, entry).toContain(entry);
  });

  it("every gated entry names a catalogue surface, and the cloud-only set is the size the suites above probe", () => {
    const keys = new Set<string>(SURFACE_KEYS);
    const gated = [...Object.entries(WEB_ROUTE_SURFACES), ...Object.entries(CLOUD_ROUTE_SURFACES)].filter(([, s]) => isCloud(s));
    for (const [entry, surface] of gated) expect(keys.has(surface), entry).toBe(true);
    // 18 runner, runners and memory-restore routes (runnerSurfaceInventory; the seventeenth is runner/memory-sync, the eighteenth the session route v1/memory/repos/[id]/restore), plus the partner branding route, the three dispatcher-gated session routes, the app ticket route and seven gated crons (cloudRouteSurfaceInventory).
    expect(gated.length).toBe(18 + 1 + 4 + 7);
  });

  it("the `/api/v1` dispatcher line of the allowlist is content-gated, and every operation behind it has a surface of its own", () => {
    expect(classifyWebRoute("v1/[...path]/route.ts")).toMatchObject({ surface: "always", gate: "content" });
    expect(ROUTES.filter((r) => surfaceOfOperation(r.operationId) === undefined).map((r) => r.operationId)).toEqual([]);
  });
});
