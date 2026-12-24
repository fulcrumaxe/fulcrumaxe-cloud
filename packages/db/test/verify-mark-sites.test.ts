import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * D#6: a transaction opened without `markVerifyTransaction` is one whose writes the database neither records nor refuses for a
 * verification run (migration 1244). So every place that opens one marks it, whether or not a request reaches it today.
 */
const root = fileURLToPath(new URL("../../../", import.meta.url));
/** Never part of a request: the migration runner, and the stand-in for an outside provider's own database. */
const EXEMPT = ["packages/db/src/migrate.ts", "packages/db/src/fakeProviderState.ts"];

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === "node_modules" || name === "test" || name.startsWith(".")) return [];
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sources(full);
    return /\.(ts|tsx|mjs|js)$/.test(name) && !/\.(test\.|d\.ts)/.test(name) ? [full] : [];
  });
}

const trees = [...readdirSync(path.join(root, "packages")).map((p) => path.join(root, "packages", p, "src")), path.join(root, "apps/web/app"), path.join(root, "apps/web/lib")]
  .filter((dir) => statSync(dir, { throwIfNoEntry: false })?.isDirectory());

/** A statement that opens a transaction that can write (`BEGIN READ ONLY` cannot). */
const OPENS = /\.query\(\s*[`'"](?:BEGIN|START TRANSACTION)(?![^`'"]*READ ONLY)[^`'"]*[`'"]\s*\)/g;

describe("every transaction is marked for a verification run", () => {
  it("calls markVerifyTransaction right after each BEGIN", () => {
    let found = 0;
    const bare: string[] = [];
    for (const file of trees.flatMap(sources)) {
      const rel = path.relative(root, file);
      if (EXEMPT.includes(rel)) continue;
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(OPENS)) {
        found += 1;
        const after = text.slice(match.index + match[0].length);
        if (!/^;?\s*await markVerifyTransaction\(\w+\);/.test(after)) bare.push(`${rel}:${text.slice(0, match.index).split("\n").length}`);
      }
    }
    expect(bare).toEqual([]);
    expect(found).toBeGreaterThan(20);
  });
});
