import { describe, expect, it } from "vitest";
import { MAX_ANNOTATION_MESSAGE, MAX_ANNOTATIONS, MAX_ANNOTATIONS_TOTAL, failedTestKey, readFailedAnnotations } from "../src/review/checkAnnotations.js";

const SHA = "a".repeat(40);
const AT = { owner: "acme", name: "widgets", headSha: SHA, prNumber: 7 };
const run = (id: number, over: Record<string, unknown> = {}) => ({ id, name: `shard ${id}`, head_sha: SHA, status: "completed", conclusion: "failure", output: { annotations_count: 3 }, ...over });
const note = (message: string, over: Record<string, unknown> = {}) => ({ annotation_level: "failure", path: "e2e/memory.spec.ts", start_line: 618, title: "", message, ...over });

function reads(runs: unknown[], annotations: Record<number, unknown[]>, files: string[] | null = []) {
  const paths: string[] = [];
  return {
    paths,
    async request(req: { path: string }) {
      paths.push(req.path);
      if (req.path.endsWith(`/commits/${SHA}/check-runs`)) return { status: 200, body: { check_runs: runs } };
      if (req.path.endsWith("/pulls/7/files")) return files === null ? { status: 403, body: null } : { status: 200, body: files.map((filename) => ({ filename })) };
      return { status: 200, body: annotations[Number(req.path.split("/").at(-2))] ?? [] };
    },
  };
}

