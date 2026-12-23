// The server refuses a cookie mutation on /api/* without `Content-Type: application/json`, a body or not (apps/web/lib/shell/csrf.ts). Every request the shipped
// desktop writes with a literal mutating method must set it. The shared client (apps/_lib/api.js) sets it for every method but GET, and is covered by its own tests.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { build, shippedPath } from "../build/build.mjs";

const WORKSPACE = join(dirname(fileURLToPath(import.meta.url)), "..");
const MUTATION = /\bmethod["']?\s*:\s*["'`](?:POST|PUT|PATCH|DELETE)["'`]/gi;

/** The object literal that holds the character at `at`: from the unmatched "{" before it to that brace's partner. */
function objectAround(source, at) {
  let depth = 0;
  let start = at;
  while (start > 0 && !(source[start] === "{" && depth === 0)) {
    if (source[start] === "}") depth++;
    else if (source[start] === "{") depth--;
    start--;
  }
  let end = start;
  for (depth = 0; end < source.length; end++) {
    if (source[end] === "{") depth++;
    else if (source[end] === "}" && --depth === 0) break;
  }
  return source.slice(start, end + 1);
}

const missing = (source) => [...source.matchAll(MUTATION)].map((m) => objectAround(source, m.index)).filter((init) => !/["']content-type["']\s*:/i.test(init));

describe("every mutation the desktop sends says it is JSON", () => {
  it("finds a request without the header, with a body or without one", () => {
    expect(missing(`fetch(url, { method: "DELETE", headers: { Accept: "application/json" } });`)).toHaveLength(1);
    expect(missing(`fetch(url, {\n method: 'post',\n body: JSON.stringify({ a: 1 }) });`)).toHaveLength(1);
    expect(missing(`fetch(url, { method: "PUT", headers: { "Content-Type": "application/json" }, body: "{}" });`)).toEqual([]);
    expect(missing(`fetch(url, { headers: { 'content-type': 'application/json' }, method: "PATCH" });`)).toEqual([]);
  });

  it("holds in every shipped script", () => {
    const tmp = mkdtempSync(join(tmpdir(), "fx-mutations-"));
    try {
      const result = build({ profilePath: join(WORKSPACE, "profiles", "cloud.json"), shellDir: join(WORKSPACE, "shell"), outDir: join(tmp, "dist") });
      const scripts = result.copiedFiles.filter((f) => f.endsWith(".js"));
      expect(scripts.length).toBeGreaterThan(50);
      expect(scripts).toContain("core/wallpaper-gen.js");
      expect(scripts.filter((f) => missing(readFileSync(shippedPath(result, f), "utf8")).length > 0)).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 120_000);
});
