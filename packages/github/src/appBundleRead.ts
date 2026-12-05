import { BACKEND_DIR, BUNDLE_LIMITS, type BundleFileInput } from "@fx/app-manifest";
import type { RepoTreeSource } from "./repoTreeSource.js";

/**
 * D#473 FA-10a: reads an app's folder from a connected repository at ONE exact commit, through a `repo_map` source (tree + blob bytes only; nothing
 * is read by path or by branch). The answer feeds `validateBundle` (@fx/app-manifest): `manifest` is the parsed `manifest.json` at the folder's root
 * and `files` are every other file in the folder, with paths relative to it. Pure apart from the source's reads.
 *
 * Refuses, with a named code and no file content in the detail:
 *   path_escape      `appPath` is empty, absolute, holds `.`/`..`/empty segments, a backslash, a percent escape or anything but plain printable ASCII
 *   tree_unavailable GitHub has no tree for the commit
 *   tree_truncated   GitHub cut the listing, so the folder cannot be known whole
 *   symlink_entry    any symlink in the folder, or at/above the folder itself
 *   submodule_entry  any submodule (a commit entry) in the folder, or at/above the folder itself
 *   entry_mode_invalid  a file whose mode is neither 100644 nor 100755 (or unreported): fail closed
 *   bundle_too_many_files / bundle_file_too_large / bundle_frontend_too_large / bundle_backend_too_large   the caps of BUNDLE_LIMITS. The totals are summed from the sizes the tree reports BEFORE any file is read,
 *                    and again from the bytes actually read, so a tree that under-reports cannot make the cloud read more than the cap. The manifest counts toward the per-file cap only.
 *   tree_entry_invalid   GitHub sent an entry that could not be parsed (nothing is guessed about it)
 *   manifest_missing / manifest_not_json            no readable manifest.json at the folder's root
 *   blob_unreadable  a listed file could not be read as the size GitHub reported
 */
export type AppBundleReadCode = "path_escape" | "tree_unavailable" | "tree_truncated" | "symlink_entry" | "submodule_entry" | "entry_mode_invalid" | "bundle_too_many_files" | "bundle_file_too_large" | "bundle_frontend_too_large" | "bundle_backend_too_large" | "tree_entry_invalid" | "manifest_missing" | "manifest_not_json" | "blob_unreadable";
export type AppBundleReadResult = { ok: true; manifest: unknown; files: BundleFileInput[] } | { ok: false; code: AppBundleReadCode; detail: string };

const SHA_RE = /^[0-9a-f]{40}$/;
const SEGMENT_RE = /^[\x21-\x7e]+$/; // printable ASCII, no space, no control character
const fail = (code: AppBundleReadCode, detail: string): AppBundleReadResult => ({ ok: false, code, detail });

/** True when `appPath` is a plain relative folder path: segments of printable ASCII, none empty, `.`, `..`, or holding `\` or `%`. */
export function appPathIsSafe(appPath: string): boolean {
  if (appPath.length === 0 || appPath.length > 400) return false;
  return appPath.split("/").every((s) => SEGMENT_RE.test(s) && s !== "." && s !== ".." && !s.includes("\\") && !s.includes("%") && !s.includes(":"));
}

export async function readAppBundleAtCommit(source: Pick<RepoTreeSource, "treeChecked" | "blobBytes">, commit: string, appPath: string): Promise<AppBundleReadResult> {
  if (!appPathIsSafe(appPath)) return fail("path_escape", "the app path is not a plain relative folder path");
  if (!SHA_RE.test(commit)) return fail("tree_unavailable", "the commit is not a 40 hex id");
  const tree = await source.treeChecked(commit);
  if (!tree) return fail("tree_unavailable", "GitHub has no tree for that commit");
  if (tree.truncated) return fail("tree_truncated", "the repository listing was cut by GitHub");
  if (tree.dropped > 0) return fail("tree_entry_invalid", "GitHub sent an entry that could not be read");

  const prefix = `${appPath}/`;
  // A link at the folder or any ancestor would redirect the whole folder elsewhere.
  const ancestors = new Set<string>();
  for (let i = appPath.indexOf("/"); i !== -1; i = appPath.indexOf("/", i + 1)) ancestors.add(appPath.slice(0, i));
  ancestors.add(appPath);

  const found: { rel: string; sha: string; size: number | undefined }[] = [];
  for (const e of tree.entries) {
    const inside = e.path.startsWith(prefix);
    if (!inside && !ancestors.has(e.path)) continue;
    if (e.type === "commit" || e.mode === "160000") return fail("submodule_entry", "the app folder holds or sits under a submodule");
    if (e.mode === "120000") return fail("symlink_entry", "the app folder holds or sits under a symlink");
    if (!inside || e.type === "tree") continue;
    if (e.mode !== "100644" && e.mode !== "100755") return fail("entry_mode_invalid", "a file in the app folder has an unexpected mode");
    found.push({ rel: e.path.slice(prefix.length), sha: e.sha, size: e.size });
  }

  const manifestEntry = found.find((f) => f.rel === "manifest.json");
  if (!manifestEntry) return fail("manifest_missing", "the app folder has no manifest.json at its root");
  const others = found.filter((f) => f !== manifestEntry);
  if (others.length > BUNDLE_LIMITS.files) return fail("bundle_too_many_files", `more than ${BUNDLE_LIMITS.files} files`);
  for (const f of found) if (f.size !== undefined && f.size > BUNDLE_LIMITS.fileBytes) return fail("bundle_file_too_large", `a file is over ${BUNDLE_LIMITS.fileBytes} bytes`);

  // The same split as validateBundle: any casing of the backend folder counts as backend here (validateBundle then refuses the casing itself).
  const total = { front: 0, back: 0 };
  const add = (rel: string, n: number): AppBundleReadResult | null => {
    total[rel.toLowerCase().startsWith(BACKEND_DIR) ? "back" : "front"] += n;
    if (total.front > BUNDLE_LIMITS.frontendBytes) return fail("bundle_frontend_too_large", `front end files total over ${BUNDLE_LIMITS.frontendBytes} bytes`);
    if (total.back > BUNDLE_LIMITS.backendBytes) return fail("bundle_backend_too_large", `backend files total over ${BUNDLE_LIMITS.backendBytes} bytes`);
    return null;
  };
  for (const f of others) {
    const over = add(f.rel, f.size ?? 0);
    if (over) return over;
  }
  total.front = 0;
  total.back = 0;

  const mBytes = await source.blobBytes(manifestEntry.sha, BUNDLE_LIMITS.fileBytes);
  if (!mBytes) return fail("blob_unreadable", "manifest.json could not be read");
  let manifest: unknown;
  try {
    manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(mBytes));
  } catch {
    // fx-swallow-ok: a manifest that is not UTF-8 JSON is the named refusal below, never its content
    return fail("manifest_not_json", "manifest.json is not valid JSON");
  }

  const files: BundleFileInput[] = [];
  for (const f of others.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))) {
    const bytes = await source.blobBytes(f.sha, BUNDLE_LIMITS.fileBytes);
    if (!bytes) return fail("blob_unreadable", "a bundle file could not be read");
    const over = add(f.rel, bytes.byteLength);
    if (over) return over;
    files.push({ path: f.rel, bytes });
  }
  return { ok: true, manifest, files };
}
