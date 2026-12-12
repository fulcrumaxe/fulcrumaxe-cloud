import { createHash } from "node:crypto";
import { effectiveEgress, providerById, summarize, type ConnectionSummary } from "@fx/app-connections";
import { PATH_MAX_LENGTH, PATH_PATTERN, manifestSchema, type AppManifest } from "./manifest.js";

/** Caps per stored version: front end 5 MB, backend 20 MB, 200 files, 2 MB per file. */
export const BUNDLE_LIMITS = {
  frontendBytes: 5 * 1024 * 1024,
  backendBytes: 20 * 1024 * 1024,
  files: 200,
  fileBytes: 2 * 1024 * 1024,
} as const;

/** Files under this folder are the backend; everything else is the front end. */
export const BACKEND_DIR = "server-dist/";

export type BundleErrorCode =
  | "manifest_invalid"
  | "manifest_unknown_field"
  | "manifest_unknown_scope"
  | "manifest_name_missing"
  | "connections_need_backend"
  | "manifest_unknown_provider"
  | "manifest_unknown_connection_scope"
  | "path_traversal"
  | "path_absolute"
  | "path_invalid"
  | "path_reserved"
  | "path_duplicate"
  | "bundle_too_many_files"
  | "bundle_file_too_large"
  | "bundle_frontend_too_large"
  | "bundle_backend_too_large"
  | "entry_missing"
  | "backend_not_declared"
  | "backend_entry_missing";

export interface BundleFileInput {
  path: string;
  bytes: Uint8Array;
}
export interface BundleFile {
  path: string;
  sha256: string;
  size: number;
  contentType: string;
}
export type BundleResult =
  | { ok: true; manifest: AppManifest; files: BundleFile[]; versionHash: string; effectiveEgress: string[]; connections: ConnectionSummary[] }
  | { ok: false; code: BundleErrorCode; detail: string };

export const sha256Hex = (b: Uint8Array | string): string => createHash("sha256").update(b).digest("hex");

const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json",
  map: "application/json",
  txt: "text/plain; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  wasm: "application/wasm",
};

/** The type a file is served with, decided by its path alone (never by what the author declares). */
export function contentTypeFor(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const ext = base.includes(".") ? base.slice(base.lastIndexOf(".") + 1).toLowerCase() : "";
  return TYPES[ext] ?? "application/octet-stream";
}

/** Keys sorted at every level, no whitespace: the same manifest always gives the same bytes. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

const byPath = (a: { path: string }, b: { path: string }): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/**
 * The version hash: sha256 over one line per file, `<sha256><two spaces><path>\n`, sorted by path, where the list also holds the
 * manifest as `manifest.json` (its canonical JSON). A changed byte, a renamed file or a changed scope therefore changes the hash.
 */
export function versionHashOf(manifest: AppManifest, files: readonly { path: string; sha256: string }[]): string {
  const all = [{ path: "manifest.json", sha256: sha256Hex(canonicalJson(manifest)) }, ...files].sort(byPath);
  return sha256Hex(all.map((f) => `${f.sha256}  ${f.path}\n`).join(""));
}

const PATH_RE = new RegExp(PATH_PATTERN);

function pathProblem(p: string): BundleErrorCode | null {
  if (p.startsWith("/") || p.startsWith("\\") || /^[A-Za-z]:/.test(p)) return "path_absolute";
  if (p.split(/[/\\]/).includes("..")) return "path_traversal";
  if (p.length === 0 || p.length > PATH_MAX_LENGTH || !PATH_RE.test(p)) return "path_invalid";
  return null;
}

