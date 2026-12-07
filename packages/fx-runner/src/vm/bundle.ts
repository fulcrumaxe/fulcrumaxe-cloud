/**
 * The verified bundle for a VM-mode install (D#587 B-2a-2 PR-2). Everything the root phase will put under /opt/fx-vmhelper is chosen from
 * the signed release listing, downloaded through `TufClient.fetchTarget` (which checks the signed length and SHA-256), checked once more
 * here, and staged as the ordinary user in a fresh 0700 directory. Nothing unsigned is ever fetched, and nothing here runs a downloaded
 * file, calls sudo or reads the machine's package state: the root phase (a later row) installs what this returns.
 *
 * The signed names are `vmhelper-<arch>-<sha256>`, `jailer-<arch>-<sha256>` and `firecracker-<arch>-<sha256>` at the top of the
 * targets, and `vm-<template>-<id12>/<kind>-<arch>-<sha256>` for each template file (as `scripts/vm-manifest.mjs` writes them). A name that
 * is not listed fails closed with "not listed". The image lock's upstream pin is not signed metadata and is never read here.
 *
 * A root disk is over 2 GiB and a release asset must be under it, so it is listed as `rootfs-<arch>-<sha256 of the raw disk>.gz`: the signed
 * length and hash are the compressed file's (checked by the update client as it downloads), and the name's digest is the raw disk's. It is
 * decompressed here while streaming, and the raw digest must equal the one in the name. No file is read whole: a disk over 2 GiB cannot be.
 */
