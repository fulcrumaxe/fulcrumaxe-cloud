import { describe, expect, it } from "vitest";
import { SANDBOX_EXCUSED_READS } from "@fx/pipeline";
import { verifyExcusedNames } from "../src/verifyExcusedNames.js";
import { ROUTES } from "../src/routes/index.js";
import { VERIFY_PLAN_LIST_PATH, verifyAllowsRequest } from "../src/verifyClasses.js";

/** D#6 P5: each excused read in the form #1956 stores its refusal in. */
describe("excused reads, as stored", () => {
  const names = verifyExcusedNames();

  it("is one stored name per entry", () => {
    expect([...names].sort()).toEqual(
      ["GET /api/plans", "GET estimateProposals", "GET getAccount", "GET getAutostartEnvelope", "GET getEngineUsage", "GET getSiteBilling"].sort(),
    );
  });

  it.each(SANDBOX_EXCUSED_READS)("$path: the stored form is the one the refusing code writes, and a write there is not excused", ({ path }) => {
    const operations = ROUTES.filter((r) => r.path === path);
    if (operations.length === 0) {
      // Refused by the middleware under its own path.
      expect(path).toBe(VERIFY_PLAN_LIST_PATH);
      expect(names.has(`GET ${path}`)).toBe(true);
      expect(names.has(`POST ${path}`)).toBe(false);
      return;
    }
    const read = operations.find((r) => r.method === "GET")!;
    // The dispatcher records `{ method, route: operationId }`, and only for what the classes refuse.
    expect(verifyAllowsRequest("GET", read)).toBe(false);
    expect(names.has(`GET ${read.operationId}`)).toBe(true);
    for (const write of operations.filter((r) => r.method !== "GET")) expect(names.has(`${write.method} ${write.operationId}`), write.operationId).toBe(false);
    expect(names.has(`POST ${read.operationId}`)).toBe(false);
  });
});
