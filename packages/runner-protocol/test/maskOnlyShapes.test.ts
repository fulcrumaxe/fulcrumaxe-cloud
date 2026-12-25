import { describe, expect, it } from "vitest";
import { HIGH_CONFIDENCE_NAMES, MASK_ONLY_NAMES, SPLIT_MASK_SHAPES, hasHighConfidenceSecret, hasRefusedShape, redactShapes } from "../src/index.js";
import { secretShaped } from "../src/planePush/index.js";

/** Values are built here, so that no key stands in the source. */
const AIZA = ["AIza", "SyD4kQ9xWm2pLr7tVb3nHc6yJf1gZe8uAs0"].join("");
const WEB_CONFIG = `// src/firebase.ts
const app = initializeApp({ authDomain: "acme-board.firebaseapp.com", projectId: "acme-board", appId: "1:12345:web:abc" });
<script src="https://maps.googleapis.com/maps/api/js?v=weekly&libraries=places"></script>
The Maps browser key is ${AIZA} and is limited to our domain.`;

const REFUSED: [string, string][] = [
  ["a private-key service account", ['{"type":"service_account","private_key":"-----BEGIN PRIVATE', ' KEY-----\\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj\\n-----END PRIVATE', ' KEY-----\\n"}'].join("")],
  ["a GitLab token", ["glpat", "-", "A1b2C3d4E5f6G7h8I9j0"].join("")],
  ["an npm token", ["npm", "_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("")],
];

describe("a Google API key is masked and never refuses", () => {
  it("lets an ordinary Firebase web config through every refusal", () => {
    expect(hasHighConfidenceSecret(WEB_CONFIG)).toBe(false);
    expect(hasRefusedShape(WEB_CONFIG)).toBe(false);
    for (const line of WEB_CONFIG.split("\n")) expect(secretShaped(line), line).toBe(false);
  });

  it("still masks it, whole and where split keys are looked for", () => {
    expect(redactShapes(WEB_CONFIG)).not.toContain(AIZA);
    expect(SPLIT_MASK_SHAPES.map((shape) => shape.name)).toContain("google_api_key");
    expect(MASK_ONLY_NAMES.filter((name) => HIGH_CONFIDENCE_NAMES.includes(name))).toEqual([]);
  });

  it.each(REFUSED)("still refuses %s", (_name, text) => {
    expect(hasHighConfidenceSecret(text)).toBe(true);
    expect(hasRefusedShape(text)).toBe(true);
    expect(secretShaped(text)).toBe(true);
  });
});
