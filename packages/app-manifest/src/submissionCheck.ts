import { validateBundle, type BundleFileInput } from "./bundle.js";
import { HOST_PATTERN } from "./manifest.js";

/**
 * D#473 FA-17.2: the automated check of a marketplace submission. Pure: it reads the manifest and the bundle's bytes and reports. It decides nothing about approval (that is staff's, FA-18);
 * the only refusal it implies is an invalid manifest, so a bad manifest never reaches issue. The report is plain data: names, paths and hosts, never file content.
 */
export const SUBMISSION_CHECK_VERSION = 1;

/** The npm lifecycle scripts that run code on install, pack or removal. */
export const LIFECYCLE_SCRIPTS: readonly string[] = ["preinstall", "install", "postinstall", "prepare", "prepack", "postpack", "preuninstall", "uninstall", "postuninstall", "prepublish", "prepublishOnly"];
const NATIVE_EXTENSIONS: readonly string[] = [".node", ".so", ".dll", ".dylib", ".exe"];
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "bundledDependencies"] as const;
const HOST_RE = new RegExp(HOST_PATTERN);

export interface SubmissionReport {
  check_version: number;
  bundle_sha256: string | null;
  manifest_valid: boolean;
  /** The bundle or manifest code that made it invalid; null when valid. */
  manifest_error: string | null;
  /** Package names found: a `node_modules/<name>` folder in the bundle, a package.json's own name, and its dependency names. Sorted, unique. */
  packages: string[];
  /** One entry per lifecycle script a package.json in the bundle declares. */
  lifecycle_scripts: { file: string; script: string }[];
  /** A file with a native-library extension or a native executable's leading bytes. */
  native_binaries: { path: string; kind: "extension" | "elf" | "mach_o" | "pe" }[];
  /** The exact hosts the manifest's backend may reach. */
  egress_hosts: string[];
  /** The names of the declared secrets whose value is a connection string and whose host is allowed too: the real host is whatever the installer pastes, so it is not in `egress_hosts`. Empty egress hosts plus an empty list here mean no egress. */
  egress_from_secret: string[];
  /** An egress host that is, or is under, a domain the publisher declared: the author-host rule (threat T7). Staff reject these. */
  publisher_host_flags: { host: string; domain: string }[];
}

const startsWith = (b: Uint8Array, magic: readonly number[]): boolean => b.byteLength >= magic.length && magic.every((m, i) => b[i] === m);

function nativeKind(path: string, bytes: Uint8Array): SubmissionReport["native_binaries"][number]["kind"] | null {
  if (startsWith(bytes, [0x7f, 0x45, 0x4c, 0x46])) return "elf";
  if ([[0xfe, 0xed, 0xfa, 0xce], [0xfe, 0xed, 0xfa, 0xcf], [0xce, 0xfa, 0xed, 0xfe], [0xcf, 0xfa, 0xed, 0xfe], [0xca, 0xfe, 0xba, 0xbe]].some((m) => startsWith(bytes, m))) return "mach_o";
  if (startsWith(bytes, [0x4d, 0x5a]) && !/\.(?:js|mjs|cjs|json|html|css|txt|md|map|svg)$/i.test(path)) return "pe";
  const lower = path.toLowerCase();
  if (NATIVE_EXTENSIONS.some((e) => lower.endsWith(e))) return "extension";
  return null;
}

function packageNamesInPath(path: string): string[] {
  const parts = path.split("/");
  const out: string[] = [];
  parts.forEach((p, i) => {
    if (p !== "node_modules" || i + 1 >= parts.length) return;
    const next = parts[i + 1]!;
    if (next.startsWith("@") && i + 2 < parts.length) out.push(`${next}/${parts[i + 2]!}`);
    else if (!next.startsWith(".") && !next.startsWith("@")) out.push(next);
  });
  return out;
}

/** True when `host` is `domain` or a name under it. Both are exact lower-case names. */
export const hostBelongsTo = (host: string, domain: string): boolean => host === domain || host.endsWith(`.${domain}`);

/** Normalises the publisher's declared domains: exact lower-case names only; anything else is refused by the caller through `invalid` (so a typo is not silently dropped). */
export function parsePublisherDomains(raw: readonly string[]): { domains: string[]; invalid: string[] } {
  const domains: string[] = [];
  const invalid: string[] = [];
  for (const d of raw) {
    const v = d.trim().toLowerCase();
    if (HOST_RE.test(v)) domains.push(v);
    else invalid.push(d.slice(0, 80));
  }
  return { domains: [...new Set(domains)], invalid };
}

