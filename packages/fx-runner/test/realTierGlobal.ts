import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { GlobalSetupContext } from "vitest/node";
import { failure, formatSummary, summarize, type SkipRecord } from "./helpers/realTier.js";

declare module "vitest" {
  interface ProvidedContext {
    fxRealTierDir: string;
  }
}

/**
 * Run half of the skip record (see helpers/realTier.ts). Hands the workers a directory, and once every file is done merges what they wrote, prints
 * `REAL-TIER SKIPPED: <n> tests (<reasons>)`, writes the JSON (`FX_REAL_TIER_REPORT`, default `node_modules/.cache/fx-real-tier-skips.json` in this
 * package) and, with `FX_REQUIRE_REAL_TIER=1`, prints it and sets the exit code to 1 (it does not throw, so globalSetup.ts's temp-leak teardown still runs). Reads the environment only (scripts/check-globalsetup-env.sh).
 * Not covered: a run that is killed before teardown prints nothing; a test that returns early on a probe instead of skipping is not a skip.
 */
export default function setup({ provide }: GlobalSetupContext): () => void {
  const dir = mkdtempSync(path.join(tmpdir(), "fxrt-"));
  provide("fxRealTierDir", dir);
  return () => {
    const records: SkipRecord[] = [];
    try {
      for (const name of readdirSync(dir)) records.push(JSON.parse(readFileSync(path.join(dir, name), "utf8")) as SkipRecord);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const summary = summarize(records);
    const report = process.env["FX_REAL_TIER_REPORT"] ?? path.resolve(import.meta.dirname, "../node_modules/.cache/fx-real-tier-skips.json");
    mkdirSync(path.dirname(report), { recursive: true });
    writeFileSync(report, `${JSON.stringify(summary, null, 2)}\n`);
    const error = failure(summary);
    // Not thrown: vitest tears the global setups down in reverse order and stops at the first throw, and this one runs BEFORE globalSetup.ts's, so a throw here would skip
    // its temp-leak guard and leave the run's temp root behind (and vite's own temp directory, which vitest removes only when nothing threw). vitest never resets the exit code to 0.
    if (error) {
      console.error(error.message);
      process.exitCode = 1;
      return;
    }
    console.warn(formatSummary(summary));
  };
}