describe("item 525: what the failed checks said", () => {
  it("gives each failure once across screen sizes and retries, changed files first, without the runner's empty words", async () => {
    const http = reads(
      [run(1), run(2), run(3, { conclusion: "success" }), run(4, { head_sha: "b".repeat(40) }), run(5, { output: { annotations_count: 0 } })],
      {
        1: [note("Process completed with exit code 1.", { path: ".github" }), note("a warning", { annotation_level: "warning" }), note("other file", { path: "test/x.test.ts", title: "x" }), note("TypeError: received is not iterable", { title: "[desktop] › memory.spec.ts:600 › lists" })],
        2: [note("TypeError: received is not iterable", { title: "[phone] › memory.spec.ts:600 › lists" }), note("TimeoutError: locator.click: Retry", { start_line: 639, title: "[phone] › memory.spec.ts:630 › retries" })],
      },
      ["e2e/memory.spec.ts"],
    );
    const out = await readFailedAnnotations(http, AT);
    expect(out).toEqual([
      "check: shard 1\nat: e2e/memory.spec.ts:618\ntest: memory.spec.ts:600 › lists\nTypeError: received is not iterable",
      "check: shard 2\nat: e2e/memory.spec.ts:639\ntest: memory.spec.ts:630 › retries\nTimeoutError: locator.click: Retry",
      "check: shard 1\nat: test/x.test.ts:618\ntest: x\nother file",
    ]);
    expect(http.paths.filter((p) => p.includes("/check-runs/")).map((p) => p.split("/").at(-2))).toEqual(["1", "2"]);
  });

  it("drops the bare time-limit line beside what the test was doing, and Playwright's ruled title line", async () => {
    const head = "  1) [phone] › m.spec.ts:9:1 › tries again ─────────\n\n";
    const out = await readFailedAnnotations(
      reads([run(1)], { 1: [note(`${head}    Test timeout of 4000ms exceeded.`, { start_line: undefined, title: "t" }), note(`${head}    Error: locator.click: Test timeout of 4000ms exceeded.\n    waiting for Retry`, { title: "t" })] }),
      AT,
    );
    expect(out).toEqual(["check: shard 1\nat: e2e/memory.spec.ts:618\ntest: t\nError: locator.click: Test timeout of 4000ms exceeded.\n    waiting for Retry"]);
  });

  it("takes a title line too long to be ruled out, and keeps a numbered line that is no title", async () => {
    // As Playwright's github reporter (1.63.0) wrote them for a test with this title: the first attempt has no empty line under it, the retry has one.
    const title = "  1) [desktop] › memory.spec.mjs:3:1 › a title that is long enough to fill the whole line, so that Playwright draws no rule after it at all ";
    const first = `${title}\n    Test timeout of 500ms exceeded.`;
    const retry = `${title}\n\n    Retry #1 ───────────────────────────────────────────────────────────────────────────────────────\n    Test timeout of 500ms exceeded.`;
    const own = "1) [step one] failed\n\nbecause of this";
    for (const message of [first, retry]) {
      const out = await readFailedAnnotations(reads([run(1)], { 1: [note(message, { title: "t" })] }), AT);
      expect(out).toEqual(["check: shard 1\nat: e2e/memory.spec.ts:618\ntest: t\nTest timeout of 500ms exceeded."]);
    }
    // Both are the bare time limit, so the entry that says what the test was doing replaces them.
    const out = await readFailedAnnotations(
      reads([run(1)], { 1: [note(first, { start_line: undefined, title: "t" }), note(retry, { start_line: undefined, title: "t" }), note(`${title}\n    Error: locator.click: Test timeout of 500ms exceeded.`, { title: "t" }), note(own, { start_line: 2 })] }),
      AT,
    );
    expect(out).toHaveLength(2);
    expect(out[0]).toContain("\ntest: t\nError: locator.click: Test timeout of 500ms exceeded.");
    expect(out[1]).toContain(own);
  });

  it("strips control characters and masks a key, also one shown in pieces, before anything is cut", async () => {
    const key = `ghp_${"A1b2C3d4".repeat(5)}`;
    const http = reads([run(1)], { 1: [note(`\u001b[31mred\u001b[0m \u0007bell\u202e ${"x".repeat(MAX_ANNOTATION_MESSAGE - 30)} ${key}`), note(`token ${key.slice(0, 20)}\n${key.slice(20)}`, { start_line: 2 })] });
    const out = await readFailedAnnotations(http, AT);
    expect(out[0]).toContain("red  bell ");
    for (const entry of out) expect(entry).not.toContain(key.slice(4, 16));
    expect(out.join("")).not.toMatch(/[\u0007\u001b\u202e]/);
  });

  it("holds the count and the total, and goes on without the file list", async () => {
    const many = Array.from({ length: 40 }, (_, i) => note(`failure ${i}`, { start_line: i }));
    expect(await readFailedAnnotations(reads([run(1)], { 1: many }, null), AT)).toHaveLength(MAX_ANNOTATIONS);
    const long = many.map((a) => ({ ...a, message: "y".repeat(5_000) }));
    const out = await readFailedAnnotations(reads([run(1)], { 1: long }), AT);
    expect(out.join("").length).toBeLessThanOrEqual(MAX_ANNOTATIONS_TOTAL);
    expect(out.length).toBeGreaterThan(0);
  });

  it("takes no time worth the name over the longest hostile messages, however many there are", async () => {
    const hostile = ["1) [p] › " + "───x".repeat(16_000), "1) [".repeat(16_000), "ghp_ ".repeat(13_000), "\u001b[1;".repeat(16_000)];
    const many = Array.from({ length: 50 }, (_, i) => note(hostile[i % hostile.length]!, { start_line: i, title: "─".repeat(64_000) }));
    const http = reads(Array.from({ length: 20 }, (_, i) => run(i + 1)), Object.fromEntries(Array.from({ length: 20 }, (_, i) => [i + 1, many])));
    const started = performance.now();
    const out = await readFailedAnnotations(http, AT);
    expect(performance.now() - started).toBeLessThan(3_000);
    expect(out.length).toBeGreaterThan(0);
    // The round's read is used up in the first check run: no further one is asked.
    expect(http.paths.filter((p) => p.includes("/check-runs/"))).toHaveLength(1);
  });

  it("shows 250 characters of a title and tells failures apart by the whole of it, wherever the test sits", async () => {
    const start = `the panel › ${"keeps its place ".repeat(20)}`;
    const titled = (end: string, at = "3:1") => note(`  1) [desktop] › memory.spec.ts:${at} › ${start}${end} ────\n\n    Error: no`, { title: `memory.spec.ts:${at} › ${start.slice(0, 40)}` });
    const out = await readFailedAnnotations(reads([run(1)], { 1: [titled("after a reload"), titled("after a close")] }), AT);
    expect(out).toHaveLength(2);
    for (const entry of out) expect(entry.split("\n")[2]).toMatch(/^test: memory\.spec\.ts:3:1 .{235}… \[[0-9a-f]{8}\]$/u);
    const moved = await readFailedAnnotations(reads([run(1)], { 1: [titled("after a reload", "44:7")] }), AT);
    expect(failedTestKey(moved[0]!)).toBe(failedTestKey(out[0]!));
    expect(failedTestKey(out[1]!)).not.toBe(failedTestKey(out[0]!));
  });

  it("reads nothing for a head that is not a commit id", async () => {
    const http = reads([run(1)], {});
    expect(await readFailedAnnotations(http, { ...AT, headSha: "main" })).toEqual([]);
    expect(http.paths).toEqual([]);
  });
});
