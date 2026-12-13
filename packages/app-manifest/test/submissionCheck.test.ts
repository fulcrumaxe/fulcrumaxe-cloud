import { describe, expect, it } from "vitest";
import { SECRET_NAME_REFUSED, backendKindOf, checkSubmission, hostBelongsTo, parsePublisherDomains, validateBundle, type BundleFileInput } from "../src/index.js";

/** D#473 FA-17.2: the automated check reports each defect, over fixtures that carry exactly that defect. */
const enc = (s: string | number[]): Uint8Array => (typeof s === "string" ? new TextEncoder().encode(s) : Uint8Array.from(s));
const manifest = { manifest_version: 1, name: "Board", version: "1.0.0", entry: "index.html", scopes: ["engine:timeline:read"] };
const withBackend = (egress: string[]) => ({ ...manifest, backend: { runtime: "node22", entry: "server-dist/main.js", secrets: [], egress, egress_from_secret: [], data_mb: 10 } });
/** The worker passes the runner protocol's `isAppBackendSecretName`; this stand-in refuses the same reserved forms the real one does. */
const allow = (name: string): boolean => !/^(?:PATH|HOME|HTTPS?_PROXY|NODE_|LD_)/i.test(name);
const withSecrets = (secrets: string[], egress_from_secret: string[], egress: string[] = []) => ({
  ...manifest,
  backend: { runtime: "node22", entry: "server-dist/main.js", secrets: secrets.map((name) => ({ name, label: name })), egress, egress_from_secret, data_mb: 10 },
});
const base = (): BundleFileInput[] => [{ path: "index.html", bytes: enc("<html></html>") }];
const server = (extra: BundleFileInput[] = []): BundleFileInput[] => [...base(), { path: "server-dist/main.js", bytes: enc("console.log(1)") }, ...extra];

