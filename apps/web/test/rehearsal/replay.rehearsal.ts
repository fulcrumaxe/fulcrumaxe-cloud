/** The recording file itself: what a replay gives back, where it stops, and what is never saved. */
import os from "node:os";
import path from "node:path";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { endingDiffers, endingOf, findings, loadRecording, promptHash, replay, saveRecording, secretHits,type Recording, type Step } from "./recording";
import { createSandboxSdk } from "./sandbox";

const step = (over: Partial<Step> & Pick<Step, "role" | "answer">): Step => ({
  round: 1, promptHash: "", exit: "answer", patch: "", model: "hand-written", cli: "none", ms: 0, turns: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ...over,
});
const recording = (steps: Step[]): Recording => ({ item: { title: "Memory page", body: "Show when the list was last loaded." }, steps });
const ask = (role: string, round = 1, prompt = "p") => ({ role, round, prompt, argv: [], checkout: "0".repeat(40), repo: "" });

describe("a recording", () => {
  it("says how it ended, by role and without the values of one run, and prints both endings when a replay ends differently", () => {
    const out = (done: boolean, line: string, runs: string[]) => ({ done, lines: [line], state: { items: [{ runs }] } });
    const stopped = endingOf(out(false, "ITEM-A: review_passed | recorded: max_fix_rounds (2026-01-02)", ["executor:succeeded:done", "code-reviewer:succeeded:needs-fix", "executor:succeeded:done", "code-reviewer:succeeded:needs-fix"]));
    expect(stopped).toEqual({ merged: false, items: ["ITEM-A: review_passed | recorded: max_fix_rounds (<date>)"], runs: { "code-reviewer": ["succeeded:needs-fix", "succeeded:needs-fix"], executor: ["succeeded:done", "succeeded:done"] } });
    const other = endingOf(out(true, "ITEM-A: merged", ["code-reviewer:succeeded:pass"]));
    expect(endingDiffers(stopped, stopped)).toBeUndefined();
    expect(endingDiffers(undefined, other)).toBeUndefined();
    const message = endingDiffers(stopped, other)!;
    for (const part of ["recorded:\n  stopped without merging", "code-reviewer: succeeded:needs-fix, succeeded:needs-fix", "replayed:\n  merged", "code-reviewer: succeeded:pass"]) expect(message).toContain(part);
    // A recording that does not say how it ended should merge; where it does not, the message says where the run ended.
    expect(endingDiffers(undefined, stopped)).toContain("max_fix_rounds");
  });

  it("plays a step by role and round, says what the recording does not show, and stops at a changed prompt", async () => {
    const said: string[] = [];
    const held = recording([step({ role: "code-reviewer", answer: "first", promptHash: promptHash("p") }), step({ role: "code-reviewer", round: 2, answer: "second", promptHash: promptHash("p") })]);
    const play = replay({ ...held, notes: ["CI not really run"] }, (line) => said.push(line));
    expect((await play(ask("code-reviewer"))).answer).toBe("first");
    await expect(play(ask("code-reviewer", 2, "another p"))).rejects.toThrow("the prompt for code-reviewer, round 2 differs from the recorded one");
    expect(said).toEqual(["replay: this recording: CI not really run"]);
  });

  it("hashes a prompt without the values that differ between two runs of the same task", () => {
    const prompt = (id: string, sha: string, at: string, owner: string, task: string) => `${owner}/widgets run ${id} builds on ${sha.repeat(40)}, commit: ${sha.repeat(12)}, untrusted-${sha.repeat(24)}, until ${at}: ${task}`;
    const one = prompt("f15a9fac-e10e-4943-910b-568054f32bd6", "a", "2027-01-01T06:12:17.869Z", "acme0", "add a button");
    expect(promptHash(prompt("0c9d1a7e-0000-4000-8000-000000000001", "b", "2027-02-02T00:00:00Z", "acme12", "add a button"))).toBe(promptHash(one));
    expect(promptHash(one.replace("button", "link"))).not.toBe(promptHash(one));
  });

  it("stops at a step it does not hold, naming it, and at one that hit a limit", async () => {
    const play = replay(recording([step({ role: "executor", answer: "cut off", exit: "limit" })]));
    await expect(play(ask("code-reviewer", 2))).rejects.toThrow("no recorded step for code-reviewer, round 2: the recording holds executor, round 1");
    await expect(play(ask("executor"))).rejects.toThrow('ended as "limit", not as an answer');
  });

  it("finds keys, database passwords and temporary paths, in the model and version fields too", () => {
    // Put together here, so that no scanner of this repository takes a test line for a real one.
    const invented = "a1".repeat(12);
    const found = (over: Partial<Step>) => findings(recording([step({ role: "executor", answer: "done", ...over })])).map((f) => f.split(" in ")[0]);
    for (const key of [`sk_${"live"}_${invented}`, `rk_${"live"}_${invented}`, `whsec_${invented}`]) expect(found({ answer: key })).toEqual(["a payment key"]);
    expect(found({ model: `AKIA${"A1".repeat(8)}` })).toEqual(["a cloud access key"]);
    expect(found({ cli: ["", "tmp", "x", "claude"].join("/") })).toEqual(["a temporary folder path"]);
    expect(found({ answer: `${"postgres"}://app:${invented}@db.example.test/x` })).toEqual(["a database address with a password"]);
    expect(found({ answer: "postgres://db.example.test/x and docs/tmp/notes.md" })).toEqual([]);
  });

  it("is not loaded with a base that is anything but a commit id", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "fx-recording-"));
    const file = path.join(dir, "r.json");
    for (const base of ["--upload-pack=touch marker", "main", "a".repeat(39)]) {
      writeFileSync(file, JSON.stringify({ ...recording([]), base }));
      expect(() => loadRecording(file)).toThrow("not a full 40-digit commit id");
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("is saved with a home path or a token in it, marked not for publishing with where and not what", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "fx-recording-"));
    const file = path.join(dir, "r.json");
    const token = `ghp_${"a1".repeat(12)}`;
    const bad = recording([step({ role: "executor", answer: `wrote /home/somebody/x`, patch: `diff --git a/x b/x\n+const t = "${token}";\n` })]);
    const hits = ["a home directory path in the answer of executor, round 1", "an access token in the change of executor, round 1"];
    expect(saveRecording(file, bad)).toEqual(hits);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(loadRecording(file).notForPublishing).toEqual(hits);
    expect(secretHits(hits)).toEqual([hits[1]]);
    const good = recording([step({ role: "executor", answer: "done" })]);
    expect(saveRecording(file, good)).toEqual([]);
    expect(loadRecording(file)).toEqual(good);
    expect(good.notForPublishing).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("the fake sandbox", () => {
  // The product gives a start three minutes, and a recorded step takes longer: the command has to count as started while the agent is still at work.
  it("answers the agent command at once, and gives its answer whenever the agent is done", async () => {
    vi.useFakeTimers();
    try {
      const agent = () => new Promise<string>((done) => setTimeout(() => done("done late"), 10 * 60_000));
      const sdk = createSandboxSdk({ agent, publish: async () => "", checkoutHead: () => "" }, []);
      const box = await sdk.create({ name: "executor-1" } as never);
      const command = await box.runCommand({ cmd: "sh", args: ["-c", "x", "fx-agent", "/fx/prompt", "--", "claude"], detached: true } as never);
      let out = "";
      const read = (async () => {
        for await (const line of command.logs()) out += line.data;
      })();
      await vi.advanceTimersByTimeAsync(9 * 60_000);
      expect(out).toBe("");
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      await read;
      expect(out).toContain("done late");
    } finally {
      vi.useRealTimers();
    }
  });
});
