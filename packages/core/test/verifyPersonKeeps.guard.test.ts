import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * D#6, migration 1251: a person who writes a value a running check holds keeps it only if that write then calls verify_person_keeps(). Nothing in the database
 * makes them, so every writer of the track and the interview setting is listed here: a new one fails until it makes the call, after its write, and is added.
 */
const ROOT = path.resolve(__dirname, "../../..");

const WRITES = (table: string) => `(?:INSERT\\s+INTO|UPDATE|DELETE\\s+FROM|MERGE\\s+INTO)\\s+(?:public\\.)?${table}\\b`;
const TABLES = [
  { table: "onboarding_tracks", writes: new RegExp(WRITES("onboarding_tracks"), "i"), writers: ["packages/core/src/onboarding/engineTrack.ts"], sql: [] as string[] },
  {
    table: "account_interview_settings",
    // The setting is written through its definer (migration 1128), so a call of it is a write.
    writes: new RegExp(`${WRITES("account_interview_settings")}|interview_member_start_set\\s*\\(`, "i"),
    writers: ["packages/interview/src/settings.ts"],
    sql: ["1128_interview_member_start.sql", "1251_verify_onboarding_interview.sql"],
  },
];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === "node_modules" || name === "test" || name === "e2e" || name.startsWith(".")) return [];
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return files(full);
    return /\.(ts|tsx|js|mjs)$/.test(name) && !/\.test\./.test(name) ? [full] : [];
  });
}

describe("D#6: every writer of a value a check may hold says so when a person writes it", () => {
  const sources = ["apps", "packages"].flatMap((top) => files(path.join(ROOT, top))).map((f) => ({ file: path.relative(ROOT, f).split(path.sep).join("/"), text: readFileSync(f, "utf8") }));

  it.each(TABLES)("$table: the writers are the listed ones, and each calls verify_person_keeps after its write", ({ table, writes, writers, sql }) => {
    const found = sources.filter((s) => writes.test(s.text));
    expect(found.map((s) => s.file).sort()).toEqual(writers);
    for (const { file, text } of found) {
      const kept = text.indexOf(`verify_person_keeps('${table}'`);
      expect(kept, `${file} writes ${table} without verify_person_keeps`).toBeGreaterThan(text.search(writes));
    }
    const migrations = path.join(ROOT, "packages/db/migrations");
    const written = readdirSync(migrations).filter((f) => new RegExp(WRITES(table), "i").test(readFileSync(path.join(migrations, f), "utf8")));
    expect(written).toEqual(sql);
  });
});
