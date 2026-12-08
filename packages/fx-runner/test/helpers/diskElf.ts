/**
 * Forge FA-13e (FU-637): the executable a process holds after unmapping its own image, and the Python `multiprocessing` probe. Both run INSIDE the service sandbox in the real-bubblewrap suite.
 */

/**
 * A static x86-64 ELF of exactly `total` bytes (a multiple of 4096) that is the executable of a process holding NOTHING else of itself: the program maps an anonymous page, copies a stub into it, jumps there, unmaps its own
 * image (the only file mapping it has) and sleeps. After that no descriptor table and no `maps` line names the file, and the kernel holds it only as the process's executable (the security review's proof of concept). Written
 * into the data directory, run and unlinked, it holds `total` bytes the walk cannot see. The padding comes from `random` so no file system can store it small.
 */
export function selfUnmappingElf(total: number, random: (size: number) => Buffer): Buffer {
  const code = Buffer.from("b80900000031ffbe00100000ba0700000041ba2200000049c7c0ffffffff4531c90f054889c34889c7488d3509000000b91a000000f3a4ffe3b80b000000bf00004000be000080000f05b8220000000f05ebf7", "hex");
  // The munmap length is the immediate of `mov esi, imm32` in the stub (offset 0x44 of the code).
  code.writeUInt32LE(total, 0x44);
  const base = 0x400000n;
  const file = Buffer.concat([Buffer.alloc(120), code, random(total - 120 - code.length)]);
  file.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0], 0);
  file.writeUInt16LE(2, 16); // ET_EXEC
  file.writeUInt16LE(0x3e, 18); // x86-64
  file.writeUInt32LE(1, 20);
  file.writeBigUInt64LE(base + 120n, 24); // entry: the first byte after the headers
  file.writeBigUInt64LE(64n, 32); // the program header follows the file header
  file.writeUInt16LE(64, 52);
  file.writeUInt16LE(56, 54);
  file.writeUInt16LE(1, 56);
  file.writeUInt16LE(64, 58);
  file.writeUInt32LE(1, 64); // PT_LOAD
  file.writeUInt32LE(5, 68); // read + execute
  file.writeBigUInt64LE(0n, 72);
  file.writeBigUInt64LE(base, 80);
  file.writeBigUInt64LE(base, 88);
  file.writeBigUInt64LE(BigInt(total), 96);
  file.writeBigUInt64LE(BigInt(total), 104);
  file.writeBigUInt64LE(0x1000n, 112);
  return file;
}

/** What Python's `multiprocessing` start methods do under the service filter: `fork` and `spawn` work, `forkserver` (the default from Python 3.14) passes its sockets with `SCM_RIGHTS` and cannot. Prints `H:{...}`. */
export const MULTIPROCESSING_PY = `
import multiprocessing, json, time
out = {}
for method in ("fork", "spawn", "forkserver"):
    try:
        ctx = multiprocessing.get_context(method)
        p = ctx.Process(target=time.sleep, args=(0,))
        p.start(); p.join(20)
        out[method] = "ok" if p.exitcode == 0 else "exit %s" % p.exitcode
    except BaseException as e:
        out[method] = type(e).__name__ + (":%s" % e.errno if getattr(e, "errno", None) else "")
print("H:" + json.dumps(out), flush=True)
time.sleep(3600)
`;
