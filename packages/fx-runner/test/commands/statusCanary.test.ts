import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { statusCommand } from "../../src/commands/status.js";
import { saveRegistration } from "../../src/config.js";
import type { CommandContext } from "../../src/context.js";
import { generateRunnerKey, saveRunnerKey } from "../../src/keys.js";

let root: string;
let stateDir: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "b02x-status-"));
  stateDir = path.join(root, "state");
  const key = generateRunnerKey();
  saveRunnerKey(stateDir, key);
  saveRegistration(stateDir, { version: 1, cloud_origin: "https://cloud.example.test", runner_id: randomUUID(), account_id: randomUUID(), credential_mode: "subscription", jkt: key.jkt, registered_at: "2026-12-08T09:00:00.000Z" });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function status(): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const ctx: CommandContext = { stateDir, out: (l) => lines.push(l), err: (l) => lines.push(l), now: () => new Date("2026-12-08T10:00:30.000Z"), fetchFn: fetch };
  return { code: await statusCommand(ctx), out: lines.join("\n") };
}

describe("status and the instruction-file check (D#587 b02x)", () => {
  const write = (state: Record<string, unknown>): void => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(path.join(stateDir, "instruction-canary.json"), JSON.stringify({ binary_path: "/bin/claude", binary_version: "2.1.295", argv: "k", checked_at: "2026-12-08T10:00:00.000Z", ...state }));
  };

  it("an inconclusive block says claims are paused and when the next re-check is", async () => {
    write({ status: "blocked", reason: "instruction_canary_inconclusive", next_check_at: "2026-12-08T10:01:00.000Z" });
    const result = await status();
    expect(result.code).toBe(1);
    expect(result.out).toContain("claims are paused");
    expect(result.out).toContain("Next re-check:   2026-12-08T10:01:00.000Z");
    expect(result.out).not.toContain("restart fx-runner");
  });

  it("a real finding says paused and has no re-check line", async () => {
    write({ status: "blocked", reason: "instruction_file_loaded" });
    const result = await status();
    expect(result.out).toContain("BLOCKED (instruction_file_loaded); claims are paused");
    expect(result.out).not.toContain("Next re-check");
  });
});
