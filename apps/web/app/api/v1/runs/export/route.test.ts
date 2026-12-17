import { describe, expect, it } from "vitest";
import * as route from "./route";

/** D#31 API-3a follow-up: the export's own route file has its own limit and answers nothing but GET. */
describe("GET /api/v1/runs/export route file", () => {
  it("has a limit of its own, longer than the catch-all's 30 seconds, and exports nothing but GET and the limit", () => {
    expect(route.maxDuration).toBe(300);
    expect(Object.keys(route).sort()).toEqual(["GET", "maxDuration"]);
  });
});
