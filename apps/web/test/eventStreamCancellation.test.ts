import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * A stream whose page is gone must end, or it holds its slot and its function until the idle close. Vercel fires the request's abort signal only for functions
 * `vercel.json` says support cancellation, and a pattern that matches nothing does nothing. That the platform matches these patterns is shown by a deployment only.
 */
const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
const config = JSON.parse(readFileSync(join(WEB, "vercel.json"), "utf8")) as { functions: Record<string, { maxDuration?: number; supportsCancellation?: boolean }> };
const routes = readdirSync(join(WEB, "app"), { recursive: true, encoding: "utf8" })
  .map((f) => relative(WEB, join(WEB, "app", f)).replaceAll("\\", "/"))
  .filter((f) => /\/route\.ts$/.test(f));
const source = (file: string): string => readFileSync(join(WEB, file), "utf8");
/** `*` stands for one path segment; nothing else is a pattern here. */
const matches = (pattern: string): string[] => routes.filter((f) => new RegExp(`^${pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")}$`).test(f));
const cancellable = Object.entries(config.functions).filter(([, f]) => f.supportsCancellation === true);
const streams = routes.filter((f) => source(f).includes("handleEventsRequest(")).sort();

describe("the event streams end when their client goes", () => {
  it("cancellation is on for the two event routes and nothing else", () => {
    expect(streams).toEqual(["app/api/v1/events/route.ts", "app/api/v1/runs/[id]/events/route.ts"]);
    expect(cancellable.map(([pattern]) => pattern)).toEqual(["app/api/v1/events/route.ts", "app/api/v1/runs/*/events/route.ts"]);
    expect(cancellable.map(([pattern]) => matches(pattern))).toEqual(streams.map((f) => [f]));
  });

  it("each keeps its own duration, and keeps the function alive until its slot is freed", () => {
    for (const [pattern, fn] of cancellable) {
      const text = source(matches(pattern)[0]!);
      expect(text).toContain(`export const maxDuration = ${fn.maxDuration};`);
      expect(text).toContain("keepAlive: waitUntil });");
    }
  });
});
