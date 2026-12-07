import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { main as keygen } from "../../scripts/tuf-keygen.mjs";
import { main as tool } from "../../scripts/tuf-release.mjs";
import { vmManifest } from "../../scripts/vm-manifest.mjs";
import { CliError } from "../../src/cliError.js";
import type { TufBuildConfig } from "../../src/update/buildConfig.js";
import { TufClient } from "../../src/update/tuf.js";
import { selectTargets, stageBundle } from "../../src/vm/bundle.js";
import { assertBootable } from "../../src/vm/bootGate.js";
import { applyRootActions, sha256OfFile, type RootOps } from "../../src/vm/rootApply.js";
import type { RootRequest } from "../../src/vm/rootActions.js";
import { buildRepo, makeKeys, type TestTarget } from "../fixtures/tufRepo.js";
import { startTufServer } from "../fixtures/tufServer.js";

/**
 * A microVM root disk is over 2 GiB. `readFileSync` refuses such a file ("File size is greater than 2 GiB"), and a GitHub release asset
 * must be under 2 GiB, so the disk is released gzip-compressed and every digest is computed in pieces. These tests use a sparse file of
 * 2 GiB + 64 MiB, so they cost little disk until the runner side writes the decompressed copy.
 */
const BIG = 2 * 1024 ** 3 + 64 * 1024 ** 2;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});
const scratch = (): string => {
  const d = mkdtempSync(path.join(tmpdir(), "fx-large-image-"));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
const sha = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");
/** The digest by an independent tool, not by the code under test. */
const sha256sum = (file: string): string => execFileSync("sha256sum", [file], { encoding: "utf8" }).split(" ")[0]!;

/** A sparse file past 2 GiB with a few bytes of content at the start, the middle and the end. */
function sparse(file: string, size = BIG, tail = "end of the disk"): void {
  writeFileSync(file, "");
  truncateSync(file, size);
  const fd = openSync(file, "r+");
  try {
    writeSync(fd, Buffer.from("start of the disk"), 0, 17, 0);
    writeSync(fd, Buffer.from("middle"), 0, 6, Math.floor(size / 2));
    writeSync(fd, Buffer.from(tail), 0, tail.length, size - tail.length);
  } finally {
    closeSync(fd);
  }
}

describe("a root disk over 2 GiB: the manifest", () => {
  it("is digested by streaming and released as a compressed asset under 2 GiB, named by the raw digest", async () => {
    const work = scratch();
    const disk = path.join(work, "rootfs.ext4");
    sparse(disk);
    expect(statSync(disk).size).toBe(BIG);
    expect(() => readFileSync(disk)).toThrow(/2 GiB/); // the failure this guards against
    const kernel = path.join(work, "kernel");
    writeFileSync(kernel, "kernel bytes");
    const out = path.join(work, "release");
    const { tag, manifest } = await vmManifest({ template: "fx-agent", files: [{ kind: "kernel", arch: "amd64", file: kernel }, { kind: "rootfs", arch: "amd64", file: disk }], outDir: out });

    const raw = sha256sum(disk);
    const entry = manifest.find((m: { target: string }) => m.target.includes("rootfs"))!;
    expect(entry.target).toBe(`${tag}/rootfs-amd64-${raw}.gz`);
    const asset = path.join(out, entry.target);
    expect(statSync(asset).size).toBe(entry.size);
    expect(entry.size).toBeLessThan(2 * 1024 ** 3);
    expect(entry.sha256).toBe(sha256sum(asset));
    expect(entry.sha256).not.toBe(raw); // the signed digest is the file that is uploaded and downloaded
    // the kernel is released as it was: plain, under its own digest
    expect(manifest.find((m: { target: string }) => m.target.includes("kernel"))).toEqual({ target: `${tag}/kernel-amd64-${sha("kernel bytes")}`, sha256: sha("kernel bytes"), size: 12 });
    // gunzip of the asset is the raw disk (digest and length), checked as a stream
    const hash = createHash("sha256");
    let length = 0;
    await pipeline(createReadStream(asset), createGunzip(), async function* (source: AsyncIterable<Buffer>) {
      for await (const chunk of source) {
        hash.update(chunk);
        length += chunk.length;
      }
    });
    expect({ sha: hash.digest("hex"), length }).toEqual({ sha: raw, length: BIG });
    expect(readdirSync(path.join(out, tag)).some((f) => f.endsWith(".partial"))).toBe(false);
    // the same disk makes the same asset and the same tag
    const again = await vmManifest({ template: "fx-agent", files: [{ kind: "kernel", arch: "amd64", file: kernel }, { kind: "rootfs", arch: "amd64", file: disk }], outDir: path.join(work, "release2") });
    expect(again.tag).toBe(tag);
    expect(again.manifest).toEqual(manifest);
  }, 600_000);

  it("the signing tool's artifact check hashes a listed file over 2 GiB in pieces, and still refuses a changed one", async () => {
    const work = scratch();
    const keyFiles: Record<string, string> = {};
    const pub: Record<string, string> = {};
    for (const name of ["root", "targets", "online"]) {
      let o = "";
      expect(keygen(["--out", path.join(work, `${name}.pem`)], { out: (s: string) => (o += s), err: () => undefined })).toBe(0);
      keyFiles[name] = path.join(work, `${name}.pem`);
      pub[name] = path.join(work, `${name}.pub.json`);
      writeFileSync(pub[name]!, o);
    }
    const meta = path.join(work, "meta");
    const trusted = path.join(work, "trusted.json");
    const run = (argv: string[]): { code: number; err: string } => {
      let err = "";
      return { code: tool(argv, { environment: {}, out: () => undefined, err: (s: string) => (err += s) }), err };
    };
    expect(run(["init-root", "--dir", meta, "--root-key", keyFiles["root"]!, "--targets-pubkey", pub["targets"]!, "--online-pubkey", pub["online"]!]).code).toBe(0);
    writeFileSync(trusted, readFileSync(path.join(meta, "1.root.json")));
    // a plain kernel this big is not what the release makes, but it is the plain-copy path, and it is the file the check must not read whole
    const big = path.join(work, "big-kernel");
    sparse(big);
    const out = path.join(work, "release");
    const { tag } = await vmManifest({ template: "fx-agent", files: [{ kind: "kernel", arch: "amd64", file: big }], outDir: out });
    const signed = run(["release", "--dir", meta, "--trusted-root", trusted, "--manifest", path.join(out, "vm-manifest.json"), "--targets-key", keyFiles["targets"]!, "--online-key", keyFiles["online"]!]);
    expect(signed.err).toBe("");
    expect(signed.code).toBe(0);
    const ok = run(["check", "--dir", meta, "--trusted-root", trusted, "--artifacts", out]);
    expect(ok.err).toBe("");
    expect(ok.code).toBe(0);
    // one changed byte at the very end is found
    const copy = path.join(out, tag, readdirSync(path.join(out, tag))[0]!);
    const fd = openSync(copy, "r+");
    try {
      writeSync(fd, Buffer.from("X"), 0, 1, BIG - 1);
    } finally {
      closeSync(fd);
    }
    const bad = run(["check", "--dir", meta, "--trusted-root", trusted, "--artifacts", out]);
    expect(bad.code).not.toBe(0);
    expect(bad.err).toMatch(/does not match the length and SHA-256/);
  }, 600_000);
});

const TAG = "vm-fx-agent-0123456789ab";
const plainPart = (name: string, arch = "amd64"): TestTarget => {
  const content = Buffer.from(`${name} ${arch} `.repeat(30));
  return { path: `${name}-${arch}-${sha(content)}`, content };
};

async function world(targets: TestTarget[]) {
  const repo = buildRepo({ root: { version: 1, keys: makeKeys() }, targets });
  const server = await startTufServer(repo);
  const stateDir = mkdtempSync(path.join(tmpdir(), "fx-large-state-"));
  const tmpRoot = mkdtempSync(path.join(tmpdir(), "fx-large-tmp-"));
  cleanups.push(async () => {
    await server.close();
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(tmpRoot, { recursive: true, force: true });
  });
  const build: TufBuildConfig = { root: repo.rootText, metadataBaseUrl: server.metadataBase, targetBaseUrl: server.targetBase };
  return { tuf: new TufClient({ stateDir, build, ca: server.ca }), tmpRoot };
}

const refusal = async (p: Promise<unknown>): Promise<CliError> => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(CliError);
    return e as CliError;
  }
  throw new Error("expected a refusal");
};

