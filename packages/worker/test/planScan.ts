import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../../../scripts/lib/plan-data-scan.py", import.meta.url));

/** The platform's plan-data scan is not part of every checkout of this repository; a test that runs it is skipped where it is absent. */
export const hasPlanScan = existsSync(SCRIPT);

/** The scan's exit status over `text`, against a fixture plan holding one figure: 0 passes, 1 refuses. */
export function planScanStatus(text: string, figure: number): number | null {
  const dir = mkdtempSync(join(tmpdir(), "fx-plan-scan-"));
  try {
    writeFileSync(join(dir, "plan.json"), JSON.stringify({ pricing: { example: { outputUsd: figure } } }));
    writeFileSync(join(dir, "allow.txt"), "");
    writeFileSync(join(dir, "text.txt"), text);
    return spawnSync("python3", [SCRIPT, "--plan", join(dir, "plan.json"), "--allow", join(dir, "allow.txt"), "--text", `prompt=${join(dir, "text.txt")}`], { encoding: "utf8" }).status;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
