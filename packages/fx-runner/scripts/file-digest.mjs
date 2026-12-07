// The SHA-256 and length of a file, read in 1 MiB pieces. A microVM root disk is over 2 GiB, which `readFileSync` refuses
// ("File size is greater than 2 GiB"), so nothing that can see an image file may read it whole. Synchronous so the callers
// that are synchronous (the release tools) stay so.
import { createHash } from "node:crypto";
import { closeSync, openSync, readSync } from "node:fs";

const PIECE = 1024 * 1024;

export function fileDigest(file) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(PIECE);
  const fd = openSync(file, "r");
  let size = 0;
  try {
    for (;;) {
      const n = readSync(fd, buffer, 0, PIECE, null);
      if (n === 0) break;
      hash.update(buffer.subarray(0, n));
      size += n;
    }
  } finally {
    closeSync(fd);
  }
  return { sha256: hash.digest("hex"), size };
}

export const sha256File = (file) => fileDigest(file).sha256;
