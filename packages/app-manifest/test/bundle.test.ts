import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BUNDLE_LIMITS, canonicalJson, contentTypeFor, validateBundle, type BundleErrorCode, type BundleFileInput } from "../src/index.js";

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const sha = (b: Uint8Array | string): string => createHash("sha256").update(b).digest("hex");
const manifest = { manifest_version: 1, name: "Board", version: "1.0.0", entry: "dist/index.html", scopes: ["engine:timeline:read"] };
const files = (): BundleFileInput[] => [
  { path: "dist/index.html", bytes: enc("<html></html>") },
  { path: "dist/app.js", bytes: enc("console.log(1)") },
];
const refused = (m: unknown, f: BundleFileInput[], code: BundleErrorCode): void => {
  const r = validateBundle(m, f);
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.code).toBe(code);
};

describe("validateBundle: a good bundle", () => {
  it("returns the files with their own sha256 and the version hash over the canonical list", () => {
    const r = validateBundle(manifest, files());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.files.map((f) => f.path)).toEqual(["dist/app.js", "dist/index.html"]);
    expect(r.files[0]!.sha256).toBe(sha("console.log(1)"));
    // Computed here by hand, not through the module's own helper.
    const lines = [
      [sha(canonicalJson(manifest)), "manifest.json"],
      [sha("console.log(1)"), "dist/app.js"],
      [sha("<html></html>"), "dist/index.html"],
    ]
      .sort((a, b) => (a[1]! < b[1]! ? -1 : 1))
      .map(([h, p]) => `${h}  ${p}\n`)
      .join("");
    expect(r.versionHash).toBe(sha(lines));
  });

  it("changes the hash when a byte, a path or a scope changes, and not when the file order changes", () => {
    const base = validateBundle(manifest, files());
    const reordered = validateBundle(manifest, files().reverse());
    const edited = validateBundle(manifest, [{ path: "dist/index.html", bytes: enc("<html> </html>") }, files()[1]!]);
    const rescoped = validateBundle({ ...manifest, scopes: ["engine:timeline:read", "engine:commands:send"] }, files());
    const hashes = [base, reordered, edited, rescoped].map((r) => (r.ok ? r.versionHash : "x"));
    expect(hashes[1]).toBe(hashes[0]);
    expect(new Set([hashes[0], hashes[2], hashes[3]]).size).toBe(3);
  });

  it("types files by their path", () => {
    expect(contentTypeFor("dist/index.html")).toBe("text/html; charset=utf-8");
    expect(contentTypeFor("dist/x.WOFF2")).toBe("font/woff2");
    expect(contentTypeFor("dist/.hidden")).toBe("application/octet-stream");
    expect(contentTypeFor("a.d/noext")).toBe("application/octet-stream");
  });
});