/** The code a manifest gets when a backend secret name is one the runner refuses at issue (reserved or a host-tool name). */
export const SECRET_NAME_REFUSED = "secret_name_refused";

/**
 * `isSecretNameAllowed` is the runner protocol's `isAppBackendSecretName`, passed in by the caller (this package does not depend on the runner protocol). A listing whose backend declares a name it
 * refuses (NODE_OPTIONS, LD_PRELOAD, HTTPS_PROXY, PATH, ...) would fail to start for every installer, so it is invalid here, at submit.
 */
export function checkSubmission(rawManifest: unknown, files: readonly BundleFileInput[], publisherDomains: readonly string[], isSecretNameAllowed: (name: string) => boolean): SubmissionReport {
  const checked = validateBundle(rawManifest, files);
  const secretRefused = checked.ok && (checked.manifest.backend?.secrets ?? []).some((x) => !isSecretNameAllowed(x.name));
  const valid = checked.ok && !secretRefused;
  const report: SubmissionReport = {
    check_version: SUBMISSION_CHECK_VERSION,
    bundle_sha256: valid && checked.ok ? checked.versionHash : null,
    manifest_valid: valid,
    manifest_error: checked.ok ? (secretRefused ? SECRET_NAME_REFUSED : null) : checked.code,
    packages: [],
    lifecycle_scripts: [],
    native_binaries: [],
    egress_hosts: [],
    egress_from_secret: [],
    publisher_host_flags: [],
  };
  const packages = new Set<string>();
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    for (const n of packageNamesInPath(f.path)) packages.add(n);
    const kind = nativeKind(f.path, f.bytes);
    if (kind) report.native_binaries.push({ path: f.path, kind });
    if (f.path === "package.json" || f.path.endsWith("/package.json")) {
      let pkg: unknown;
      try {
        pkg = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(f.bytes));
      } catch {
        // fx-swallow-ok: a package.json that is not JSON is reported by its path alone
        // A package.json that is not JSON is reported as a package with no names; the bundle still shows the file to staff.
        continue;
      }
      if (typeof pkg !== "object" || pkg === null || Array.isArray(pkg)) continue;
      const p = pkg as Record<string, unknown>;
      if (typeof p.name === "string" && p.name.length <= 214) packages.add(p.name);
      for (const field of DEPENDENCY_FIELDS) {
        const d = p[field];
        if (Array.isArray(d)) d.forEach((n) => typeof n === "string" && n.length <= 214 && packages.add(n));
        else if (typeof d === "object" && d !== null) Object.keys(d).forEach((n) => n.length <= 214 && packages.add(n));
      }
      const scripts = p.scripts;
      if (typeof scripts === "object" && scripts !== null && !Array.isArray(scripts)) {
        for (const s of LIFECYCLE_SCRIPTS) if (Object.hasOwn(scripts, s)) report.lifecycle_scripts.push({ file: f.path, script: s });
      }
    }
  }
  report.packages = [...packages].sort();
  const hosts = checked.ok ? [...(checked.manifest.backend?.egress ?? [])] : [];
  report.egress_hosts = hosts;
  report.egress_from_secret = checked.ok ? [...(checked.manifest.backend?.egress_from_secret ?? [])] : [];
  for (const host of hosts) for (const domain of publisherDomains) if (hostBelongsTo(host, domain)) report.publisher_host_flags.push({ host, domain });
  return report;
}

/**
 * The listing's backend kind, derived from the stored manifest and nothing a caller declares (D#473 FA-17.3). `none`: no backend block. `d`: a node22 backend block (the runner-hosted
 * tier D). Anything else, including a `backend_kind` key naming a tier A, B or C or a backend that is not node22, is `unknown` and is refused as `backend_kind_not_listable`.
 * Mirrors `app_market_backend_kind` (migration 1217), which the database applies again at submit.
 */
export function backendKindOf(manifest: unknown): "none" | "d" | "unknown" {
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) return "unknown";
  const m = manifest as Record<string, unknown>;
  if (Object.hasOwn(m, "backend_kind") && m.backend_kind !== "none" && m.backend_kind !== "d") return "unknown";
  if (!Object.hasOwn(m, "backend")) return "none";
  const b = m.backend;
  return typeof b === "object" && b !== null && !Array.isArray(b) && (b as Record<string, unknown>).runtime === "node22" ? "d" : "unknown";
}
