import { describe, expect, it } from "vitest";
import * as route from "./route";

/** D#955: the generate route's own file has a limit that covers the 90 second model timeout, and answers nothing but POST. */
describe("POST /api/v1/account/wallpapers/generate route file", () => {
  it("has a limit of at least 100 seconds and exports nothing but POST and the limit", () => {
    expect(route.maxDuration).toBeGreaterThanOrEqual(100);
    expect(Object.keys(route).sort()).toEqual(["POST", "maxDuration"]);
  });
});
