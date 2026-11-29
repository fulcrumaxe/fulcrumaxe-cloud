import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { listSourcePaths } from "../../../../packages/test-guard/src/sourceFiles.js";

/**
 * D#291 PI-6b: the `repo_signals` installation-client kind reads file contents of a customer repository, so exactly one place may open it: the interview route wiring, which hands it to
 * `signalsCtx` (the only caller that sends the reads `signalPath` names). A later caller that names the kind fails here.
 */
const ROOT = path.join(__dirname, "..", "..", "..", "..");
const SKIP_DIRS = new Set(["node_modules", ".next", "dist", "build", "coverage", ".turbo", "test", "tests", "__tests__"]);
const SOURCE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const TEST_FILE = /\.(?:test|spec)\.[a-z]+$/;
const sources = () => listSourcePaths(ROOT, ["apps", "packages"], SKIP_DIRS).filter((f) => SOURCE.test(f) && !TEST_FILE.test(path.basename(f)));
const rel = (f: string) => path.relative(ROOT, f).split(path.sep).join("/");

describe("the repo_signals installation-client kind", () => {
  it("is defined in the client, named in the reader's comment, and opened only by the interview route wiring", () => {
    const named = sources().filter((f) => /\brepo_signals\b/.test(readFileSync(f, "utf8"))).map(rel).sort();
    expect(named).toEqual(["apps/web/app/api/v1/[...path]/route.ts", "packages/api/src/github/signalReader.ts", "packages/github/src/installationHttp.ts"]);
    const opens = sources().filter((f) => /\bopenInstallationHttp\(\s*["']repo_signals["']/.test(readFileSync(f, "utf8"))).map(rel);
    expect(opens).toEqual(["apps/web/app/api/v1/[...path]/route.ts"]);
  });
});
