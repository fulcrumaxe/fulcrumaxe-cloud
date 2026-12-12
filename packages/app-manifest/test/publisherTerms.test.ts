import { describe, expect, it } from "vitest";
import { PUBLISHER_SUBMISSION_LIMITS, PUBLISHER_TERMS_EFFECTIVE_DATE, PUBLISHER_TERMS_PATH, PUBLISHER_TERMS_VERSION } from "../src/index.js";

describe("publisher terms constants", () => {
  it("name the current version, its effective date and where the page is served", () => {
    expect(PUBLISHER_TERMS_VERSION).toBe("publisher-terms-2026-12-12");
    expect(PUBLISHER_TERMS_EFFECTIVE_DATE).toBe("12 December 2026");
    expect(PUBLISHER_TERMS_PATH).toBe("/publisher-terms");
  });

  it("the version id carries the effective date, so a wording change cannot keep an old id by accident", () => {
    const iso = PUBLISHER_TERMS_VERSION.replace("publisher-terms-", "");
    const printed = new Date(`${PUBLISHER_TERMS_EFFECTIVE_DATE} UTC`).toISOString().slice(0, 10);
    expect(iso).toBe(printed);
  });

  it("state the submission limits the marketplace enforces: 3 pending, 1 new listing per rolling 7 days", () => {
    expect(PUBLISHER_SUBMISSION_LIMITS).toEqual({ maxPendingSubmissions: 3, newListingsPerWindow: 1, newListingWindowDays: 7 });
  });
});
