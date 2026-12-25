import { PAGE_KEY_SHAPES } from "@fulcrumaxe/runner-protocol";
import { describe, expect, it } from "vitest";
import { SECRET_PATTERNS } from "../src/leak/patterns.js";
import { maskSecrets } from "../src/leak/scan.js";

/**
 * A stored report shows its links through `maskSecrets`. The shared key shapes were added to the gate after its own rows had been masking, so what it
 * masks must be what those rows mask, with the shared shapes then taken out of what is left: never less.
 */
const shared = new Set(PAGE_KEY_SHAPES.map(([name]) => name));
const own = SECRET_PATTERNS.filter(([name]) => !shared.has(name));
const by = (rows: typeof SECRET_PATTERNS, text: string): string => rows.reduce((out, [, re]) => out.replace(new RegExp(re.source, re.flags), "***"), text);
const added = SECRET_PATTERNS.filter(([name]) => shared.has(name));

// Made-up values, put together here so that no secret scan takes this file for one.
const run = "Q7m2Xk9pL4vN8rT1wZ6cY3hB";
const made = (...parts: string[]): string => parts.join("");

describe("masking with the shared shapes never shows more than before", () => {
  it("masks the whole of a longer secret that holds a shared shape", () => {
    const token = made("ey", "J", run, ".ey", "J", run, ".", run, "-vc", "p_", run);
    expect(maskSecrets(`see ${token} here`)).toBe("see *** here");
  });

  it("over many made-up texts", () => {
    const pieces = [
      made("ey", "J", run, "."), run, run, ".", "-", "_", " ", "=", ":", "/", "@", made("vc", "p_"), made("fx", "at_"), made("gl", "pat-"), made("np", "m_"), made("whs", "ec_"),
      made("sk", "-"), made("sk-", "ant-api03-"), made("sk", "_live_"), made("gh", "p_"), made("xox", "b-"), made("AS", "IA"), made("AI", "za"), made("AccountKey", "="),
      made("postgres", "://u:"), "db.internal", "10.0.0.1", "aws_secret_access_key=",
    ];
    let seed = 5;
    const next = (n: number): number => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % n;
    };
    const different: string[] = [];
    let masked = 0;
    for (let i = 0; i < 50_000 && different.length < 5; i++) {
      const text = Array.from({ length: 1 + next(8) }, () => pieces[next(pieces.length)]).join("");
      const before = by(own, text);
      if (before !== text) masked++;
      if (maskSecrets(text) !== by(added, before)) different.push(text);
    }
    expect(different).toEqual([]);
    expect(masked).toBeGreaterThan(1_000);
  });
});
