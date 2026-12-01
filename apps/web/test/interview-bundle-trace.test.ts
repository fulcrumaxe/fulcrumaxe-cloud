import { describe, expect, it } from "vitest";
// Next ships picomatch compiled, with no type declarations.
// @ts-expect-error TS7016
import picomatch from "next/dist/compiled/picomatch";
import { normalizeAppPath } from "next/dist/shared/lib/router/utils/app-paths";
import nextConfig from "../next.config.mjs";

// The deploy writes the interview template bundle next to this app and Next's output tracing only packs files the code imports,
// so the config must list it for the function that serves the API (every /api/v1 route is the one catch-all handler).
// Next applies each include key as a picomatch glob ({ dot: true, contains: true }) to normalizeAppPath(entry name),
// which keeps the "/app" prefix, so the test runs that same match instead of comparing strings.
const includes = (nextConfig as unknown as { outputFileTracingIncludes?: Record<string, string[]> }).outputFileTracingIncludes ?? {};
const matches = (key: string, entry: string): boolean => picomatch(key, { dot: true, contains: true })(entry);
const ENTRY = normalizeAppPath("app/api/v1/[...path]/route");

describe("interview bundle output tracing", () => {
  it("includes ./interview-bundle.json for the API catch-all route and no other key", () => {
    expect(includes).toEqual({ "/api/v1/\\[...path\\]": ["./interview-bundle.json"] });
  });

  it("every include key matches the catch-all route the way Next matches it", () => {
    expect(ENTRY).toBe("/app/api/v1/[...path]");
    for (const key of Object.keys(includes)) expect(matches(key, ENTRY)).toBe(true);
  });

  it("the unescaped key would not match (brackets read as a character class)", () => {
    expect(matches("/api/v1/[...path]", ENTRY)).toBe(false);
  });
});
