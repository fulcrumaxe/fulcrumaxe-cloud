import { describe, expect, it } from "vitest";
import * as route from "./route";

/** PH-3.13 H6a: the export's own route file has its own limit and answers nothing but POST. */
describe("POST /api/v1/account/export route file", () => {
  it("has a limit of its own, longer than the catch-all's 30 seconds, and exports nothing but POST and the limit", () => {
    expect(route.maxDuration).toBe(300);
    expect(Object.keys(route).sort()).toEqual(["POST", "maxDuration"]);
  });
});
