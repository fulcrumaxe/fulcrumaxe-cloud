import { createHash, randomInt } from "node:crypto";
import { BOOT_REPORT_PREFIX, BOOT_REPORT_SECRET } from "./userData.js";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** FU-471: `fxbr_` and 40 characters drawn uniformly from 62, about 238 bits. Only the SHA-256 of it is ever stored; the secret goes into the server's user_data and nowhere else. */
export function newBootReportSecret(): string {
  let text = "";
  for (let i = 0; i < 40; i++) text += ALPHABET[randomInt(ALPHABET.length)];
  return `${BOOT_REPORT_PREFIX}${text}`;
}

/** The hash stored on the server's row and looked up by the report route. A value that is not in the secret's form has no hash (null), so the route can ignore it without a query. */
export function hashBootReportSecret(secret: string): string | null {
  return BOOT_REPORT_SECRET.test(secret) ? createHash("sha256").update(secret, "utf8").digest("hex") : null;
}
