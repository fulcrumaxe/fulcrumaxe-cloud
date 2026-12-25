import { hasRefusedShape } from "../redact.js";

/**
 * The `secret_shaped` rule of the export mode (ON-27c1): true when the line holds a shape that may refuse (`hasRefusedShape`: what the run path's credential
 * redactor would change, less the mask-only shapes). The pattern list is the one in ../redact.ts; nothing is copied. Kept out of the scan module, which
 * stays pure, and passed to it by the route.
 */
export const secretShaped = (line: string): boolean => hasRefusedShape(line);
