import { SANDBOX_EXCUSED_READS } from "@fx/pipeline";
import { describe, expect, it } from "vitest";
import { verifyFirewallRoutes, VERIFY_SHELL_WITHHELD } from "../src/verifyFirewallRoutes.js";
import { ROUTES } from "../src/routes/index.js";
import { verifyClassOfOperation } from "../src/verifyClasses.js";

/** D#6 P4c: a refused read the verdict lets go must be one the verify classes refuse on purpose. */
describe("the reads a sandbox verdict excuses", () => {
  it.each(SANDBOX_EXCUSED_READS.map((r) => r.path))("%s is a read these sessions are refused", (path) => {
    // The plan list is not an operation: it is one of the reads behind the shell's session route, which the firewall keeps closed.
    if (path === VERIFY_SHELL_WITHHELD) {
      expect(verifyFirewallRoutes().filter((r) => r.method === "GET" && r.path === path).map((r) => r.open)).toEqual([false]);
      return;
    }
    const operations = ROUTES.filter((r) => r.method === "GET" && r.path === path);
    expect(operations.map((r) => verifyClassOfOperation(r))).toEqual(["refuse_read"]);
  });

  it("names only reads", () => {
    expect([...new Set(SANDBOX_EXCUSED_READS.map((r) => r.method))]).toEqual(["GET"]);
  });
});