describe("checkSubmission", () => {
  it("a clean bundle reports valid, with the bundle's own hash and nothing flagged", () => {
    const r = checkSubmission(manifest, base(), [], allow);
    const v = validateBundle(manifest, base());
    expect(v.ok && r.bundle_sha256 === v.versionHash).toBe(true);
    expect(r).toMatchObject({ manifest_valid: true, manifest_error: null, packages: [], lifecycle_scripts: [], native_binaries: [], egress_hosts: [], egress_from_secret: [], publisher_host_flags: [] });
  });

  it("an invalid manifest is reported with the bundle's code and no hash", () => {
    const r = checkSubmission({ ...manifest, scopes: ["nope:nope"] }, base(), [], allow);
    expect(r).toMatchObject({ manifest_valid: false, manifest_error: "manifest_unknown_scope", bundle_sha256: null });
    expect(checkSubmission({ ...manifest, extra: 1 }, base(), [], allow).manifest_error).toBe("manifest_unknown_field");
  });

  it("lists bundled package names from node_modules folders (plain and scoped), package.json names and dependency names", () => {
    const r = checkSubmission(withBackend([]), server([
      { path: "server-dist/node_modules/left-pad/index.js", bytes: enc("x") },
      { path: "server-dist/node_modules/@scope/pkg/index.js", bytes: enc("x") },
      { path: "server-dist/package.json", bytes: enc(JSON.stringify({ name: "app-server", dependencies: { express: "1" }, optionalDependencies: { fsevents: "2" } })) },
    ]), [], allow);
    expect(r.packages).toEqual(["@scope/pkg", "app-server", "express", "fsevents", "left-pad"]);
  });

  it("reports each lifecycle script a package.json declares, and not an ordinary script", () => {
    const r = checkSubmission(withBackend([]), server([{ path: "server-dist/package.json", bytes: enc(JSON.stringify({ scripts: { postinstall: "node x", build: "tsc", prepare: "y" } })) }]), [], allow);
    expect(r.lifecycle_scripts).toEqual([{ file: "server-dist/package.json", script: "postinstall" }, { file: "server-dist/package.json", script: "prepare" }]);
  });

  it("reports native binaries by extension and by leading bytes, and not a JavaScript file that starts with MZ", () => {
    const r = checkSubmission(withBackend([]), server([
      { path: "server-dist/a.node", bytes: enc("not really") },
      { path: "server-dist/elf-no-ext", bytes: enc([0x7f, 0x45, 0x4c, 0x46, 1]) },
      { path: "server-dist/macho", bytes: enc([0xcf, 0xfa, 0xed, 0xfe, 0]) },
      { path: "server-dist/win", bytes: enc([0x4d, 0x5a, 0x90]) },
      { path: "server-dist/mz.js", bytes: enc("MZ is a name") },
    ]), [], allow);
    expect(r.native_binaries).toEqual([
      { path: "server-dist/a.node", kind: "extension" },
      { path: "server-dist/elf-no-ext", kind: "elf" },
      { path: "server-dist/macho", kind: "mach_o" },
      { path: "server-dist/win", kind: "pe" },
    ]);
  });

  it("reports the declared egress hosts, and flags one that is, or is under, a publisher domain (exact names, not suffix text)", () => {
    const m = withBackend(["api.example.com", "example.com", "notexample.com", "cdn.other.org"]);
    const r = checkSubmission(m, server(), ["example.com"], allow);
    expect(r.egress_hosts).toEqual(["api.example.com", "example.com", "notexample.com", "cdn.other.org"]);
    expect(r.publisher_host_flags).toEqual([{ host: "api.example.com", domain: "example.com" }, { host: "example.com", domain: "example.com" }]);
    expect(checkSubmission(m, server(), [], allow).publisher_host_flags).toEqual([]);
  });

  it("a backend secret name the caller's rule refuses makes the manifest invalid with a stable code, and the report carries no hash", () => {
    for (const name of ["NODE_OPTIONS", "LD_PRELOAD", "HTTPS_PROXY", "PATH", "NODE_EXTRA"]) {
      const r = checkSubmission(withSecrets([name], []), server(), [], allow);
      expect(r, name).toMatchObject({ manifest_valid: false, manifest_error: SECRET_NAME_REFUSED, bundle_sha256: null });
    }
    expect(SECRET_NAME_REFUSED).toBe("secret_name_refused");
    // an allowed name stays valid
    expect(checkSubmission(withSecrets(["API_TOKEN"], []), server(), [], allow)).toMatchObject({ manifest_valid: true, manifest_error: null });
  });

  it("reports the secret names whose value is a connection string: a backend with only egress_from_secret is not shown as no egress", () => {
    const r = checkSubmission(withSecrets(["TARGET", "OTHER"], ["TARGET"]), server(), [], allow);
    expect(r).toMatchObject({ manifest_valid: true, egress_hosts: [], egress_from_secret: ["TARGET"] });
    expect(checkSubmission(withSecrets(["TARGET"], [], ["api.example.com"]), server(), [], allow)).toMatchObject({ egress_hosts: ["api.example.com"], egress_from_secret: [] });
    expect(checkSubmission(manifest, base(), [], allow).egress_from_secret).toEqual([]);
  });

  it("hostBelongsTo and parsePublisherDomains agree on the name rules", () => {
    expect(hostBelongsTo("a.b.com", "b.com")).toBe(true);
    expect(hostBelongsTo("xb.com", "b.com")).toBe(false);
    expect(parsePublisherDomains([" Example.COM ", "example.com", "*.bad.com", "1.2.3.4", "localhost"])).toEqual({ domains: ["example.com"], invalid: ["*.bad.com", "1.2.3.4", "localhost"] });
  });

  it("FA-17.3: the backend kind comes from the manifest alone; tiers A, B, C and unknown shapes are not none or d", () => {
    expect(backendKindOf(manifest)).toBe("none");
    expect(backendKindOf(withBackend([]))).toBe("d");
    expect(backendKindOf({ ...manifest, backend_kind: "d" })).toBe("none");
    for (const k of ["a", "b", "c", "x", null, 1]) expect(backendKindOf({ ...manifest, backend_kind: k })).toBe("unknown");
    expect(backendKindOf({ ...manifest, backend: { runtime: "python" } })).toBe("unknown");
    expect(backendKindOf({ ...manifest, backend: "yes" })).toBe("unknown");
    expect(backendKindOf(null)).toBe("unknown");
    expect(backendKindOf([])).toBe("unknown");
  });
});
