import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

const control = vi.hoisted(() => ({ failAfterChunk: false }));
vi.mock("node:zlib", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:zlib")>();
  return {
    ...real,
    // a compressor that passes its first piece on and then fails, the way a full disk or a read error would part-way through the file
    createGzip: (...args: Parameters<typeof real.createGzip>) => {
      if (!control.failAfterChunk) return real.createGzip(...args);
      let sent = false;
      return new Transform({
        transform(chunk, _encoding, done) {
          if (sent) {
            done(new Error("simulated write failure"));
            return;
          }
          sent = true;
          done(null, chunk);
        },
      });
    },
  };
});

const { vmManifest } = await import("../../scripts/vm-manifest.mjs");

const dirs: string[] = [];
afterEach(() => {
  control.failAfterChunk = false;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("vmManifest compressing the root disk", () => {
  it("leaves no .partial file in the tag directory when the compression fails part-way, since the release uploads that whole directory", async () => {
    const work = mkdtempSync(path.join(tmpdir(), "fx-vm-partial-"));
    dirs.push(work);
    const disk = path.join(work, "disk");
    // several read pieces, so the first is written and a later one fails
    writeFileSync(disk, Buffer.alloc(300_000, 7));
    const out = path.join(work, "release");
    control.failAfterChunk = true;
    await expect(vmManifest({ template: "fx-agent", files: [{ kind: "rootfs", arch: "amd64", file: disk }], outDir: out })).rejects.toThrow(/simulated write failure/);
    const [tag] = readdirSync(out);
    expect(readdirSync(path.join(out, tag!))).toEqual([]);
    expect(existsSync(path.join(out, "vm-manifest.json"))).toBe(false);
  });
});
