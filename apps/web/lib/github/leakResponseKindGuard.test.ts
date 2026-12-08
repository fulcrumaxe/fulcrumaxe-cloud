import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { listSourcePaths } from "../../../../packages/test-guard/src/sourceFiles.js";

/**
 * D#845 TR-10: the `leak_response` installation-client kind holds pull_requests write on a customer's public repository, so exactly one place may open it: the leak detector's host actions
 * (dismiss a bot approval, disable auto-merge the bot armed). A later caller that names the kind fails here.
 */
const ROOT = path.join(__dirname, "..", "..", "..", "..");
const SKIP_DIRS = new Set(["node_modules", ".next", "dist", "build", "coverage", ".turbo", "test", "tests", "__tests__"]);
const SOURCE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const TEST_FILE = /\.(?:test|spec)\.[a-z]+$/;
const sources = () => listSourcePaths(ROOT, ["apps", "packages"], SKIP_DIRS).filter((f) => SOURCE.test(f) && !TEST_FILE.test(path.basename(f)));
const rel = (f: string) => path.relative(ROOT, f).split(path.sep).join("/");

describe("the leak_response installation-client kind", () => {
  it("is defined in the client and opened only by the leak detector's host actions", () => {
    const named = sources().filter((f) => /\bleak_response\b/.test(readFileSync(f, "utf8"))).map(rel).sort();
    expect(named).toEqual(["apps/web/lib/github/leakDetectorDeps.ts", "packages/github/src/installationHttp.ts"]);
    const opens = sources().filter((f) => /\bopen\(\s*["']leak_response["']/.test(readFileSync(f, "utf8"))).map(rel);
    expect(opens).toEqual(["apps/web/lib/github/leakDetectorDeps.ts"]);
  });
});
