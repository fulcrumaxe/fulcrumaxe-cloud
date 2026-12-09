import { describe, expect, it } from "vitest";
import { CLI_MODEL_NAMES, cliModelNameFor, modelIdForCliName, priceKeyForCliModel } from "../src/index.js";

describe("the price-table id to CLI model name table", () => {
  it("pins each name, confirmed against the installed CLI (2.1.295)", () => {
    expect(CLI_MODEL_NAMES).toEqual({ "haiku-4.5": "claude-haiku-4-5", "sonnet-5": "claude-sonnet-5", "opus-5": "claude-opus-5" });
  });

  it("maps each id to its name, and the inverse finds the id again", () => {
    for (const [id, name] of Object.entries(CLI_MODEL_NAMES)) {
      expect(cliModelNameFor(id)).toBe(name);
      expect(modelIdForCliName(name)).toBe(id);
      expect(name).not.toBe(id);
    }
  });

  it("knows no other string: not a CLI name, an alias, or an inherited property", () => {
    for (const bad of ["opus", "claude-opus-5", "opus-4", "", "constructor", "__proto__", "toString", "hasOwnProperty"]) expect(cliModelNameFor(bad), bad).toBeUndefined();
    for (const bad of ["opus-5", "opus", "constructor", ""]) expect(modelIdForCliName(bad), bad).toBeUndefined();
  });
});

describe("priceKeyForCliModel", () => {
  it("spells the plan-data key of a CLI model id", () => {
    expect(priceKeyForCliModel("claude-sonnet-5-5")).toBe("sonnet-5.5");
    expect(priceKeyForCliModel("claude-sonnet-5")).toBe("sonnet-5");
    expect(priceKeyForCliModel("claude-haiku-4-5")).toBe("haiku-4.5");
    expect(priceKeyForCliModel("claude-opus-4-8")).toBe("opus-4.8");
    expect(priceKeyForCliModel("claude-opus-5-20261001")).toBe("opus-5");
    expect(priceKeyForCliModel("claude-sonnet-5-5-20261001")).toBe("sonnet-5.5");
    expect(priceKeyForCliModel("claude-sonnet-5-5[1m]")).toBe("sonnet-5.5");
  });
  it("agrees with the CLI names of the price-table ids", () => {
    for (const [id, name] of Object.entries(CLI_MODEL_NAMES)) expect(priceKeyForCliModel(name)).toBe(id);
  });
  it("leaves anything that is not a CLI id unchanged", () => {
    for (const s of ["sonnet-5", "sonnet-5.5", "opus", "gpt-5", "claude-mystery-1", "claude-sonnet", "constructor", "", "claude-opus-5[fast]", "claude-sonnet-5-5[2m]", "claude-opus-5[]", "claude-sonnet-5-5[1M]"]) expect(priceKeyForCliModel(s), s).toBe(s);
  });
});
