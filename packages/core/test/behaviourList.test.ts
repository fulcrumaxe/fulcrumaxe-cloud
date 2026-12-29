import { describe, expect, it } from "vitest";
import { MAX_BEHAVIOURS, findGaps, gapCodes, gapsFinding, gapsFromCodes, notShownSentence, readBehaviours, type Behaviour, type GapInput } from "../src/work-items/behaviourList.js";

const LINE = "expect(saved).toBe(true);";
const entry = (over: Partial<Behaviour> = {}): Behaviour => ({ criterion: 1, behaviour: "the button saves", shows: "screen", test: { file: "test/save.test.ts", name: "saves" }, assertion: LINE, tried: "clicked it", undone: "red", ...over });
const input = (over: Partial<GapInput> = {}): GapInput => ({
  list: [entry()],
  criteria: 1,
  screenCriteria: new Set<number>(),
  hasTests: true,
  file: (p) => (p === "test/save.test.ts" ? `it("saves", () => {\n  expect(saved)\n    .toBe(true);\n  ${LINE}\n});` : false),
  ...over,
});
const whys = (i: GapInput) => findGaps(i).map((g) => `${g.criterion}:${g.why}`);

describe("readBehaviours", () => {
  it("reads nothing from an answer without a usable list", () => {
    for (const envelope of [null, {}, { behaviours: "all good" }, { behaviours: [] }, { behaviours: [null, "x", {}] }]) expect(readBehaviours(envelope)).toBeNull();
  });

  it("takes a criterion written as text, and a file name without its place in the file", () => {
    const [read] = readBehaviours({ behaviours: [{ criterion: "2", behaviour: "b", test: { file: "./e2e/x.spec.ts:12:5", name: "n" }, assertion: "  expect(a)\n   .toBe(1);" }] })!;
    expect(read).toMatchObject({ criterion: 2, test: { file: "e2e/x.spec.ts" }, assertion: "expect(a) .toBe(1);" });
  });

  it("cuts a long field between characters, never through one", () => {
    const [read] = readBehaviours({ behaviours: [{ criterion: 1, behaviour: "a".repeat(199) + "\u{1F600}\u{1F600}", test: { file: "test/a.test.ts" } }] })!;
    expect(read!.behaviour).toBe("a".repeat(199) + "\u{1F600}");
    expect(() => encodeURIComponent(read!.behaviour)).not.toThrow();
  });

  it("bounds the list and every field, and drops words it does not know", () => {
    const list = readBehaviours({ behaviours: Array.from({ length: 60 }, () => ({ criterion: 1.5, behaviour: "a\nb ".repeat(200), shows: "maybe", test: { file: "./a.test.ts" }, undone: "yes" })) })!;
    expect(list).toHaveLength(MAX_BEHAVIOURS);
    expect(list[0]).toMatchObject({ criterion: null, shows: null, undone: null, test: { file: "a.test.ts", name: "" }, assertion: "", tried: "" });
    expect(list[0]!.behaviour.length).toBeLessThanOrEqual(200);
    expect(list[0]!.behaviour).not.toContain("\n");
  });
});

