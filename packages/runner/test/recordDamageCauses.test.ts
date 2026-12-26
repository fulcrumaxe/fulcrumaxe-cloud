import { readRecords } from "../src/vercelSandboxPort.js";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { FX_RECORDER_SCRIPT, RECORDER_MAX_LINE_BYTES } from "../src/agentConfig.js";
import { acceptRecords, evaluateRead, readArgv, RECORD_READ_CAP } from "../src/recordParser.js";
import type { ReaderCause } from "../src/sandboxPort.js";
import { assistantLine, resultLine, sliceRig, type SliceScript } from "./helpers/sliceRig.js";

/**
 * Which things can end a run as "the record was changed" with nothing having changed the file. The recorder script and the read script are the real ones,
 * run here as processes; the vendor's side (how long wait() takes, what logs() hands over) is the strict fake.
 */

/** The real recorder over a real child. Its echo (stdout) is left unread until `drain()`, as a slow log collector leaves it. */
function recorder(childJs: string) {
  const dir = mkdtempSync(join(tmpdir(), "fx-rec-"));
  const script = join(dir, "recorder.mjs");
  const file = join(dir, "run.rec");
  writeFileSync(script, FX_RECORDER_SCRIPT);
  const proc = spawn(process.execPath, [script, file, "run-1", "--", process.execPath, "-e", childJs], { stdio: ["ignore", "pipe", "pipe"] });
  let exit: number | null | undefined;
  const exited = new Promise<number | null>((resolve) => proc.on("exit", (code) => resolve((exit = code))));
  return {
    file,
    read: (offset = 0) => evaluateRead(execFileSync("sh", readArgv(offset, file), { maxBuffer: RECORD_READ_CAP + 1024 }), { offset, nextSeq: 0 }),
    records: () => (existsSync(file) ? acceptRecords(readFileSync(file), 0) : acceptRecords(Buffer.alloc(0), 0)),
    exit: () => exit,
    drain: async () => {
      proc.stdout.resume();
      return exited;
    },
    done: () => {
      proc.kill("SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("with no tampering: the real recorder and read script", () => {
  it("the trailer can be in the file while the command has not exited: the recorder waits for its echo to be taken", async () => {
    const r = recorder('process.stdout.write(("x".repeat(1000) + "\\n").repeat(150)); process.exitCode = 0;');
    try {
      await vi.waitFor(() => expect(r.records().trailer).not.toBeNull(), { timeout: 15_000, interval: 50 });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(r.exit()).toBeUndefined(); // the file says it is over, and wait() would not answer yet
      expect(r.read().fault).toBeNull();
      expect(await r.drain()).toBe(0); // and it ends cleanly once the echo is read
    } finally {
      r.done();
    }
  }, 30_000);

  it("the longest record the recorder writes is under the read cap", async () => {
    const r = recorder(`process.stdout.write("\\u0001".repeat(${RECORDER_MAX_LINE_BYTES}) + "\\n");`);
    try {
      expect(await r.drain()).toBe(0);
      const all = r.records();
      const longest = Math.max(...all.records.map((x) => x.size));
      expect(longest).toBeGreaterThan(6 * RECORDER_MAX_LINE_BYTES);
      expect(longest).toBeLessThan(RECORD_READ_CAP);
      expect(r.read().fault).toBeNull();
    } finally {
      r.done();
    }
  }, 30_000);

  it("a read that lands in the middle of a write is a partial line: never a fault or a violation, at any cut", async () => {
    const r = recorder('process.stdout.write("one\\n"); process.stdout.write("two\\n");');
    try {
      expect(await r.drain()).toBe(0);
      const bytes = readFileSync(r.file);
      const framed = (data: Buffer, size: number) => Buffer.from(`@${data.toString("base64").length}@${size}@${data.toString("base64")}`);
      let offset = 0;
      for (const [seq, record] of acceptRecords(bytes, 0).records.entries()) {
        for (let cut = offset + 1; cut <= bytes.length; cut++) {
          // the size taken after the tail: the same, or already larger
          for (const size of [cut, bytes.length]) {
            const out = evaluateRead(framed(bytes.subarray(offset, cut), size), { offset, nextSeq: seq });
            expect([out.fault, out.headViolation], `seq ${seq} cut ${cut}`).toEqual([null, false]);
          }
        }
        offset += record.size;
      }
    } finally {
      r.done();
    }
  });

  it("a chunk handed over twice by the log transport is a read longer than the file, not a shorter file: nothing of it is taken", () => {
    const data = Buffer.from("abc\n".repeat(10));
    const b64 = data.toString("base64");
    const out = evaluateRead(Buffer.from(`@${b64.length}@${data.length}@${b64}${b64.slice(0, 8)}`), { offset: 0, nextSeq: 0 });
    expect([out.fault, out.records.length, out.bytes]).toEqual(["read_past_size", 0, 0]);
  });
});

const script: SliceScript = { lines: [assistantLine("m1", 10), assistantLine("m2", 20), resultLine("done")] };

describe("the cause a changed record is named by", () => {
  const rigWith = (o: Partial<Parameters<typeof sliceRig>[0]> = {}) => {
    const causes: ReaderCause[] = [];
    const rig = sliceRig({ script, ...o });
    const run = async (plan: (i: number) => number | undefined = () => undefined) => {
      const cmdId = await rig.startCommand();
      await new Promise((resolve) => setTimeout(resolve, 30));
      for (let i = 0; i < 20; i++) {
        const r = await rig.slice(cmdId, rig.store, { maxRecords: plan(i), onReaderFlag: (f, c) => void (rig.flags.push(f), c && causes.push(c)) });
        if (r.kind !== "slice") return r;
      }
      throw new Error("did not end");
    };
    return { rig, run, causes };
  };

  it.each([
    ["in one piece", () => undefined],
    ["handed over after every record", () => 1],
  ])("a wait() that does not answer within the bound after the trailer, %s: trailer_unconfirmed", async (_name, plan) => {
    const t = rigWith({ script: { ...script, unreportedExit: true } });
    expect((await t.run(plan)).kind).toBe("rejected");
    expect(t.rig.flags).toContain("record_file_tampered");
    expect(t.causes).toEqual(["trailer_unconfirmed"]);
  });

  it("a hand-over after every record flags nothing by itself", async () => {
    const t = rigWith();
    expect((await t.run(() => 1)).kind).toBe("ended");
    expect(t.rig.flags).toEqual([]);
    expect(t.rig.store.total).toBe(30);
  });

  it("a shorter file: file_truncated; another run's header: run_id; three damaged reads at the head: record_head", async () => {
    const cases: Array<[ReaderCause, (data: Buffer) => Buffer]> = [
      ["file_truncated", (d) => Buffer.concat([d, d])],
      ["record_head", (d) => d.subarray(5)],
    ];
    for (const [cause, damage] of cases) {
      // The agent keeps running, so the reader reads until the fault is counted.
      const t = rigWith({ script: { ...script, endless: true }, vm: { readFilter: (d) => damage(d) } });
      expect((await t.run()).kind).toBe("rejected");
      expect(t.rig.flags).toContain("record_file_tampered");
      expect(t.causes[0]).toBe(cause);
    }
  });

  it.each([
    ["a damaged first record", (d: Buffer) => d.subarray(5)],
    ["a chunk handed over twice", (d: Buffer) => Buffer.concat([d, d])],
  ])("the exit's re-read of the consumed part gets %s once: read again, and nothing is flagged", async (_name, damage) => {
    let reread = false;
    let damaged = 0;
    const t = rigWith({ vm: { readFilter: (d, ctx) => (reread && ctx.offset === 0 && damaged++ === 0 ? damage(d) : d) } });
    const r = await t.run((i) => ((reread = i > 0), i === 0 ? 2 : undefined));
    expect(damaged).toBeGreaterThan(0);
    expect(r.kind).toBe("ended");
    expect(t.rig.flags).toEqual([]);
    expect(t.rig.store.total).toBe(30);
    if (r.kind === "ended") expect(r.event).toMatchObject({ type: "result" });
  });

  /** The run's reads while it goes on, numbered from 0; `twice(n)` says which of them arrive with their data doubled. `plan` cuts it into slices. */
  const doubled = async (twice: (n: number) => boolean, plan: (i: number) => number | undefined = () => undefined, endless = false) => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let n = 0;
    let longReads = 0;
    const t = rigWith({ script: { ...script, endless }, vm: { readFilter: (d) => (d.length > 0 && twice(n++) ? (longReads++, Buffer.concat([d, d])) : d) } });
    const r = await t.run(plan);
    const logged = warned.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>).filter((l) => l.event === "run.record_read_misfit");
    warned.mockRestore();
    return { t, r, logged, longReads };
  };

  it.each([
    ["once", 1],
    ["twice in a row", 2],
  ])("a doubled chunk %s: the same offset is read again, the run ends well, every line counted once, and the numbers are logged", async (_name, times) => {
    const { t, r, logged, longReads } = await doubled((n) => n < times);
    expect(longReads).toBe(times);
    expect(r.kind).toBe("ended");
    expect(t.rig.flags).toEqual([]);
    expect(t.rig.store.total).toBe(30);
    expect(logged).toHaveLength(times);
    expect(logged[0]).toMatchObject({ run_id: "run-1", at: "read", fault: "read_past_size", offset: 0 });
    expect(logged[0]!.returned).toBe((logged[0]!.size as number) * 2);
    const lengths = logged[0]!.chunk_lengths as number[];
    expect(logged[0]!.chunks as number).toBeGreaterThanOrEqual(lengths.length);
    expect(lengths.length).toBeGreaterThan(0);
  });

  it("a doubled chunk on every read: the third in a row ends the run as a changed record, with nothing taken", async () => {
    const { t, r, logged, longReads } = await doubled(() => true, undefined, true);
    expect(r.kind).toBe("rejected");
    expect(longReads).toBe(3);
    expect(t.rig.flags).toContain("record_file_tampered");
    expect(t.causes[0]).toBe("file_truncated");
    // Nothing was taken from the file, so the offset never moved. (The end still meters the run from the command's echo, as for any reader fault.)
    expect(logged.map((l) => l.offset)).toEqual([0, 0, 0]);
  });

  it.each([
    ["in one reader", () => undefined],
    ["handed over after every record", () => 1],
  ])("long and fitting reads taking turns, %s: the run's total ends it", async (_name, plan) => {
    let bad = false;
    const long = Array.from({ length: 30 }, (_, i) => assistantLine(`l${i}`, 1));
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let longReads = 0;
    // A fitting read hands over one line only, so the file is read many times.
    const one = (d: Buffer): Buffer => d.subarray(0, d.indexOf(0x0a) + 1);
    const t = rigWith({ script: { lines: long, endless: true }, vm: { readFilter: (d) => (d.length === 0 ? d : (bad = !bad) ? (longReads++, Buffer.concat([d, d])) : one(d)) } });
    const r = await t.run(plan);
    // Only the live reads count against the run; the exit's re-read after the end is bounded by its own rule.
    const live = warned.mock.calls.filter((c) => String(c[0]).includes('"at":"read"')).length;
    warned.mockRestore();
    expect(r.kind).toBe("rejected");
    expect(t.causes[0]).toBe("file_truncated");
    expect(live).toBe(8);
    expect(longReads).toBeGreaterThanOrEqual(8);
  });

  it("a read over the cap ends the run at once and logs the same numbers", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const t = rigWith({ script: { ...script, endless: true }, vm: { readFilter: (d) => (d.length === 0 ? d : Buffer.alloc(RECORD_READ_CAP + 200_000, d[0]!)) } });
    expect((await t.run()).kind).toBe("rejected");
    const logged = warned.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>).filter((l) => l.event === "run.record_read_misfit" && l.at === "read");
    warned.mockRestore();
    expect(logged[0]).toMatchObject({ run_id: "run-1", fault: "read_exceeds_cap", offset: 0 });
    // Every piece is counted; the list in the log stops at 64.
    expect(logged[0]!.chunks as number).toBeGreaterThan(64);
    expect(logged[0]!.chunk_lengths).toHaveLength(64);
    expect(logged[0]!.returned).toEqual(expect.any(Number));
  });

  it("a file shorter than the offset carries the pieces the stream handed over", async () => {
    const command = { async *logs() { yield { stream: "stdout", data: "@8@4@" }; yield { stream: "stdout", data: "" }; yield { stream: "stdout", data: "YWJj" }; yield { stream: "stdout", data: "ZGU=" }; }, wait: async () => ({ exitCode: 0 }), kill: async () => undefined };
    const out = await readRecords({ runCommand: async () => command } as never, { recordPath: "/r", offset: 100, nextSeq: 0, timeoutMs: 1000 });
    expect(out.fault).toBe("file_truncated");
    expect(out.chunkLengths?.slice(0, 2)).toEqual([5, 4]);
    // The empty piece is not counted.
    expect([out.chunkCount, out.chunkLengths?.length, out.repeatedChunk]).toEqual([3, 3, -1]);
  });

  it("a piece handed over twice in a row is named by its place, also past the kept lengths", async () => {
    const pieces = [...Array.from({ length: 70 }, (_, i) => `p${i}`), "p69", "p69"];
    const command = { async *logs() { yield { stream: "stdout", data: "@4@4@" }; for (const data of pieces) yield { stream: "stdout", data }; }, wait: async () => ({ exitCode: 0 }), kill: async () => undefined };
    const out = await readRecords({ runCommand: async () => command } as never, { recordPath: "/r", offset: 0, nextSeq: 0, timeoutMs: 1000 });
    expect([out.fault, out.chunkCount, out.chunkLengths?.length, out.repeatedChunk]).toEqual(["read_past_size", 73, 64, 71]);
  });

  it("the re-read damaged three times in a row is still a changed file: prefix_changed", async () => {
    let reread = false;
    const t = rigWith({ vm: { readFilter: (d, ctx) => (reread && ctx.offset === 0 ? d.subarray(5) : d) } });
    const r = await t.run((i) => ((reread = i > 0), i === 0 ? 2 : undefined));
    expect(r.kind).toBe("ended");
    expect(t.rig.flags).toContain("record_file_tampered");
    expect(t.causes[0]).toBe("prefix_changed");
    if (r.kind === "ended") expect(r.event).toMatchObject({ type: "error", isError: true });
  });
});