describe("validateBundle: refusals, one named code each", () => {
  it("a file over the per-file cap", () => {
    refused(manifest, [...files(), { path: "dist/big.bin", bytes: new Uint8Array(BUNDLE_LIMITS.fileBytes + 1) }], "bundle_file_too_large");
  });
  it("too many files", () => {
    const many = Array.from({ length: BUNDLE_LIMITS.files + 1 }, (_, i) => ({ path: `dist/f${i}.txt`, bytes: enc("x") }));
    refused(manifest, [...files(), ...many], "bundle_too_many_files");
  });
  it("a front end over its total", () => {
    const parts = Array.from({ length: 3 }, (_, i) => ({ path: `dist/p${i}.bin`, bytes: new Uint8Array(BUNDLE_LIMITS.fileBytes) }));
    refused(manifest, [...files(), ...parts], "bundle_frontend_too_large");
  });
  it("a backend over its total", () => {
    const back = { ...manifest, scopes: ["backend:call"], backend: { runtime: "node22", entry: "server-dist/main.js", secrets: [], egress: [], egress_from_secret: [], data_mb: 10 } };
    const parts = Array.from({ length: 11 }, (_, i) => ({ path: `server-dist/p${i}.bin`, bytes: new Uint8Array(BUNDLE_LIMITS.fileBytes) }));
    refused(back, [...files(), { path: "server-dist/main.js", bytes: enc("1") }, ...parts], "bundle_backend_too_large");
  });
  it("a path with .. in any form", () => {
    for (const p of ["../x.js", "dist/../x.js", "dist/..", "dist\\..\\x.js"]) refused(manifest, [...files(), { path: p, bytes: enc("x") }], "path_traversal");
  });
  it("an absolute path", () => {
    for (const p of ["/etc/passwd", "C:/x.js", "\\x.js"]) refused(manifest, [...files(), { path: p, bytes: enc("x") }], "path_absolute");
  });
  it("other unusable paths: empty segment, dot segment, spaces, unicode, NUL, trailing slash, over length", () => {
    for (const p of ["dist//x.js", "dist/./x.js", "dist/a b.js", "dist/é.js", "dist/a\u0000.js", "dist/", "", `dist/${"a".repeat(200)}`])
      refused(manifest, [...files(), { path: p, bytes: enc("x") }], "path_invalid");
  });
  it("the reserved manifest name and a repeated path (also by case)", () => {
    refused(manifest, [...files(), { path: "manifest.json", bytes: enc("{}") }], "path_reserved");
    refused(manifest, [...files(), { path: "dist/APP.js", bytes: enc("x") }], "path_duplicate");
  });
  it("a manifest with an unknown scope, a missing name, an unknown field or any other fault", () => {
    refused({ ...manifest, scopes: ["billing:write"] }, files(), "manifest_unknown_scope");
    refused({ ...manifest, name: undefined }, files(), "manifest_name_missing");
    refused({ ...manifest, extra: 1 }, files(), "manifest_unknown_field");
    refused({ ...manifest, backend: { runtime: "node22", entry: "server-dist/m.js", secrets: [], egress: [], egress_from_secret: [], data_mb: 1, root: "/" } }, files(), "manifest_unknown_field");
    refused({ ...manifest, version: "1.0" }, files(), "manifest_invalid");
    refused(null, files(), "manifest_invalid");
  });
  it("a backend folder in the wrong case, repeated scopes or secret names, undeclared egress secrets and hidden characters", () => {
    refused(manifest, [...files(), { path: "SERVER-DIST/main.js", bytes: enc("1") }], "path_invalid");
    refused({ ...manifest, scopes: ["engine:timeline:read", "engine:timeline:read"] }, files(), "manifest_invalid");
    const b = { runtime: "node22", entry: "server-dist/main.js", secrets: [], egress: [], egress_from_secret: [], data_mb: 1 };
    const withB = (x: object) => ({ ...manifest, scopes: ["backend:call"], backend: { ...b, ...x } });
    const s2 = [{ name: "A", label: "a" }, { name: "A", label: "b" }];
    refused(withB({ secrets: s2 }), files(), "manifest_invalid");
    refused(withB({ egress_from_secret: ["NOPE"] }), files(), "manifest_invalid");
    refused(withB({ secrets: [{ name: "A", label: "x\u202ey" }] }), files(), "manifest_invalid");
    for (const bad of ["a\u200bb", "a\u202eb", "a\u0085b", "a\u009fb", "a\nb", "a\u2066b"]) {
      refused({ ...manifest, name: bad }, files(), "manifest_invalid");
      refused({ ...manifest, description: bad }, files(), "manifest_invalid");
    }
  });
  it("an entry that is not a front end file in the bundle, and a backend that is not declared or has no entry", () => {
    refused({ ...manifest, entry: "dist/missing.html" }, files(), "entry_missing");
    refused(manifest, [...files(), { path: "server-dist/main.js", bytes: enc("1") }], "backend_not_declared");
    const back = { ...manifest, scopes: ["backend:call"], backend: { runtime: "node22", entry: "server-dist/main.js", secrets: [], egress: [], egress_from_secret: [], data_mb: 10 } };
    refused(back, files(), "backend_entry_missing");
  });
});
