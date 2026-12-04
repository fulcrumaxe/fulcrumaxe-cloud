// apps/workspace/test/lazy-modules.test.mjs
//
// Modules reached ONLY through a string-literal import() ship (hashed, in
// copiedFiles) but are LAZY: not in bootFiles, not modulepreloaded. A module
// with any static import chain from a boot entry stays boot.

import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { build, shippedPath } from "../build/build.mjs";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REAL_PROFILE = join(TEST_DIR, "..", "profiles", "cloud.json");

const cleanup = [];
afterEach(() => {
  while (cleanup.length > 0) rmSync(cleanup.pop(), { recursive: true, force: true });
});
function scratch(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(d);
  return d;
}

function run(files) {
  const apps = scratch("lazy-apps-");
  const all = { "demo/manifest.json": JSON.stringify({ id: "demo", entry: "main.js" }), ...files };
  for (const [rel, content] of Object.entries(all)) {
    const dest = join(apps, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content);
  }
  const p = JSON.parse(readFileSync(REAL_PROFILE, "utf8"));
  p.app_modules.push("demo");
  const profilePath = join(scratch("lazy-prof-"), "profile.json");
  writeFileSync(profilePath, JSON.stringify(p));
  return build({ profilePath, appsDir: apps, outDir: scratch("lazy-out-") });
}

const B = "apps/demo/b.js";
const C = "apps/demo/c.js";
const D = "apps/demo/d.js";

describe("lazy modules (import()-only)", () => {
  it("static import is boot; import()-only is lazy but still shipped and not preloaded", () => {
    const r = run({
      "demo/main.js": 'import "./b.js";\nexport async function open() { return import("./c.js"); }\n',
      "demo/b.js": "export const b = 1;\n",
      "demo/c.js": "export const c = 1;\n",
    });
    expect(r.bootFiles).toContain(B);
    expect(r.bootFiles).not.toContain(C);
    expect(r.lazyFiles).toContain(C);
    expect(r.lazyFiles).not.toContain(B);
    expect(r.copiedFiles).toContain(C);
    expect(existsSync(shippedPath(r, C))).toBe(true);
    const html = readFileSync(shippedPath(r, "index.html"), "utf8");
    expect(html).toContain(`<link rel="modulepreload" href="${B}">`);
    expect(html).not.toContain(C);
    expect(r.modulePreloadPaths).not.toContain(C);
    expect(html).toContain(`<base href="/s/${r.hash}/">`);
  });

  it("a module also statically imported from a boot file stays boot", () => {
    const r = run({
      "demo/main.js": 'import "./b.js";\nexport async function open() { return import("./c.js"); }\n',
      "demo/b.js": 'import "./c.js";\n',
      "demo/c.js": "export const c = 1;\n",
    });
    expect(r.bootFiles).toContain(C);
    expect(r.lazyFiles).not.toContain(C);
    expect(r.modulePreloadPaths).toContain(C);
  });

  it("a static import inside a lazy module is lazy too (chain C -> D)", () => {
    const r = run({
      "demo/main.js": 'export async function open() { return import("./c.js"); }\n',
      "demo/c.js": 'import "./d.js";\n',
      "demo/d.js": "export const d = 1;\n",
    });
    for (const f of [C, D]) {
      expect(r.bootFiles).not.toContain(f);
      expect(r.lazyFiles).toContain(f);
      expect(r.copiedFiles).toContain(f);
      expect(r.modulePreloadPaths).not.toContain(f);
    }
  });

  it("a non-literal import() is still invisible", () => {
    const r = run({
      "demo/main.js": 'const n = "./c.js";\nexport async function open() { return import(n); }\n',
      "demo/c.js": "export const c = 1;\n",
    });
    expect(r.copiedFiles).not.toContain(C);
  });

  it("a missing import() target is still a build error", () => {
    expect(() => run({ "demo/main.js": 'export const f = () => import("./nope.js");\n' })).toThrow(/nope\.js/);
  });
});
