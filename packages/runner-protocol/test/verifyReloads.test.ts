import { describe, expect, it } from "vitest";
import { CURRENT_PROTOCOL_VERSION, VERIFY_RELOADS_PROTOCOL, VERIFY_WRITES_PROTOCOL } from "../src/messages.js";

// Bug 177 (D#587): the answer key `reloads_seen` is new, and an older cloud's strict parse refuses a key it does not know, so a runner that writes it is a new protocol number.
describe("the protocol number of reloads_seen", () => {
  it("is one above the number that added writes_seen, and is the current one", () => {
    expect(VERIFY_RELOADS_PROTOCOL).toBe(VERIFY_WRITES_PROTOCOL + 1);
    expect(CURRENT_PROTOCOL_VERSION).toBeGreaterThanOrEqual(VERIFY_RELOADS_PROTOCOL);
  });
});
