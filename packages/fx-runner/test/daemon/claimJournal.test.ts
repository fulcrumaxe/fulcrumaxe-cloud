import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LAST_CLAIM_FILE, SUMMARY_EVERY_MS, createClaimJournal, lastClaimLines, readLastClaim } from "../../src/daemon/claimJournal.js";
import type { PollEvent } from "../../src/daemon/pollLoop.js";

const uid = process.getuid?.() ?? 0;
let dir: string;
let now: number;
let lines: string[];
beforeEach(() => {
  dir = path.join(mkdtempSync(path.join(tmpdir(), "fxr-claimjournal-")), "state");
  mkdirSync(dir, { mode: 0o700 });
  now = Date.parse("2026-12-09T12:00:00.000Z");
  lines = [];
});
afterEach(() => rmSync(path.dirname(dir), { recursive: true, force: true }));

const journal = () => createClaimJournal({ stateDir: dir, uid, now: () => now, say: (l) => lines.push(l) });
const idle: PollEvent = { event: "idle", waitSeconds: 30 };

describe("claim journal lines", () => {
  it("says a wake, then the claim that follows it, naming the source", () => {
    const j = journal();
    j.note({ event: "wake_claim", reason: "epoch" });
    j.note(idle);
    expect(lines).toEqual(["wake received (epoch); claiming", "claim attempt after wake (epoch): none"]);
  });

  it("says a claimed job with its role/kind and run id, every time", () => {
    const j = journal();
    j.note({ event: "claimed", runId: "run-1", jobKind: "builder/build" });
    j.note({ event: "claimed", runId: "run-2", jobKind: "reviewer/review" });
    expect(lines).toEqual(["claim attempt: claimed builder/build run-1", "claim attempt: claimed reviewer/review run-2"]);
  });

  it("says refusals and errors with their codes", () => {
    const j = journal();
    j.note({ event: "refused", runId: "run-3", reason: "class_full" });
    j.note({ event: "error", status: 503, code: "upstream_down", waitSeconds: 5 });
    j.note({ event: "error", status: 500, code: "Has Spaces And Text", waitSeconds: 5 });
    j.note({ event: "sandbox_unavailable", reason: "bwrap_missing" as never, waitSeconds: 60 });
    expect(lines).toEqual(["claim attempt: refused class_full run-3", "claim attempt: error upstream_down", "claim attempt: error other", "claim attempt: refused bwrap_missing"]);
  });

  it("collapses identical none answers into one line, then a count each summary period, and closes the run when the answer changes", () => {
    const j = journal();
    for (let i = 0; i < 65; i += 1) {
      now += 10_000;
      j.note(idle);
    }
    const perPeriod = SUMMARY_EVERY_MS / 10_000;
    expect(lines).toEqual(["claim attempt: none", `claim: none (${perPeriod} identical answers in the last 10 min)`]);
    now += 10_000;
    j.note({ event: "error", status: 502, waitSeconds: 5 });
    expect(lines.at(-2)).toBe("claim: 4 identical answers before this");
    expect(lines.at(-1)).toBe("claim attempt: error http_502");
  });

  it("ignores events that are not claim answers", () => {
    const j = journal();
    j.note({ event: "job_error" });
    j.note({ event: "wake_fallback" });
    j.note({ event: "held", light: null, heavy: null });
    expect(lines).toEqual([]);
  });

  it("writes only the closed fields to the line and the file, never a prompt, token or payload", () => {
    const j = journal();
    j.note({ event: "claimed", runId: "run-9", jobKind: "builder/build" });
    const file = readFileSync(path.join(dir, LAST_CLAIM_FILE), "utf8");
    expect(Object.keys(JSON.parse(file).claim).sort()).toEqual(["at", "jobKind", "result", "runId"]);
    expect(lines.join("\n") + file).not.toMatch(/token|prompt|payload|secret/i);
  });
});

describe("last-claim record", () => {
  it("is written at 0600 on a change, read back, and rewritten for an unchanged answer no more than once a minute", () => {
    const j = journal();
    j.note({ event: "wake_claim", reason: "due" });
    j.note({ event: "claimed", runId: "run-1", jobKind: "builder/build" });
    const file = path.join(dir, LAST_CLAIM_FILE);
    expect(lstatSync(file).mode & 0o777).toBe(0o600);
    expect(readLastClaim(dir, uid)).toEqual({ version: 1, wake: { at: "2026-12-09T12:00:00.000Z", source: "due" }, claim: { at: "2026-12-09T12:00:00.000Z", result: "claimed", jobKind: "builder/build", runId: "run-1" } });
    j.note(idle);
    now += 30_000;
    j.note(idle);
    expect(readLastClaim(dir, uid)?.claim?.result).toBe("none");
    expect(readLastClaim(dir, uid)?.claim?.at).toBe("2026-12-09T12:00:00.000Z"); // 30 s after the change: not rewritten
    now += 31_000;
    j.note(idle);
    expect(readLastClaim(dir, uid)?.claim).toEqual({ at: "2026-12-09T12:01:01.000Z", result: "none" });
  });

  it("is not written through a link, and a write that fails does not throw", () => {
    const target = path.join(dir, "elsewhere");
    writeFileSync(target, "keep");
    symlinkSync(target, path.join(dir, LAST_CLAIM_FILE));
    const j = journal();
    expect(() => j.note(idle)).not.toThrow();
    expect(readFileSync(target, "utf8")).toBe("keep");
    expect(readLastClaim(dir, uid)).toBeUndefined();
  });

  it("reads nothing from a damaged file, and keeps only well-shaped fields of a foreign one", () => {
    const file = path.join(dir, LAST_CLAIM_FILE);
    writeFileSync(file, "not json", { mode: 0o600 });
    expect(readLastClaim(dir, uid)).toBeUndefined();
    writeFileSync(file, JSON.stringify({ version: 1, claim: { at: "2026-12-09T12:00:00Z", result: "claimed", runId: "x y; rm -rf", code: "BAD CODE" }, wake: { at: "nope", source: "epoch" } }), { mode: 0o600 });
    expect(readLastClaim(dir, uid)).toEqual({ version: 1, claim: { at: "2026-12-09T12:00:00Z", result: "claimed" } });
  });

  it("formats the doctor lines, with a plain answer when nothing is recorded", () => {
    expect(lastClaimLines(undefined)).toEqual({ wake: "none recorded", claim: "none recorded" });
    expect(lastClaimLines({ version: 1, wake: { at: "T1", source: "epoch" }, claim: { at: "T2", result: "refused", code: "class_full", runId: "run-3" } })).toEqual({ wake: "epoch at T1", claim: "refused class_full run-3 at T2" });
  });
});