function checkManifest(raw: unknown): { manifest: AppManifest } | { code: BundleErrorCode; detail: string } {
  const r = manifestSchema.safeParse(raw);
  if (r.success) return { manifest: r.data };
  const issue = r.error.issues[0]!;
  const at = issue.path.join(".");
  if (issue.code === "unrecognized_keys") return { code: "manifest_unknown_field", detail: `unknown field ${issue.keys.join(", ")}${at ? ` in ${at}` : ""}` };
  if (issue.path[0] === "scopes" && issue.path.length === 2) return { code: "manifest_unknown_scope", detail: "a requested scope is not one this system offers" };
  if (issue.path[0] === "connections" && issue.message === "connections_need_backend") return { code: "connections_need_backend", detail: "connections need a backend block: tokens are only given to a backend" };
  if (issue.path[0] === "connections" && issue.path.length >= 2 && Array.isArray((raw as { connections?: unknown })?.connections)) {
    const c = (raw as { connections: unknown[] }).connections[Number(issue.path[1])] as { provider?: unknown; scopes?: unknown } | undefined;
    const p = typeof c?.provider === "string" ? providerById(c.provider) : undefined;
    if (c && typeof c === "object" && !p) return { code: "manifest_unknown_provider", detail: "a connection names a service this system does not offer" };
    if (p && Array.isArray(c?.scopes) && c.scopes.some((x) => typeof x !== "string" || !p.scopes.some((y) => y.id === x))) return { code: "manifest_unknown_connection_scope", detail: `a connection asks ${p.name} for a permission this system does not offer` };
  }
  if (issue.path[0] === "name" && issue.path.length === 1 && issue.code === "invalid_type") return { code: "manifest_name_missing", detail: "the manifest has no name" };
  return { code: "manifest_invalid", detail: `${at || "manifest"}: ${issue.message}` };
}

/** Checks a manifest and its files against the schema and the caps. Pure: it stores nothing. */
export function validateBundle(rawManifest: unknown, inputs: readonly BundleFileInput[]): BundleResult {
  const m = checkManifest(rawManifest);
  if ("code" in m) return { ok: false, code: m.code, detail: m.detail };
  const manifest = m.manifest;

  if (inputs.length > BUNDLE_LIMITS.files) return { ok: false, code: "bundle_too_many_files", detail: `more than ${BUNDLE_LIMITS.files} files` };
  const seen = new Set<string>();
  const files: BundleFile[] = [];
  let front = 0;
  let back = 0;
  for (const f of inputs) {
    const bad = pathProblem(f.path);
    if (bad) return { ok: false, code: bad, detail: `file path ${JSON.stringify(f.path.slice(0, 80))} is not allowed` };
    if (f.path === "manifest.json") return { ok: false, code: "path_reserved", detail: "manifest.json is not a bundle file" };
    const key = f.path.toLowerCase();
    if (seen.has(key)) return { ok: false, code: "path_duplicate", detail: `${f.path} appears twice` };
    seen.add(key);
    if (f.bytes.byteLength > BUNDLE_LIMITS.fileBytes) return { ok: false, code: "bundle_file_too_large", detail: `${f.path} is over ${BUNDLE_LIMITS.fileBytes} bytes` };
    const lower = f.path.toLowerCase();
    // Any casing of the backend folder counts as backend; only the exact spelling is accepted, so the size split cannot be dodged.
    if (lower.startsWith(BACKEND_DIR) && !f.path.startsWith(BACKEND_DIR)) return { ok: false, code: "path_invalid", detail: `${BACKEND_DIR} must be spelled in lower case` };
    if (f.path.startsWith(BACKEND_DIR)) back += f.bytes.byteLength;
    else front += f.bytes.byteLength;
    files.push({ path: f.path, sha256: sha256Hex(f.bytes), size: f.bytes.byteLength, contentType: contentTypeFor(f.path) });
  }
  if (front > BUNDLE_LIMITS.frontendBytes) return { ok: false, code: "bundle_frontend_too_large", detail: `front end files total over ${BUNDLE_LIMITS.frontendBytes} bytes` };
  if (back > BUNDLE_LIMITS.backendBytes) return { ok: false, code: "bundle_backend_too_large", detail: `backend files total over ${BUNDLE_LIMITS.backendBytes} bytes` };

  if (manifest.entry.toLowerCase().startsWith(BACKEND_DIR) || !seen.has(manifest.entry.toLowerCase())) return { ok: false, code: "entry_missing", detail: "the entry file is not a front end file in the bundle" };
  if (back > 0 && !manifest.backend) return { ok: false, code: "backend_not_declared", detail: `files under ${BACKEND_DIR} need a backend block` };
  if (manifest.backend && (!manifest.backend.entry.startsWith(BACKEND_DIR) || !seen.has(manifest.backend.entry.toLowerCase())))
    return { ok: false, code: "backend_entry_missing", detail: `the backend entry must be a file under ${BACKEND_DIR}` };

  files.sort(byPath);
  // The implied API hosts are the catalogue's, never the author's. Without a backend there is nothing to reach them from, so the list is empty.
  const connections = manifest.connections ?? [];
  const egress = manifest.backend ? effectiveEgress(manifest.backend.egress, connections) : [];
  return { ok: true, manifest, files, versionHash: versionHashOf(manifest, files), effectiveEgress: egress, connections: connections.map(summarize) };
}