describe("a root disk over 2 GiB: the runner's install", () => {
  const others = (): TestTarget[] => ["vmhelper", "jailer", "firecracker"].map((n) => plainPart(n));
  const kernel = (): TestTarget => {
    const k = plainPart("kernel");
    return { path: `${TAG}/${k.path}`, content: k.content };
  };

  it("downloads the signed .gz, decompresses while streaming, and stages the raw disk once its digest is the one in the name", async () => {
    const work = scratch();
    const disk = path.join(work, "rootfs.ext4");
    sparse(disk);
    const { manifest } = await vmManifest({ template: "fx-agent", files: [{ kind: "rootfs", arch: "amd64", file: disk }], outDir: path.join(work, "release") });
    const entry = manifest[0]!;
    const gz = readFileSync(path.join(work, "release", entry.target));
    const raw = sha256sum(disk);
    const w = await world([...others(), kernel(), { path: `${TAG}/rootfs-amd64-${raw}.gz`, content: gz }]);
    const staged = await stageBundle({ tuf: w.tuf, arch: "amd64", tmpRoot: w.tmpRoot });
    cleanups.push(() => staged.cleanup());
    const rootfs = staged.templates["fx-agent"]!.rootfs;
    expect(rootfs).toMatchObject({ sha256: raw, length: BIG });
    expect(lstatSync(rootfs.file).mode & 0o777).toBe(0o600);
    expect(statSync(rootfs.file).size).toBe(BIG);
    expect(sha256sum(rootfs.file)).toBe(raw);
    expect(JSON.parse(staged.manifest.text)["fx-agent"].rootfs).toBe(raw);
    // the compressed download is not left behind
    expect(readdirSync(path.join(w.tmpRoot)).length).toBe(1);
  }, 600_000);

  it("refuses a compressed disk whose raw digest is not the one in its signed name, and stages nothing", async () => {
    const w = await world([...others(), kernel(), { path: `${TAG}/rootfs-amd64-${sha("a different disk")}.gz`, content: gzipSync(Buffer.from("this is the disk")) }]);
    const e = await refusal(stageBundle({ tuf: w.tuf, arch: "amd64", tmpRoot: w.tmpRoot }));
    expect(e.message).toMatch(/does not match the signed length and hash/);
    expect(readdirSync(w.tmpRoot)).toEqual([]);
  });

  it("refuses a compressed disk that is not valid gzip (signed as such), with a message that names no path, and stages nothing", async () => {
    const good = gzipSync(Buffer.from("this is the disk"));
    const damaged = Buffer.from(good.subarray(0, good.length - 9)); // cut inside the stream
    const w = await world([...others(), kernel(), { path: `${TAG}/rootfs-amd64-${sha("this is the disk")}.gz`, content: damaged }]);
    const e = await refusal(stageBundle({ tuf: w.tuf, arch: "amd64", tmpRoot: w.tmpRoot }));
    expect(e.message).toMatch(/could not be decompressed and staged/);
    expect(e.message).not.toContain(w.tmpRoot);
    expect(readdirSync(w.tmpRoot)).toEqual([]);
  });

  it("refuses a small signed .gz that expands past the limit (a decompression bomb), names no path, and stages nothing; a disk exactly at the limit stages", async () => {
    const disk = Buffer.alloc(256 * 1024, 0);
    const gz = gzipSync(disk);
    expect(gz.length).toBeLessThan(2048);
    const targets = (): TestTarget[] => [...others(), kernel(), { path: `${TAG}/rootfs-amd64-${sha(disk)}.gz`, content: gz }];
    const over = await world(targets());
    const e = await refusal(stageBundle({ tuf: over.tuf, arch: "amd64", tmpRoot: over.tmpRoot, maxRawBytes: disk.length - 1 }));
    expect(e.message).toMatch(/could not be decompressed and staged/);
    expect(e.message).not.toContain(over.tmpRoot);
    expect(readdirSync(over.tmpRoot)).toEqual([]);
    // the limit is on the decompressed size and not one byte lower
    const exact = await world(targets());
    const staged = await stageBundle({ tuf: exact.tuf, arch: "amd64", tmpRoot: exact.tmpRoot, maxRawBytes: disk.length });
    cleanups.push(() => staged.cleanup());
    expect(staged.templates["fx-agent"]!.rootfs).toMatchObject({ sha256: sha(disk), length: disk.length });
  });

  it("round trip: compress, stream-decompress through the install, and both digests are checked (a tampered signed .gz or a tampered raw name is refused)", async () => {
    const work = scratch();
    const disk = path.join(work, "disk");
    writeFileSync(disk, Buffer.from("a small disk ".repeat(5000)));
    const { manifest } = await vmManifest({ template: "fx-agent", files: [{ kind: "rootfs", arch: "amd64", file: disk }], outDir: path.join(work, "release") });
    const gz = readFileSync(path.join(work, "release", manifest[0]!.target));
    const raw = sha(readFileSync(disk));
    expect(manifest[0]!.sha256).toBe(sha(gz));
    // the good one stages
    const good = await world([...others(), kernel(), { path: `${TAG}/rootfs-amd64-${raw}.gz`, content: gz }]);
    const staged = await stageBundle({ tuf: good.tuf, arch: "amd64", tmpRoot: good.tmpRoot });
    cleanups.push(() => staged.cleanup());
    expect(sha(readFileSync(staged.templates["fx-agent"]!.rootfs.file))).toBe(raw);
    // the signed compressed hash is wrong: the update client refuses the download
    const badSigned = await world([...others(), kernel(), { path: `${TAG}/rootfs-amd64-${raw}.gz`, content: gz, hashes: { sha256: sha("something else") } }]);
    expect((await refusal(stageBundle({ tuf: badSigned.tuf, arch: "amd64", tmpRoot: badSigned.tmpRoot }))).message).toMatch(/rootfs/);
    // the name claims another raw digest than the signed bytes decompress to
    const badName = await world([...others(), kernel(), { path: `${TAG}/rootfs-amd64-${sha("other")}.gz`, content: gz }]);
    expect((await refusal(stageBundle({ tuf: badName.tuf, arch: "amd64", tmpRoot: badName.tmpRoot }))).message).toMatch(/does not match the signed length and hash/);
  });

  it("selectTargets takes the compressed name for the root disk only, and refuses the plain and compressed names together", () => {
    const h = (c: string): string => c.repeat(64);
    const base = [`vmhelper-amd64-${h("a")}`, `jailer-amd64-${h("b")}`, `firecracker-amd64-${h("c")}`, `${TAG}/kernel-amd64-${h("d")}`];
    expect(selectTargets([...base, `${TAG}/rootfs-amd64-${h("e")}.gz`], "amd64").templates["fx-agent"]!.rootfs).toEqual({ path: `${TAG}/rootfs-amd64-${h("e")}.gz`, sha256: h("e"), gzip: true });
    expect(selectTargets([...base, `${TAG}/rootfs-amd64-${h("e")}`], "amd64").templates["fx-agent"]!.rootfs.gzip).toBe(false);
    expect(() => selectTargets([...base, `${TAG}/rootfs-amd64-${h("e")}`, `${TAG}/rootfs-amd64-${h("e")}.gz`], "amd64")).toThrow(/more than once/);
    expect(() => selectTargets([...base.slice(0, 3), `${TAG}/kernel-amd64-${h("d")}.gz`, `${TAG}/rootfs-amd64-${h("e")}`], "amd64")).toThrow(/not listed/);
  });

  it("the boot gate finds a compressed root disk by its raw digest", () => {
    const h = (c: string): string => c.repeat(64);
    const listing = { ok: true as const, paths: [`${TAG}/kernel-amd64-${h("d")}`, `${TAG}/rootfs-amd64-${h("e")}.gz`, `${TAG}/agent-amd64-${h("f")}`] };
    expect(() => assertBootable(listing, "fx-agent", "amd64", { kernel: h("d"), rootfs: h("e"), agent: h("f") })).not.toThrow();
    expect(() => assertBootable(listing, "fx-agent", "amd64", { kernel: h("d"), rootfs: h("9"), agent: h("f") })).toThrow(/rootfs/);
    // only the root disk travels compressed
    const odd = { ok: true as const, paths: [`${TAG}/kernel-amd64-${h("d")}.gz`, `${TAG}/rootfs-amd64-${h("e")}.gz`, `${TAG}/agent-amd64-${h("f")}`] };
    expect(() => assertBootable(odd, "fx-agent", "amd64", { kernel: h("d"), rootfs: h("e"), agent: h("f") })).toThrow(/kernel/);
  });
});