import { createHash } from "node:crypto";
import { closeSync, constants, createReadStream, createWriteStream, mkdtempSync, mkdirSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { CliError } from "../cliError.js";
import type { TufClient } from "../update/tuf.js";
import { LAYOUT } from "./installPlan.js";
import { ARCHES, TEMPLATES, type Arch } from "./lock.js";

export const BINARIES = ["vmhelper", "jailer", "firecracker"] as const;
export type BinaryName = (typeof BINARIES)[number];
export const TEMPLATE_KINDS = ["kernel", "rootfs"] as const;
export type TemplateKind = (typeof TEMPLATE_KINDS)[number];

export interface StagedFile {
  /** Absolute path in the staging directory. */
  readonly file: string;
  readonly sha256: string;
  readonly length: number;
  /** Where the root phase puts it (from the install plan's layout). */
  readonly dest: string;
}

export interface StagedBundle {
  readonly dir: string;
  readonly arch: Arch;
  readonly binaries: Readonly<Record<BinaryName, StagedFile>>;
  readonly templates: Readonly<Record<string, Readonly<Record<TemplateKind, StagedFile>>>>;
  /** The pinned template manifest: `{"<id>":{"kernel":"<sha256>","rootfs":"<sha256>"}}`, built from the verified digests. */
  readonly manifest: { readonly file: string; readonly text: string; readonly dest: string };
  /** Removes the staging directory. The root phase calls it once it has installed (or refused) the bundle. */
  cleanup(): void;
}

export interface StageOptions {
  readonly tuf: Pick<TufClient, "listTargets" | "fetchTarget">;
  readonly arch: Arch;
  readonly templates?: readonly string[];
  /** Where the 0700 staging directory is made. Tests only; the default is the system temp directory. */
  readonly tmpRoot?: string;
  /** The most a compressed disk may expand to. Tests only; the default is `MAX_RAW_BYTES`. */
  readonly maxRawBytes?: number;
}

/** The architecture the signed names use for a Node `os.arch()` value; anything else is not a VM host. The caller reads the machine. */
export function hostArch(nodeArch: string): Arch {
  const arch = nodeArch === "x64" ? "amd64" : nodeArch === "arm64" ? "arm64" : undefined;
  if (arch === undefined) throw new CliError("install: this machine's architecture has no signed VM files", 2);
  return arch;
}

interface Pick1 {
  readonly path: string;
  /** The digest the name carries: of the file itself, or of the raw disk when `gzip`. */
  readonly sha256: string;
  /** Listed compressed: the signed bytes are a gzip stream of the file the name's digest is of. */
  readonly gzip: boolean;
}

/** The most a compressed disk may expand to (8 GiB, about four times the root disk). The signed name carries no raw length, so this bounds a decompression bomb. */
export const MAX_RAW_BYTES = 8 * 1024 * 1024 * 1024;

/** The one listed path matching `pattern`, with the sha256 its name carries. Zero or several is a refusal that names the file, never a digest. */
function pickOne(paths: readonly string[], pattern: RegExp, label: string): Pick1 {
  const found = paths.flatMap((p) => {
    const m = p.match(pattern);
    // the patterns only match 64 lower-case hex digits
    return m !== null ? [{ path: p, sha256: m[1]!, gzip: m[2] !== undefined }] : [];
  });
  if (found.length === 0) throw new CliError(`install: ${label} is not listed in the signed release metadata`);
  if (found.length > 1) throw new CliError(`install: ${label} is listed more than once in the signed release metadata`);
  return found[0]!;
}

export interface Selection {
  readonly binaries: Readonly<Record<BinaryName, Pick1>>;
  readonly templates: Readonly<Record<string, Readonly<Record<TemplateKind, Pick1>>>>;
}

/** Chooses this architecture's three binaries and each template's kernel and root disk from a verified listing. Pure. */
export function selectTargets(paths: readonly string[], arch: Arch, templates: readonly string[] = TEMPLATES): Selection {
  if (!(ARCHES as readonly string[]).includes(arch)) throw new CliError("install: unknown architecture", 2);
  if (templates.length === 0) throw new CliError("install: no template was asked for", 2);
  for (const id of templates) {
    if (!/^[a-z][a-z0-9-]{0,30}$/.test(id)) throw new CliError("install: a template name is not a plain lower-case name", 2);
  }
  const binaries = Object.fromEntries(BINARIES.map((b) => [b, pickOne(paths, new RegExp(`^${b}-${arch}-([0-9a-f]{64})$`), `the ${b} for ${arch}`)])) as Record<BinaryName, Pick1>;
  const picked: Record<string, Record<TemplateKind, Pick1>> = {};
  for (const id of templates) {
    const kinds = Object.fromEntries(TEMPLATE_KINDS.map((k) => [k, pickOne(paths, new RegExp(`^vm-${id}-[0-9a-f]{12}/${k}-${arch}-([0-9a-f]{64})${k === "rootfs" ? "(\\.gz)?" : ""}$`), `the ${k} of template ${id} for ${arch}`)])) as Record<TemplateKind, Pick1>;
    picked[id] = kinds;
  }
  return { binaries, templates: picked };
}

/** A fresh directory only this user can enter: `mkdtemp` makes it 0700 and owned by the caller, and the name is unpredictable. */
function makeStagingDir(root: string): string {
  return mkdtempSync(path.join(root, "fx-vm-bundle-"));
}

/** Passes bytes through, counting and hashing them; refuses more than `limit`. */
class Tally extends Transform {
  readonly hash = createHash("sha256");
  length = 0;
  constructor(private readonly limit: number) {
    super();
  }
  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null, data?: Buffer) => void): void {
    this.length += chunk.length;
    if (this.length > this.limit) {
      done(new Error("too large"));
      return;
    }
    this.hash.update(chunk);
    done(null, chunk);
  }
}

/**
 * Copies `from` (a final symlink is refused) to a NEW file `to` (O_EXCL, 0600) in pieces, decompressing when `gzip`, and returns the
 * digests of both sides and the length written. Memory stays flat whatever the size. A failure leaves nothing at `to`.
 */
async function copyStreaming(from: string, to: string, gzip: boolean, limit: number): Promise<{ signedSha256: string; rawSha256: string; length: number }> {
  const fd = openSync(from, constants.O_RDONLY | constants.O_NOFOLLOW);
  const signed = new Tally(Number.MAX_SAFE_INTEGER);
  const raw = new Tally(limit);
  try {
    // the read stream owns the descriptor and closes it when it ends or fails
    const source = createReadStream(from, { fd, autoClose: true });
    const sink = createWriteStream(to, { flags: "wx", mode: 0o600 });
    if (gzip) await pipeline(source, signed, createGunzip(), raw, sink);
    else await pipeline(source, signed, raw, sink);
  } catch (error) {
    rmSync(to, { force: true });
    throw error;
  }
  return { signedSha256: signed.hash.digest("hex"), rawSha256: raw.hash.digest("hex"), length: raw.length };
}

