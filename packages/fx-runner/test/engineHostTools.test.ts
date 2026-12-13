import { describe, expect, it } from "vitest";
import { ENGINE_HOST_COMMANDS, engineHostToolsWarning, missingEngineHostCommands } from "../src/engineHostTools.js";

describe("engine host tools", () => {
  it("lists jq, flock, curl, rsync and stty (the sign-in relay widens the terminal with it, bug 93) with the tools the engine's preflight names", () => {
    expect(ENGINE_HOST_COMMANDS).toEqual(expect.arrayContaining(["git", "gh", "python3", "node", "jq", "flock", "curl", "rsync", "stty"]));
  });
  it("names only the commands that are missing, in list order", () => {
    expect(missingEngineHostCommands(() => true)).toEqual([]);
    expect(missingEngineHostCommands((n) => n !== "jq" && n !== "curl")).toEqual(["jq", "curl"]);
  });
  it("says nothing when nothing is missing and gives one fix sentence otherwise", () => {
    expect(engineHostToolsWarning([])).toBeUndefined();
    expect(engineHostToolsWarning(["jq"])).toBe("the engine needs jq on this machine and it is not on the PATH: install it with your package manager (for example apt install jq), then run doctor again");
    expect(engineHostToolsWarning(["jq", "flock"])).toContain("they are not on the PATH");
  });
});
