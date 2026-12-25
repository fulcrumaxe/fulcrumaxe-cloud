import { HIGH_CONFIDENCE_SHAPES, redactShapes, TOKEN_SHAPE_PATTERN_SOURCES } from "@fulcrumaxe/runner-protocol";
import { describe, expect, it } from "vitest";
import type { DriverConfig, PageDriver } from "../../src/verifyBrowser/driver.js";
import { maskedServer, pageGate, pageRedactor } from "../../src/verifyBrowser/sandbox.js";

const gate = pageGate(pageRedactor(redactShapes), { tokenSources: TOKEN_SHAPE_PATTERN_SOURCES, shapes: HIGH_CONFIDENCE_SHAPES });

// Made-up values, put together here so that no scanner takes this file for a leak.
const BODY = "Q7wE9rT2yU4iO6pA8sD1fG3hJ5kL0zXc";
const KINDS: ReadonlyArray<[string, string]> = [
  ["GitHub classic", "ghp_" + BODY + "vB7n"],
  ["GitHub fine-grained", "github_" + "pat_" + BODY + "_" + BODY],
  ["Anthropic", "sk-" + "ant-api03-" + BODY],
  ["OpenAI project", "sk-" + "proj-" + BODY],
  ["AWS", "AK" + "IAQ7WE9RT2YU4IO6PA"],
  ["Slack", "xox" + "b-2401-" + BODY],
  ["Stripe", "sk_" + "live_" + BODY],
  ["npm", "npm_" + BODY + "vB7nM2q4"],
  ["JWT", "eyJ" + "hbGciOiJIUzI1NiJ9." + "eyJzdWIiOiIxMjM0NTY3ODkwIn0." + BODY],
  ["Vercel", "vc" + "p_" + BODY + BODY.slice(0, 24)],
  ["Vercel gateway", "vc" + "k_" + BODY + BODY.slice(0, 24)],
];
const BREAKS: ReadonlyArray<[string, string]> = [
  ["a line break", "\n"], ["a space", " "], ["a no-break space", "\u00a0"], ["an empty braille cell", "\u2800"], ["a combining accent", "\u0301"],
  ["a zero-width space", "\u200b"], ["a soft hyphen", "\u00ad"], ["a word joiner", "\u2060"], ["a variation selector", "\ufe0f"], ["a grapheme joiner", "\u034f"],
  ["a Hangul filler", "\u3164"], ["a tag character", "\u{e0041}"],
];

/** The longest piece of `secret` that can still be read in `out`, white space aside. */
function left(out: string, secret: string): string {
  const read = out.normalize("NFD").replace(/[\s\p{Default_Ignorable_Code_Point}\p{Mn}\u2800]/gu, "");
  for (let length = secret.length; length >= 8; length -= 1) {
    for (let from = 0; from + length <= secret.length; from += 1) if (read.includes(secret.slice(from, from + length))) return secret.slice(from, from + length);
  }
  return "";
}

describe("a key the page breaks apart", () => {
  it.each(KINDS)("%s is masked whole, broken at every place, alone and run together with a label", (_kind, key) => {
    const bad: string[] = [];
    for (const [how, gap] of BREAKS) {
      for (let cut = 1; cut < key.length; cut += 1) {
        for (const [where, label] of [["alone", ""], ["after a word", "x "], ["run together", "key"]] as const) {
          const out = gate(`${label}${key.slice(0, cut)}${gap}${key.slice(cut)}`);
          const seen = left(out, key);
          if (seen !== "") bad.push(`${how}, at ${cut}, ${where}: ${seen}`);
        }
      }
    }
    expect(bad.slice(0, 5)).toEqual([]);
  }, 120_000);
});

describe("in the text of a whole page", () => {
  // Line breaks come from the layout there and are joined by what stands on screen, so they are not read past.
  it.each(KINDS)("%s is masked whole when a space or an accent breaks it", async (_kind, key) => {
    let page = "";
    const fake = { scan: async () => ({ elements: [], text: page }) } as unknown as PageDriver;
    const server = maskedServer(redactShapes, { tokenSources: TOKEN_SHAPE_PATTERN_SOURCES, shapes: HIGH_CONFIDENCE_SHAPES }, async () => fake);
    const driver = await server.openDriver({ onConsole: () => undefined } as unknown as DriverConfig);
    const bad: string[] = [];
    for (const [how, gap] of BREAKS.filter(([, gap]) => gap !== "\n")) {
      for (let cut = 1; cut < key.length; cut += 1) {
        page = `Your key: ${key.slice(0, cut)}${gap}${key.slice(cut)} (copy it now)`;
        const seen = left((await driver.scan()).text, key);
        if (seen !== "") bad.push(`${how}, at ${cut}: ${seen}`);
      }
    }
    expect(bad.slice(0, 5)).toEqual([]);
  }, 120_000);
});

describe("on a person's own runner, as in a sandbox", () => {
  it("masks what the browser read and what the answer file holds", async () => {
    const key = KINDS[0]![1];
    const broken = `${key.slice(0, 12)}\n${key.slice(12)}`;
    const server = maskedServer(redactShapes, { tokenSources: TOKEN_SHAPE_PATTERN_SOURCES, shapes: HIGH_CONFIDENCE_SHAPES }, async () => ({ textOf: async () => broken }) as unknown as PageDriver);
    const driver = await server.openDriver({ onConsole: () => undefined } as unknown as DriverConfig);
    expect(left(await driver.textOf("e1"), key)).toBe("");
    expect(left(server.answerFilter(JSON.stringify({ note: broken })), key)).toBe("");
  });
});

describe("ordinary lines stay readable", () => {
  it.each([
    "Commit 9fceb02d0ae598e95dc970b74767f19372d61af8 was merged",
    "Deploy a94a8fe5ccb19ba61c4c0873d391e987982fbbd3 is live\nBuilt 2 minutes ago",
    "Internationalization and counterrevolutionaries are uncharacteristically long words",
    "Risk-free trial for all new customers of the workspace starting today",
    "The task-based workflow sk ipped nothing",
    "Password: must be at least 8 characters",
    "Password: should not contain your name.",
    "Secret: is required",
    "API key: is too short",
  ])("%s", (line) => {
    expect(gate(line)).toBe(line);
  });

  it("masks only the address on a line with one", () => {
    expect(gate("Owner jane@site.dev Repo site")).toBe("Owner [redacted] Repo site");
    expect(gate("Contact\njane@site.dev\nBilling")).toBe("Contact\n[redacted]\nBilling");
  });

  it.each(["Password: hunter2x9", "Pass" + "word: must-" + "K9x2mQ7" + "pL4vN8", "Password: is Tr0ub4dor", "To" + "ken: needs " + "abcdefghijklm" + "nopqrstuvwxyz"])("still masks a value: %s", (line) => {
    expect(gate(line)).toContain("[redacted]");
  });
});
