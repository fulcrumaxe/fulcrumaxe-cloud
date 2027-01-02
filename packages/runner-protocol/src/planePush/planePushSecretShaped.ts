import { hasRefusedShape, publishKeyShape } from "../redact.js";
import type { Refusal } from "./planePush.js";

/**
 * The `secret_shaped` rule of the export mode (ON-27c1): true when the line holds a shape that may refuse (`hasRefusedShape`: what the run path's credential
 * redactor would change, less the mask-only shapes). The pattern list is the one in ../redact.ts; nothing is copied. Kept out of the scan module, which
 * stays pure, and passed to it by the route.
 */
export const secretShaped = (line: string): boolean => hasRefusedShape(line);

/** The narrower rule every publish carries, in every mode (../redact.ts). */
export { publishKeyShape };

/** Every line of a published text (the commit object, the branch, the title, the body) that holds a key shape: by place, line and kind, never the value. */
export function scanKeys(label: string, text: string): Refusal[] {
  const out: Refusal[] = [];
  text.split("\n").forEach((raw, i) => {
    const key = publishKeyShape(raw.replace(/\r$/, ""));
    if (key !== null) out.push({ kind: "secret_shaped", path: label, line: i + 1, rule: key, message: `${label}:${i + 1} matches ${key}` });
  });
  return out;
}
