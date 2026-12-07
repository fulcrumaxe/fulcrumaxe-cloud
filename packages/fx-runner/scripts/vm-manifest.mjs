#!/usr/bin/env node
// The release manifest for a microVM image (D#587 B-1): one { target, sha256, size } entry for each file the guest boots from
// (kernel, root disk, agent), in the form tuf-release.mjs `release --manifest` signs. A file is named by its own digest, so a released
// file is never replaced, and the boot gate (src/vm/bootGate.ts) finds a digest by name.
//
//   node scripts/vm-manifest.mjs --template fx-agent --out <dir> --file kernel:amd64=<path> --file rootfs:amd64=<path> --file agent:amd64=<path> ...
//
// It copies each file to <dir>/<tag>/<kind>-<arch>-<sha256> (the layout of a release: the tag, then the asset, which is also the layout
// `tuf-release.mjs check --artifacts <dir>` expects), writes <dir>/vm-manifest.json, and prints the tag, which is `vm-<template>-` and the
// first 12 hex digits of the digest of the sorted entry digests. No date, path or host name goes in, so the same files give the same tag.
//
// A GitHub release asset must be under 2 GiB and a root disk is over that, so the root disk is released gzip-compressed, as
// `rootfs-<arch>-<sha256 of the RAW disk>.gz`. The name keeps the raw digest (the boot gate and the installed manifest speak of the raw
// disk); the signed length and SHA-256 in the manifest are those of the .gz file, which is what the update client checks as it downloads.
// The runner decompresses while streaming and checks the raw digest against the name (src/vm/bundle.ts). No file is ever read whole: the
// digests are computed in pieces, since `readFileSync` refuses a file over 2 GiB.
import { createHash } from "node:crypto";
import { copyFileSync, createReadStream, createWriteStream, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { constants as zlibConstants, createGzip } from "node:zlib";
import { fileDigest } from "./file-digest.mjs";

const KINDS = ["kernel", "rootfs", "agent"];
const ARCHES = ["amd64", "arm64"];
/** The kinds released compressed. */
const GZIPPED = new Set(["rootfs"]);

/** Gzips `file` to `to` as a stream (no mtime or name in the header, so the same disk gives the same bytes) and returns the digests and lengths of both sides. */
async function gzipFile(file, to) {
  const raw = createHash("sha256");
  const packed = createHash("sha256");
  let rawSize = 0;
  let packedSize = 0;
  const tap = (hash, count) =>
    new Transform({
      transform(chunk, _encoding, done) {
        hash.update(chunk);
        count(chunk.length);
        done(null, chunk);
      },
    });
  await pipeline(
    createReadStream(file),
    tap(raw, (n) => (rawSize += n)),
    createGzip({ level: zlibConstants.Z_BEST_COMPRESSION }),
    tap(packed, (n) => (packedSize += n)),
    createWriteStream(to, { flags: "wx", mode: 0o644 }),
  );
  return { rawSha256: raw.digest("hex"), rawSize, sha256: packed.digest("hex"), size: packedSize };
}

export async function vmManifest({ template, files, outDir }) {
  if (!/^[a-z][a-z0-9-]{0,30}$/.test(template)) throw new Error("template must be a short lower-case name");
  if (files.length === 0) throw new Error("no files given");
  const entries = files.map(({ kind, arch, file }) => {
    if (!KINDS.includes(kind) || !ARCHES.includes(arch)) throw new Error(`unknown kind or arch: ${String(kind).slice(0, 20)}:${String(arch).slice(0, 20)}`);
    const { sha256, size } = fileDigest(file);
    if (size === 0) throw new Error(`${kind}:${arch} is empty`);
    return { kind, arch, file, sha256, size };
  });
  // The tag and the names speak of the raw files, whether or not a file is released compressed.
  const names = entries.map((e) => `${e.kind}-${e.arch}-${e.sha256}`);
  if (new Set(names).size !== names.length) throw new Error("the same kind, arch and digest was given twice");
  const tag = `vm-${template}-${createHash("sha256").update([...names].sort().join("\n")).digest("hex").slice(0, 12)}`;
  mkdirSync(path.join(outDir, tag), { recursive: true });
  const manifest = [];
  for (const [i, e] of entries.entries()) {
    if (GZIPPED.has(e.kind)) {
      const asset = `${names[i]}.gz`;
      const final = path.join(outDir, tag, asset);
      const partial = `${final}.partial`;
      rmSync(partial, { force: true });
      let packed;
      try {
        packed = await gzipFile(e.file, partial);
      } catch (error) {
        // the release uploads everything in the tag directory, so a half-written file must not stay there
        rmSync(partial, { force: true });
        throw error;
      }
      // The file must not have changed between the digest pass and the compressing pass.
      if (packed.rawSha256 !== e.sha256 || packed.rawSize !== e.size) {
        rmSync(partial, { force: true });
        throw new Error(`${e.kind}:${e.arch} changed while it was being compressed`);
      }
      renameSync(partial, final);
      manifest.push({ target: `${tag}/${asset}`, sha256: packed.sha256, size: statSync(final).size });
    } else {
      copyFileSync(e.file, path.join(outDir, tag, names[i]));
      manifest.push({ target: `${tag}/${names[i]}`, sha256: e.sha256, size: e.size });
    }
  }
  writeFileSync(path.join(outDir, "vm-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return { tag, manifest };
}

async function main(argv) {
  const files = [];
  let template;
  let outDir;
  for (let i = 0; i < argv.length; i += 2) {
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`${argv[i]} needs a value`);
    if (argv[i] === "--template") template = value;
    else if (argv[i] === "--out") outDir = value;
    else if (argv[i] === "--file") {
      const m = /^(\w+):(\w+)=(.+)$/.exec(value);
      if (m === null) throw new Error("--file takes <kind>:<arch>=<path>");
      files.push({ kind: m[1], arch: m[2], file: m[3] });
    } else throw new Error(`unknown argument at position ${i + 1}`);
  }
  if (template === undefined || outDir === undefined) throw new Error("--template and --out are required");
  process.stdout.write(`${(await vmManifest({ template, files, outDir })).tag}\n`);
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`vm-manifest: ${error instanceof Error ? error.message : "failed"}\n`);
    process.exitCode = 1;
  }
}
