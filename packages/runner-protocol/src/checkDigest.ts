import { createHash } from "node:crypto";

/** What a check result is filed under: the command and where it runs, in the one shape the signed job carries. The time cap is not part of it. */
export const checkCommandDigest = (check: { argv: readonly string[]; dev_shell: boolean }): string => createHash("sha256").update(JSON.stringify([check.argv, check.dev_shell])).digest("hex");
