import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * D#845 ON-4a: GET /install.sh in the web app. The route's behaviour (verification, caching, every refusal) is tested with the verifier in
 * packages/release-verify; this file pins what is specific to the app: the route file's exact shape and what production serves.
 */
const source = readFileSync(path.join(__dirname, "..", "app", "install.sh", "route.ts"), "utf8");

describe("apps/web/app/install.sh/route.ts", () => {
  it("is the factory with no argument, on the Node runtime, never prerendered", () => {
    expect(source).toContain("export const GET = createInstallScriptRoute();");
    expect(source).toContain('export const runtime = "nodejs";');
    expect(source).toContain('export const dynamic = "force-dynamic";');
    expect(source.match(/createInstallScriptRoute\(/g)).toHaveLength(1);
  });

  it("takes the factory from the neutral verifier package and never from the local runner", () => {
    expect(source).toContain('from "@fulcrumaxe/release-verify/installRoute"');
    expect(source).not.toMatch(/fx-runner/);
  });

  it("is built on the production build, which now has its release addresses, so it never answers not_configured", async () => {
    // not called here: with both addresses set the route would reach the network, and no test reaches the real release host
    const { TUF_BUILD } = await import("@fulcrumaxe/release-verify/buildConfig");
    const { tufConfigured } = await import("@fulcrumaxe/release-verify/tuf");
    expect(tufConfigured(TUF_BUILD)).toBe(true);
    for (const url of [TUF_BUILD.metadataBaseUrl, TUF_BUILD.targetBaseUrl]) {
      expect(url).toMatch(/^https:\/\/[a-z.]+\/[^/]+\/[^/]+\/releases\/download\/(?:[^/]+\/)?$/);
    }
  });
});
