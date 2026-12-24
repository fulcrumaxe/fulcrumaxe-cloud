import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * D#6: a verification run's record (`verify_changes`, migration 1244) holds copies of rows until they are put back, and for up
 * to 30 days after when one was left for a person. Nothing erases content today: the one function that sets `erased_at`
 * (`erase_discussion_content`, migration 0618) has no caller. Whatever first calls it, or sets the column itself, must also
 * clear the copies of those rows there; this test then names the file, and is changed together with that work.
 */
const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");

function sources(dir: string): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return ["node_modules", "test", "tests", "e2e", "dist", ".next", "_generated"].includes(e.name) ? [] : sources(path);
    return /\.(ts|tsx|js|mjs|sql)$/.test(e.name) && !/\.test\./.test(e.name) ? [path] : [];
  });
}

/** A write of the column: an assignment (not a comparison), or its name in an insert's column list. */
const CALLS_THE_ERASER = /SELECT[^;`"']*\berase_discussion_content\s*\(/i;
const SETS_ERASED_AT = /\berased_at\s*=(?!=)|INSERT\s+INTO\s+[\w.]+\s*\([^)]*\berased_at\b/i;

describe("D#6: erasing and the verification record", () => {
  it("nothing sets erased_at or calls the function that does", () => {
    const files = ["packages", "apps"].flatMap(sources);
    expect(files.length).toBeGreaterThan(500);
    const naming = (pattern: RegExp) => files.filter((f) => pattern.test(readFileSync(join(root, f), "utf8")));
    expect(naming(SETS_ERASED_AT)).toEqual(["packages/db/migrations/0618_discussions.sql"]);
    expect(naming(CALLS_THE_ERASER)).toEqual([]);
    expect(SETS_ERASED_AT.test("UPDATE discussion_comments SET erased_at = now()")).toBe(true);
    expect(SETS_ERASED_AT.test("WHERE erased_at IS NULL; if (row.erased_at === null)")).toBe(false);
  });
});