/** Writes a new file; O_EXCL refuses anything already at the path, a symlink, hard link or file alike. */
function writeNew(file: string, bytes: Buffer): void {
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    writeFileSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
}

/** Downloads one listed file through the verifying client and stages a copy whose bytes are hashed again (decompressed first, for a compressed disk). */
async function stageOne(tuf: StageOptions["tuf"], pick: Pick1, to: string, dest: string, label: string, maxRawBytes: number): Promise<StagedFile> {
  const got = await tuf.fetchTarget(pick.path);
  if (!got.ok) throw new CliError(`install: ${label} could not be downloaded and verified (${got.state})`);
  // A plain file: the name carries the digest and the metadata carries the digest, and they must agree. A compressed file's signed digest
  // is of the compressed bytes and the name's digest is of the raw disk, which is checked after decompression, below.
  if (!pick.gzip && got.sha256 !== pick.sha256) throw new CliError(`install: ${label} does not match the digest in its signed name`);
  let copied;
  try {
    copied = await copyStreaming(got.file, to, pick.gzip, maxRawBytes);
  } catch (error) {
    // something already at the staging path (a planted link or file) is reported as it is: it is not a damaged download
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error;
    // fx-swallow-ok: the stream's error text can carry a path; the refusal names the file and what was being done
    throw new CliError(`install: ${label} could not be ${pick.gzip ? "decompressed and " : ""}staged`);
  } finally {
    rmSync(got.file, { force: true });
  }
  if ((pick.gzip && copied.signedSha256 !== got.sha256) || copied.rawSha256 !== pick.sha256) {
    rmSync(to, { force: true });
    throw new CliError(`install: ${label} does not match the signed length and hash`);
  }
  return { file: to, sha256: pick.sha256, length: copied.length, dest };
}

/**
 * Selects, downloads, verifies and stages the bundle. On any failure the staging directory is removed and a CliError (exit 1, or 2 for a
 * bad request) is thrown; nothing has been installed and nothing privileged has run.
 */
export async function stageBundle(options: StageOptions): Promise<StagedBundle> {
  const listing = await options.tuf.listTargets();
  if (!listing.ok) {
    const state = /^[a-z_]{1,20}$/.test(listing.state) ? listing.state : "unverified";
    throw new CliError(`install: the signed release metadata could not be verified (${state})`);
  }
  const selection = selectTargets(listing.paths, options.arch, options.templates);
  const maxRawBytes = options.maxRawBytes ?? MAX_RAW_BYTES;
  const dir = makeStagingDir(options.tmpRoot ?? tmpdir());
  try {
    const binaries = {} as Record<BinaryName, StagedFile>;
    const dests: Record<BinaryName, string> = { vmhelper: LAYOUT.helperBinary, jailer: LAYOUT.jailerBinary, firecracker: LAYOUT.firecrackerBinary };
    for (const name of BINARIES) binaries[name] = await stageOne(options.tuf, selection.binaries[name], path.join(dir, name), dests[name], `the ${name}`, maxRawBytes);
    const templates: Record<string, Record<TemplateKind, StagedFile>> = {};
    const manifest: Record<string, Record<TemplateKind, string>> = {};
    for (const [id, kinds] of Object.entries(selection.templates)) {
      mkdirSync(path.join(dir, "templates", id), { recursive: true, mode: 0o700 });
      const staged = {} as Record<TemplateKind, StagedFile>;
      for (const kind of TEMPLATE_KINDS) staged[kind] = await stageOne(options.tuf, kinds[kind], path.join(dir, "templates", id, kind), path.posix.join(LAYOUT.templateDir, id, kind), `the ${kind} of template ${id}`, maxRawBytes);
      templates[id] = staged;
      manifest[id] = { kernel: staged.kernel.sha256, rootfs: staged.rootfs.sha256 };
    }
    const text = `${JSON.stringify(manifest, null, 2)}\n`;
    const manifestFile = path.join(dir, "template-manifest.json");
    writeNew(manifestFile, Buffer.from(text));
    return { dir, arch: options.arch, binaries, templates, manifest: { file: manifestFile, text, dest: LAYOUT.templateManifest }, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
