import { emailMatches } from "@fulcrumaxe/runner-protocol";
import { GENERIC_LEAK_PATTERNS } from "@fx/sitekit-checks";
import { describe, expect, it } from "vitest";
import { EMAIL_RE, SECRET_PATTERNS } from "../src/leak/patterns.js";
import { scanText } from "../src/leak/scan.js";

/**
 * Four rows of the two publishing gates were made to take time in step with the length of a page. Each is held to the pattern it replaces: over
 * many made-up texts it finds the same matches in the same places, so nothing refused before passes now.
 */
const row = (list: ReadonlyArray<readonly [string, RegExp]>, name: string): RegExp => list.find(([n]) => n === name)![1];
const places = (matches: Iterable<RegExpMatchArray>): string => Array.from(matches, (m) => `${m.index}:${m[0]}`).join("|");
const all = (re: RegExp) => (text: string): string => places(text.matchAll(new RegExp(re.source, re.flags)));

const EARLIER_JWT = /\bey[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
const EARLIER_HOST = /\b(?:localhost|[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:internal|local|lan|corp|intranet|home\.arpa))\b/gi;
const SITE_EMAIL = row(GENERIC_LEAK_PATTERNS, "email address");

const JWT_PIECES = ["ey", "eyaaaaaaaaaa.", "bbbbbbbbbb.", "cccccccccc", "aaaaa", "-", "-ey", "_", ".", " ", "x", "="];
const HOST_PIECES = ["localhost", "LocalHost", "a", "db", ".", ".", "..", "-", "_", "local", "lan", "internal", "home.arpa", "corp", " ", "/", "x"];
const MAIL_PIECES = ["a", "bo", "@", "@", "b.com", ".org", ".", "-", "+", "%", "_", "x", " ", "1", ",", "co", "@d.io"];

const CASES: ReadonlyArray<readonly [name: string, pieces: string[], before: (t: string) => string, now: (t: string) => string]> = [
  ["publish gates jwt", JWT_PIECES, all(EARLIER_JWT), all(row(SECRET_PATTERNS, "jwt"))],
  ["site kit JWT", JWT_PIECES, all(EARLIER_JWT), all(row(GENERIC_LEAK_PATTERNS, "JWT"))],
  ["publish gates private_hostname", HOST_PIECES, all(EARLIER_HOST), all(row(SECRET_PATTERNS, "private_hostname"))],
  ["publish gates e-mail", MAIL_PIECES, all(EMAIL_RE), (t) => places(emailMatches(t, EMAIL_RE))],
  ["site kit e-mail", MAIL_PIECES, all(SITE_EMAIL), (t) => places(emailMatches(t, SITE_EMAIL))],
];

describe("the faster rows find what the earlier patterns found", () => {
  it.each(CASES)(
    "%s",
    (_name, pieces, before, now) => {
      let seed = 11;
      const next = (n: number): number => {
        seed = (seed * 48_271) % 2_147_483_647;
        return seed % n;
      };
      let found = 0;
      const different: string[] = [];
      for (let i = 0; i < 100_000 && different.length < 5; i++) {
        const text = Array.from({ length: 1 + next(16) }, () => pieces[next(pieces.length)]).join("");
        const earlier = before(text);
        if (earlier !== "") found++;
        if (now(text) !== earlier) different.push(text);
      }
      expect(different).toEqual([]);
      expect(found).toBeGreaterThan(1_000);
    },
    60_000,
  );
});

/** A generous limit: a linear pass over 200 KB takes milliseconds. */
describe("a long page is scanned in time", () => {
  it.each([
    ["repeated token start", "-ey"],
    ["repeated dotted label", "a-a."],
    ["repeated address start", "a.a@"],
    ["repeated host word", "localhost-a."],
  ])("%s", (_name, unit) => {
    const text = unit.repeat(Math.ceil(200_000 / unit.length));
    const started = performance.now();
    scanText(text, "/page.html");
    expect(performance.now() - started).toBeLessThan(3_000);
  });
});
