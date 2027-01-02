import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/planePublish.ts"), "utf8");

/** Each call of `name` in the source, as its top-level arguments. The declaration itself is left out. */
function calls(name: string): string[][] {
  const found: string[][] = [];
  for (const m of source.matchAll(new RegExp(`(?<!function )(?<![.\\w])${name}\\(`, "g"))) {
    const args: string[] = [""];
    let depth = 0;
    for (const ch of source.slice(m.index + m[0].length)) {
      if (depth === 0 && ch === ")") break;
      if (depth === 0 && ch === ",") args.push("");
      else {
        depth += "([{".includes(ch) ? 1 : ")]}".includes(ch) ? -1 : 0;
        args[args.length - 1] += ch;
      }
    }
    found.push(args.map((a) => a.trim()));
  }
  return found;
}

// Who says a person pressed, for every call that can send to the public repository. A new call has to be added here: `null` means nobody pressed for it, and
// then the send asks whether a person's Request changes holds it.
describe("every way to send says whether a person pressed", () => {
  it.each([
    ["attempt", 4, ["null", "null", 'mode === "retry" ? { commit, at } : null', "{ commit, at }", "press", "null", "null", "null", "null", "null"]],
    ["republish", 3, ["{ commit, at }", "press", "press", "null", "null", "null", "null"]],
    ["recoverUpdate", 3, ["null", "press", "{ commit, at }"]],
    ["openPublicPullRequest", 3, ["null", "{ commit: null }"]],
    ["publishAfterScanRefusal", 3, ["null", "{ commit, at }"]],
  ] as const)("%s", (name, at, expected) => {
    // The port's own member of the same name takes one object.
    const presses = calls(name).filter((args) => args.length > 1).map((args) => args[at]);
    expect([...presses].sort()).toEqual([...expected].sort());
  });

  it("the sandbox that writes to the public repository is started in two places only, and each asks first", () => {
    expect(calls("runPublishSandbox")).toHaveLength(2);
    expect(calls("heldForNote").length).toBeGreaterThanOrEqual(5);
  });
});
