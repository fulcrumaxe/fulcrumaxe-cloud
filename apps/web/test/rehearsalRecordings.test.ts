/**
 * A rehearsal recording holds what a model answered. One the scan hit is kept on the recorder's computer (marked "not for publishing") and replays there; this
 * check refuses it, or any recording with a hit, inside the repository.
 */
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadRecording, recordingsToRefuse, replay, saveRecording, type Recording } from "./rehearsal/recording";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

describe("rehearsal recordings", () => {
  it("none that must not be published lies in this repository", () => {
    expect(recordingsToRefuse(REPO_ROOT)).toEqual([]);
  });

  it("saves and replays a step that names a temporary path, and refuses the same file inside a repository", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "fx-recordings-"));
    try {
      // Put together here, so that no scan of this repository takes the test for a recording.
      const answer = `wrote ${["", "tmp", "x", "notes"].join("/")}`;
      const recording: Recording = {
        item: { title: "t", body: "b" },
        steps: [{ role: "executor", round: 1, promptHash: "", exit: "answer", answer, patch: "", model: "m", cli: "none", ms: 0, turns: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      };
      const kept = path.join(dir, "private", "r.json");
      const hit = "a temporary folder path in the answer of executor, round 1";
      expect(saveRecording(kept, recording)).toEqual([hit]);
      const said: string[] = [];
      const play = replay(loadRecording(kept), (line) => said.push(line));
      const step = await play({ role: "executor", round: 1, prompt: "p", argv: [], checkout: "0".repeat(40) } as unknown as Parameters<typeof play>[0]);
      expect(step.answer).toBe(answer);
      expect(said).toEqual([`replay: this recording: not for publishing: ${hit}`]);

      const repo = path.join(dir, "repo");
      mkdirSync(path.join(repo, "docs"), { recursive: true });
      expect(recordingsToRefuse(repo)).toEqual([]);
      copyFileSync(kept, path.join(repo, "docs", "r.json"));
      expect(recordingsToRefuse(repo)).toEqual([`docs/r.json: ${hit}`]);

      // Under another ending, and wrapped: the field inside the file is what marks it.
      rmSync(path.join(repo, "docs", "r.json"));
      const saved = readFileSync(kept, "utf8");
      const disguised = { "a.txt": saved, "b.JSON": saved, "c.json.tmp": saved.slice(0, -20), "d.jsonl": `${JSON.stringify(JSON.parse(saved))}\n{}\n`, "e.md": `# Run\n\n${saved}`, "f.json": JSON.stringify({ wrapped: saved }) };
      for (const [file, text] of Object.entries(disguised)) writeFileSync(path.join(repo, "docs", file), text);
      expect(recordingsToRefuse(repo).map((line) => line.split(":")[0]).sort()).toEqual(Object.keys(disguised).map((file) => `docs/${file}`).sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