describe("findGaps", () => {
  it("finds nothing where every criterion has a test whose quoted line is in the file, undone or not", () => {
    expect(findGaps(input())).toEqual([]);
    expect(findGaps(input({ list: [entry({ undone: "not done" })] }))).toEqual([]);
    expect(findGaps(input({ file: () => null }))).toEqual([]);
  });

  it("has nothing to say without a list", () => {
    expect(findGaps(input({ list: null, criteria: 3 }))).toEqual([]);
  });

  it("names each criterion without an entry", () => {
    expect(whys(input({ criteria: 3 }))).toEqual(["2:no_entry", "3:no_entry"]);
  });

  it("holds a named test file that the commit does not have, or that is outside the repository", () => {
    for (const file of ["test/gone.test.ts", "../test/save.test.ts", "/etc/x"]) expect(whys(input({ list: [entry({ test: { file, name: "saves" } })] }))).toEqual(["1:test_file_missing"]);
  });

  it("holds a test with no quoted line, a line too short to show anything, or one the file does not have", () => {
    for (const assertion of ["", "});", "expect(undone).toBe(true);"]) expect(whys(input({ list: [entry({ assertion, undone: "red" })] }))).toEqual(["1:no_assertion"]);
    // A missing line is seen in the list itself, whether or not the file could be read.
    expect(whys(input({ list: [entry({ assertion: "" })], file: () => null }))).toEqual(["1:no_assertion"]);
  });

  it("holds the answer that named a neighbouring test for a behaviour read from the code, and passes it once the test's own line is quoted", () => {
    const moveSpec = 'test("moves an item up", async () => {\n  await up.click();\n  await expect(rows).toHaveText(["b", "a"]);\n});';
    const focus = entry({ behaviour: "the moved item's button keeps focus", test: { file: "e2e/priority.spec.ts", name: "moves an item up" }, assertion: "", tried: "read the code: focus is retained by aria-disabled", undone: "not done" });
    expect(whys(input({ list: [focus], screenCriteria: new Set([1]), file: () => moveSpec }))).toEqual(["1:no_assertion"]);
    const repaired = { ...focus, assertion: "await expect(up).toBeFocused();", tried: "pressed it with the keyboard" };
    expect(whys(input({ list: [repaired], screenCriteria: new Set([1]), file: () => `${moveSpec}\n  await expect(up).toBeFocused();` }))).toEqual([]);
    // Quoting it does not help while the file does not have it.
    expect(whys(input({ list: [repaired], file: () => moveSpec }))).toEqual(["1:no_assertion"]);
  });

  it("asks for a test, and for one that does not stay green", () => {
    const list = [entry({ test: null }), entry({ criterion: 2, undone: "stayed green" }), entry({ criterion: 3, undone: "not done" })];
    expect(whys(input({ list, criteria: 3 }))).toEqual(["1:no_test", "2:stayed_green"]);
    expect(whys(input({ list, criteria: 3, hasTests: false }))).toEqual(["2:stayed_green"]);
  });

  it("lets a criterion no test can show pass with how it was checked, never one about a screen or data", () => {
    const none = entry({ test: null, shows: "neither", behaviour: "no new dependency", tried: "git diff on package.json" });
    expect(findGaps(input({ list: [none] }))).toEqual([]);
    for (const bad of [{ shows: "screen" as const }, { shows: "data" as const }, { shows: null }, { tried: "" }, { tried: "Not on screen" }]) expect(whys(input({ list: [{ ...none, ...bad }] }))).toEqual(["1:no_test"]);
    expect(whys(input({ list: [none], screenCriteria: new Set([1]) }))).toEqual(["1:no_test"]);
  });

  it("stores gaps as short codes that give the same gaps back, however many there are", () => {
    const list = Array.from({ length: 40 }, (_, i) => entry({ criterion: (i % 30) + 1, behaviour: `b${i}`, test: null }));
    const gaps = findGaps(input({ list, criteria: 30 }));
    const codes = gapCodes(gaps);
    expect(codes.length).toBeLessThanOrEqual(20);
    for (const code of codes) expect(code).toMatch(/^[a-z][a-z0-9_]{0,63}$/);
    expect(gapsFromCodes(codes, list)).toEqual(gaps);
    for (const named of [entry({ test: { file: "test/gone.test.ts", name: "" } }), entry({ assertion: "" })]) {
      const found = findGaps(input({ criteria: 3, list: [named] }));
      expect(gapsFromCodes(gapCodes(found), [named])).toEqual([...found]);
    }
    expect(gapsFromCodes(["nonsense", "no_test_99"], list)).toEqual([]);
  });

  it("says in plain words what is not proven", () => {
    expect(notShownSentence(findGaps(input({ list: [entry({ test: null })] })))).toBe("The checker found behaviours without proof: the button saves (criterion 1).");
    expect(notShownSentence([])).toBeNull();
  });

  it("holds a source file named as the test, and says nothing where the repository's tests are not known by name", () => {
    const source = (file: string, content: string, hasTests = true) => whys(input({ list: [entry({ test: { file, name: "n" } })], hasTests, file: () => content }));
    expect(source("src/save.ts", `export function save() { ${LINE} }`)).toEqual(["1:not_a_test_file"]);
    expect(source("src/save.ts", LINE, false)).toEqual([]);
    expect(source("src/lib.rs", `#[cfg(test)]\nmod t { ${LINE} }`)).toEqual([]);
  });

  it.each([
    "expect(saved).toBe(true);",
    "+ expect(saved).toBe(true);",
    "`expect(saved).toBe(true);`",
    "42: expect(saved).toBe(true);",
    "L42: + expect(saved).toBe(true);",
    "expect(saved).toBe(true); (line 42)",
    "expect( saved ).toBe(true,);",
    "expect(saved).toBe(true),",
  ])("finds the line quoted as %j", (assertion) => {
    const [read] = readBehaviours({ behaviours: [{ ...entry(), assertion }] })!;
    expect(whys(input({ list: [read!], file: () => "it('s', () => {\n  expect(saved)\n    .toBe(\n      true,\n    );\n  expect(saved).toBe(true), done();\n});" }))).toEqual([]);
  });

  it.each(["test/save.test.ts::test_saves", "test/save.test.ts#L12", "test/save.test.ts (desktop)", "test/save.test.ts:12"])("reads the file of %j", (file) => {
    expect(readBehaviours({ behaviours: [{ ...entry(), test: { file, name: "n" } }] })![0]!.test!.file).toBe("test/save.test.ts");
  });

  it.each(["tests.py", "app/tests.py", "test.js", "src/x_test.ts", "a_test.mjs"])("counts %s as a test file", (file) => {
    expect(whys(input({ list: [entry({ test: { file, name: "n" } })], file: () => LINE }))).toEqual([]);
  });

  it("reads a large file of commas in no time: a pattern that starts again at each comma takes minutes on it", () => {
    for (const content of [",".repeat(1_000_000), `${", \n".repeat(300_000)}x`, `${",".repeat(500_000)})${",".repeat(500_000)}`]) {
      const from = Date.now();
      expect(whys(input({ file: () => content }))).toEqual(["1:no_assertion"]);
      expect(Date.now() - from).toBeLessThan(2_000);
    }
  });

  it("writes all gaps as one text", () => {
    const out = gapsFinding(findGaps(input({ criteria: 2, list: [entry({ test: { file: "test/gone.test.ts", name: "x" } })] })));
    expect(out).toContain("- criterion 2: the reviewer showed nothing for it");
    expect(out).toContain("- criterion 1: the button saves: the test file named for it is not in the branch (test/gone.test.ts)");
  });
});
