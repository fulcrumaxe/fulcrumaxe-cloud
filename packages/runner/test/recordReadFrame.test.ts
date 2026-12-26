import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, truncateSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { RECORD_READ_CAP, evaluateRead, readArgv } from "../src/recordParser.js";
import { logBytes, readRecords } from "../src/vercelSandboxPort.js";

// The log stream as the vendor's SDK parses it: its own line parser, fed network pieces that are cut wherever the network cuts them.
const jsonlines = createRequire(createRequire(import.meta.url).resolve("@vercel/sandbox"))("jsonlines") as {
  parse(): NodeJS.ReadWriteStream;
};
async function throughTheVendorsParser(data: string, cutAt: (wire: Buffer) => number): Promise<string> {
  const wire = Buffer.from(`${JSON.stringify({ data, stream: "stdout" })}\n`);
  const parser = jsonlines.parse();
  const got: string[] = [];
  const done = new Promise<void>((resolve) => parser.on("data", (o: { data: string }) => got.push(o.data)).on("end", () => resolve()));
  const at = cutAt(wire);
  parser.write(wire.subarray(0, at));
  parser.end(wire.subarray(at));
  await done;
  return got.join("");
}

const dir = mkdtempSync(join(tmpdir(), "fx-frame-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const fileOf = (name: string, content: Buffer): string => {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
};
const script = (path: string, offset: number): string => execFileSync("sh", readArgv(offset, path), { maxBuffer: 2 * RECORD_READ_CAP }).toString("latin1");

// Four reads that ran past the file on a real service: where each began, what the file held, and how long the text that came back was.
const REAL = [
  { offset: 1062419, size: 1066020, returned: 3602 },
  { offset: 11514, size: 19474, returned: 7961 },
  { offset: 97209, size: 109602, returned: 12395 },
  { offset: 597138, size: 628106, returned: 30970 },
];
// Quote-heavy lines, as records are: the wire form is longer than the file's bytes.
const filler = (size: number): Buffer => Buffer.alloc(size, '{"k":"o","s":1,"d":"\\"x\\"","t":1}\n');

describe("a read's output crossing the vendor's log parser", () => {
  it("why it was changed: one byte above ASCII in the output, cut by a piece edge, comes out as two or three characters", async () => {
    for (const { offset, size, returned } of REAL) {
      const held = size - offset;
      const old = `${"x".repeat(held)}\ufffd@${size}`; // what the vendor made of the old 0xff end mark
      const extra = returned - held;
      expect([1, 2]).toContain(extra);
      const got = await throughTheVendorsParser(old, (wire) => wire.indexOf(Buffer.from("\ufffd")) + 3 - extra);
      expect(got.length - old.length).toBe(extra);
    }
  });

  it.each(REAL)("the read at $offset of $size is whole wherever the pieces are cut", async ({ offset, size }) => {
    const path = fileOf(`real-${size}`, filler(size));
    const out = script(path, offset);
    expect(/^[\x20-\x7e]*$/.test(out)).toBe(true);
    for (const cut of [1, 7, 4096, 8192, Math.floor(out.length / 2), out.length - 2, out.length + 3]) {
      const got = await throughTheVendorsParser(out, (wire) => Math.min(cut, wire.length - 1));
      const read = evaluateRead(logBytes(got), { offset, nextSeq: 0 });
      expect([read.fault, read.size], `cut ${cut}`).toEqual([null, size]);
    }
  });

  it("a file that was really cut, or replaced by a shorter one, is still file_truncated", () => {
    const path = fileOf("cut", filler(5000));
    truncateSync(path, 100);
    expect(evaluateRead(Buffer.from(script(path, 4000), "latin1"), { offset: 4000, nextSeq: 0 }).fault).toBe("file_truncated");
  });

  it("a doubled piece is a read longer than the file, never ignored and never taken", async () => {
    const path = fileOf("twice", filler(3000));
    const out = script(path, 0);
    const read = evaluateRead(Buffer.from(out + out.slice(-64), "latin1"), { offset: 0, nextSeq: 0 });
    expect([read.fault, read.records.length, read.bytes]).toEqual(["read_past_size", 0, 0]);
  });

  it("more data than the file holds past the offset is read_past_size even when the header agrees with itself", () => {
    const data = Buffer.from("abc\n".repeat(10)).toString("base64");
    expect(evaluateRead(Buffer.from(`@${data.length}@20@${data}`), { offset: 0, nextSeq: 0 }).fault).toBe("read_past_size");
  });

  it("output that lost a piece, gained a stray character, or has no header is a failed read and nothing is taken", () => {
    const path = fileOf("lost", filler(3000));
    const out = script(path, 0);
    for (const bad of [out.slice(0, -4), out.slice(0, 40) + out.slice(48), `${out.slice(0, 60)}\u0080${out.slice(61)}`, out.slice(1), ""]) {
      const read = evaluateRead(logBytes(bad), { offset: 0, nextSeq: 0 });
      expect([read.fault, read.records.length], bad.slice(0, 20)).toEqual(["read_failed", 0]);
    }
  });

  it("a file that grew after it was read is read as far as it was, with its new size", () => {
    const data = Buffer.from("abc\n".repeat(10)).toString("base64");
    const read = evaluateRead(Buffer.from(`@${data.length}@4000@${data}`), { offset: 0, nextSeq: 0 });
    expect([read.fault, read.size]).toEqual([null, 4000]);
  });

  it("a faulted read says how it failed to fit, never what was in it", async () => {
    const data = Buffer.from("secret words\nand more\n").toString("base64");
    const text = `@${data.length}@5@${data}`;
    const command = { async *logs() { yield { stream: "stdout", data: text }; }, wait: async () => ({ exitCode: 0 }), kill: async () => undefined };
    const read = await readRecords({ runCommand: async () => command } as never, { recordPath: "/r", offset: 0, nextSeq: 0, timeoutMs: 1000 });
    expect(read).toMatchObject({ fault: "read_past_size", returned: 22, seen: { newlines: 2, firstCheck: false }, notAscii: [] });
    expect(JSON.stringify(read)).not.toContain("secret");
  });
});
