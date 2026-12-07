import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * check-env-manifest.mjs loads lib/env/check.ts with plain `node --experimental-strip-types`, and the plane sync runs it in a bare checkout with no
 * node_modules. So nothing check.ts (or the manifest) reaches at run time may import an npm package: only node: builtins and relative files.
 */
const WEB_DIR = fileURLToPath(new URL("..", import.meta.url));
const ENTRIES = [path.join(WEB_DIR, "lib/env/check.ts"), path.join(WEB_DIR, "env-manifest.ts")];

// Static `import ... from "x"`, `export ... from "x"` and `import "x"`. A type-only import is erased by type stripping, so it is not a run-time load.
const STATIC = /^\s*(?:import|export)\s+(type\s+)?(?:[^"';]*?\sfrom\s+)?["']([^"']+)["']/gm;

function resolveFile(from: string, spec: string): string {
  const base = path.resolve(path.dirname(from), spec);
  for (const candidate of [base, `${base}.ts`, path.join(base, "index.ts")]) if (existsSync(candidate) && /\.ts$/.test(candidate)) return candidate;
  throw new Error(`cannot resolve ${spec} from ${path.relative(WEB_DIR, from)}`);
}

function walk(entries: string[]) {
  const seen = new Set<string>();
  const bare: string[] = [];
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const m of readFileSync(file, "utf8").matchAll(STATIC)) {
      if (m[1] !== undefined) continue;
      const spec = m[2] as string;
      if (spec.startsWith("node:")) continue;
      if (spec.startsWith(".")) queue.push(resolveFile(file, spec));
      else bare.push(`${path.relative(WEB_DIR, file)} imports ${spec}`);
    }
  }
  return { seen, bare };
}

describe("the env check loads under plain Node with no node_modules", () => {
  it("reaches no npm package through its run-time import graph", () => {
    const { seen, bare } = walk(ENTRIES);
    expect(seen.size).toBeGreaterThan(3);
    expect(bare).toEqual([]);
  });

  it("no longer reaches the token signer, the one file that needs jose", () => {
    const { seen } = walk(ENTRIES);
    expect([...seen].some((f) => f.endsWith(path.join("appToken", "signer.ts")))).toBe(false);
  });
});
