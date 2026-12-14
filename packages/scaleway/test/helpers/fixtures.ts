import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * The one place tests load response fixtures. `recorded/` is where the read-only live recording step (plan L3) drops real, key-redacted responses; `sdk-derived/` holds what is written
 * from Scaleway's Go SDK today. Every file is `{_source, _kind, body}`; every parse test runs over BOTH directories, so a recording is parsed the day it is added.
 */
export interface Fixture { file: string; dir: "sdk-derived" | "recorded"; source: string; kind: string; body: unknown }
const root = fileURLToPath(new URL("../fixtures/", import.meta.url));
export function loadFixtures(kind?: string): Fixture[] {
  const out: Fixture[] = [];
  for (const dir of ["sdk-derived", "recorded"] as const) {
    for (const file of readdirSync(`${root}${dir}`).filter((f) => f.endsWith(".json")).sort()) {
      const j = JSON.parse(readFileSync(`${root}${dir}/${file}`, "utf8")) as { _source: string; _kind: string; body: unknown };
      if (kind === undefined || j._kind === kind) out.push({ file, dir, source: j._source, kind: j._kind, body: j.body });
    }
  }
  return out;
}
