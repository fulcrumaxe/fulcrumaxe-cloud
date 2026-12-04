import Ajv2020 from "ajv/dist/2020.js";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { manifestJsonSchema, manifestSchema } from "../src/index.js";

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));
const load = (dir: "valid" | "invalid"): [string, unknown][] =>
  readdirSync(here(`../fixtures/${dir}`))
    .sort()
    .map((f) => [f, JSON.parse(readFileSync(here(`../fixtures/${dir}/${f}`), "utf8"))]);

describe("app-manifest.schema.json", () => {
  const emitted = JSON.parse(readFileSync(here("../app-manifest.schema.json"), "utf8"));

  it("is exactly what the zod source emits (run `pnpm --filter @fx/app-manifest gen` after a change)", () => {
    expect(emitted).toEqual(manifestJsonSchema());
  });

  // Ajv shares no code with zod: it reads only the emitted JSON file, so a rule the zod source holds but the file lost shows up here.
  const validate = new Ajv2020({ strict: false, allErrors: true }).compile(emitted);

  it("accepts every conformance fixture marked valid", () => {
    const fixtures = load("valid");
    expect(fixtures.length).toBeGreaterThan(0);
    for (const [name, doc] of fixtures) expect(validate(doc), `${name}: ${JSON.stringify(validate.errors)}`).toBe(true);
  });

  it("rejects every conformance fixture marked invalid", () => {
    const fixtures = load("invalid");
    expect(fixtures.length).toBeGreaterThan(10);
    for (const [name] of fixtures) expect(validate(fixtures.find(([n]) => n === name)![1]), name).toBe(false);
  });

  it("zod-only fixtures hold cross-field rules the JSON Schema cannot express", () => {
    for (const f of readdirSync(here("../fixtures/zod-only"))) expect(manifestSchema.safeParse(JSON.parse(readFileSync(here(`../fixtures/zod-only/${f}`), "utf8"))).success, f).toBe(false);
  });

  it("agrees with the zod source on every fixture, valid and invalid", () => {
    for (const [name, doc] of [...load("valid"), ...load("invalid")]) {
      expect(manifestSchema.safeParse(doc).success, name).toBe(validate(doc));
    }
  });
});