describe("a root disk over 2 GiB: the root phase", () => {
  const UID = process.getuid!();
  const GID = process.getgid!();
  const ops: RootOps = {
    run: async (file, args) => (file === "getent" ? { code: 0, output: `${args[1]}:x:${args[0] === "passwd" ? UID : GID}:${GID}::/:/bin/sh\n` } : { code: 0, output: "" }),
    probe: async () => true,
  };
  const scratchRequest = (root: string, source: string, sha256: string, length: number): RootRequest => ({
    version: 1,
    runnerUid: UID,
    runnerUser: "alice",
    actions: [
      { op: "mkdir", path: root, owner: "root:root", mode: "0755" },
      { op: "install", path: `${root}/rootfs`, owner: "root:root", mode: "0644", sha256, length, source },
    ],
  });

  it("installs a staged file over 2 GiB by streaming it, and the installed copy has the signed digest", async () => {
    const work = scratch();
    const disk = path.join(work, "staged");
    sparse(disk);
    const raw = sha256sum(disk);
    const root = path.join(scratch(), "opt");
    const report = await applyRootActions(scratchRequest(root, disk, raw, BIG), ops);
    expect(report).toMatchObject({ ok: true });
    expect(statSync(`${root}/rootfs`).size).toBe(BIG);
    expect(sha256sum(`${root}/rootfs`)).toBe(raw);
    expect(sha256OfFile(`${root}/rootfs`)).toBe(raw);
    // a second run finds it in place and changes nothing
    expect(await applyRootActions(scratchRequest(root, disk, raw, BIG), ops)).toMatchObject({ ok: true, done: [] });
  }, 600_000);

  it("refuses a staged file over 2 GiB that differs from the signed digest by one byte, before any step runs", async () => {
    const work = scratch();
    const disk = path.join(work, "staged");
    sparse(disk);
    const raw = sha256sum(disk);
    const fd = openSync(disk, "r+");
    try {
      writeSync(fd, Buffer.from("Z"), 0, 1, BIG - 1);
    } finally {
      closeSync(fd);
    }
    const root = path.join(scratch(), "opt");
    const report = await applyRootActions(scratchRequest(root, disk, raw, BIG), ops);
    expect(report.ok).toBe(false);
    expect(report.failed).toMatch(/does not match its hash/);
    expect(existsSync(root)).toBe(false);
  }, 600_000);

  it("refuses a staged file of the wrong length", async () => {
    const work = scratch();
    const disk = path.join(work, "staged");
    sparse(disk);
    const root = path.join(scratch(), "opt");
    mkdirSync(root, { recursive: true });
    const report = await applyRootActions(scratchRequest(path.join(root, "r"), disk, sha256sum(disk), BIG - 1), ops);
    expect(report.ok).toBe(false);
    expect(report.failed).toMatch(/does not match its hash/);
  }, 600_000);
});
