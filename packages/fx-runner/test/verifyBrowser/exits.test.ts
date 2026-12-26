/**
 * Every way page text leaves the sandbox's browser goes through one gate: the value shapes over the text as it reads, then with its white space taken out. One table,
 * every exit by every way a value can come apart, always through `redactingDriver`; and a guard that fails when the driver gets a method nobody has placed.
 */
import { redactShapes } from "@fulcrumaxe/runner-protocol";
import { describe, expect, it } from "vitest";
import { pageGate, pageRedactor, redactingDriver } from "../../src/verifyBrowser/sandbox.js";
import { maskSplit, SNAPSHOT_SCRIPT } from "../../src/verifyBrowser/snapshot.js";
import { SEEN_TEXT, SHOWN_ROW, VEIL } from "../../src/verifyBrowser/veil.js";
import { BASE, FakeDriver } from "./harness.js";
import { PLANTED_EMAIL, PLANTED_KEY, SPLIT_SHAPES } from "./planted.js";

const redact = pageRedactor(redactShapes);

/** What the page script gives for words that stand on two lines: they belong together on screen, whatever the line break between them. */
const joinedByLayout = (raw: string): number[][][] => {
  const words = [...raw.matchAll(/[^\s\uE000\uE001]+/g)].map((m) => [m.index, m.index + m[0].length]);
  return words.slice(1, -2).map((word, i) => [word, words[i + 2]!]);
};
/** The methods that hand page text on, each with how to plant a string where that method reads it. */
const EXITS: Record<string, { plant: (d: FakeDriver, raw: string) => void; read: (d: ReturnType<typeof redactingDriver>) => unknown }> = {
  scan: { plant: (d, raw) => (d.scan = async () => ({ elements: [{ ref: "e1", tag: "a", role: "", type: "", name: raw, value: raw, disabled: false, download: false }], text: raw, glued: joinedByLayout(raw) })), read: (d) => d.scan() },
  waitText: { plant: (d, raw) => (d.waitText = async () => raw), read: (d) => d.waitText("x", 1) },
  textOf: { plant: (d, raw) => (d.textOf = async () => raw), read: (d) => d.textOf("e1") },
  downloadCheck: { plant: (d, raw) => (d.downloadCheck = async () => ({ status: 200, contentType: raw, filename: raw })), read: (d) => d.downloadCheck("e1") },
  url: { plant: (d, raw) => (d.current = `${BASE}/x?q=${encodeURIComponent(raw)}`), read: (d) => d.url() },
};
/** The methods that carry no page text: actions, counts, and the account login our own lookup read (the answer it goes into passes the same gate). */
const NO_TEXT = ["go", "click", "fill", "choose", "press", "reload", "blocked", "writes", "reloads", "reloadsSinceWrite", "activity", "identity", "close", "tooLarge", "stuck", "textHidden", "unseen", "quietWrites", "look", "accepted", "lostWrites"];

const halves = (value: string, between: string): string => value.slice(0, value.indexOf(value.includes("@") ? "@" : "-") + 1) + between + value.slice(value.indexOf(value.includes("@") ? "@" : "-") + 1);
const FORMS: [string, (value: string) => string][] = [
  ["whole", (v) => v],
  ["split over two spans", (v) => halves(v, " ")],
  ["with a line break in between", (v) => halves(v, "\n")],
  ["half shown and half covered", (v) => halves(v, "\n\uE000\n")],
];
const squeeze = (value: unknown): string => JSON.stringify(value).replace(/\\n|\\u[0-9a-f]{4}|%20|%0A|[\s\uE000\uE001]/gi, "");

describe("page text leaves through one gate", () => {
  it("lets only our own words through a look", async () => {
    const d = new FakeDriver({}) as FakeDriver & { look: (ref?: string) => Promise<unknown> };
    d.look = async () => ({ dialogs: 1, backs: 0, note: "words of the page", on: { role: "button", words: ["delete", "words of the page"], only: false } });
    expect(await redactingDriver(d, redactShapes, SPLIT_SHAPES).look!()).toEqual({ dialogs: 1, backs: 0, on: { role: "button", words: ["delete"], only: false } });
  });

  it("has every method of the driver placed, as an exit in the table or as one that carries no text", () => {
    expect(Object.keys(redactingDriver(new FakeDriver({}), redact, SPLIT_SHAPES)).sort()).toEqual([...Object.keys(EXITS), ...NO_TEXT].sort());
  });

  for (const [exit, { plant, read }] of Object.entries(EXITS)) {
    it.each(FORMS.flatMap(([form, apart]) => [["address", PLANTED_EMAIL, form, apart] as const, ["token", PLANTED_KEY, form, apart] as const]))(`${exit} gives no %s that is %s`, async (_what, value, _form, apart) => {
      const inner = new FakeDriver({});
      plant(inner, `Before ${apart(value)} after`);
      const out = squeeze(await read(redactingDriver(inner, redact, SPLIT_SHAPES)));
      expect(out).not.toContain(value);
      expect(out).not.toContain(encodeURIComponent(value));
      expect(out).toMatch(/redacted/);
    });
  }

  it("is what the console, a file name and the answer use too", () => {
    const gate = pageGate(redact, SPLIT_SHAPES);
    for (const [, apart] of FORMS) expect(squeeze(gate(`Before ${apart(PLANTED_EMAIL)} after`))).not.toContain(PLANTED_EMAIL);
  });

  // innerText and textContent hold words no one can see, so no script run in the page may hand them out: words are read node by node (veil.ts JOINED).
  it("reads no element's innerText or textContent in any script it runs in the page", () => {
    for (const script of [SNAPSHOT_SCRIPT, SHOWN_ROW, SEEN_TEXT, VEIL]) expect(script).not.toMatch(/innerText|textContent|outerText/);
  });

  it("reads past the covered mark, so a value with a covered word inside it is still masked", () => {
    const [name, domain] = PLANTED_EMAIL.split("@");
    const out = pageGate(redact, SPLIT_SHAPES)(`Sent to ${name}@ [covered] ${domain}`);
    expect(out).not.toContain(name!);
    expect(out).not.toContain(domain!);
    expect(out).toContain("[covered]");
  });

  it("leaves ordinary text as it reads", () => {
    const text = "Saved successfully\n3 items in the list\nRuns in Local-only";
    expect(pageGate(redact, SPLIT_SHAPES)(text)).toBe(text);
  });

  it("gives no page text at all when the joining of split values runs out of its budget", () => {
    const text = `${PLANTED_EMAIL.slice(0, 8)} ${PLANTED_EMAIL.slice(8)}`;
    const group = [[0, text.length], [0, text.length]];
    expect(maskSplit(text, Array.from({ length: 5 }, () => group), [/x@y/g])).toBe("[redacted]");
  });
});
