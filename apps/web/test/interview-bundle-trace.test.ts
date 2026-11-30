import { describe, expect, it } from "vitest";
import nextConfig from "../next.config.mjs";

// The deploy writes the interview template bundle next to this app and Next's output tracing only packs files the code imports,
// so the config must list it for the function that serves the API (every /api/v1 route is the one catch-all handler).
describe("interview bundle output tracing", () => {
  it("includes ./interview-bundle.json for the API catch-all route and no other key", () => {
    const config = nextConfig as unknown as { outputFileTracingIncludes?: Record<string, string[]> };
    expect(config.outputFileTracingIncludes).toEqual({ "/api/v1/[...path]": ["./interview-bundle.json"] });
  });
});
