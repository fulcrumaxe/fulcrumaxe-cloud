import { createPool } from "@fx/db/src/pool.js";
import { grantLicence, revokeLicence } from "../src/machines/licenceAdmin.js";

/**
 * D#6, operator only: gives an account a licence for new servers until a day, or takes a licence back. Servers that exist are never touched. Who and why go into the account's audit log.
 *
 *   DATABASE_URL_PLATFORM_OPS=... pnpm --filter @fx/api machine-licence grant --account <id> --kind personal|business --people <n> [--servers <n>] --until <ISO date> --by <name> --reason <text>
 *   DATABASE_URL_PLATFORM_OPS=... pnpm --filter @fx/api machine-licence revoke --licence <id> --by <name> --reason <text>
 */
const args = process.argv.slice(2);
const after = (flag: string): string => (args.includes(flag) ? (args[args.indexOf(flag) + 1] ?? "") : "");
const url = process.env.DATABASE_URL_PLATFORM_OPS;
const what = args[0];
if (!url || (what !== "grant" && what !== "revoke")) {
  console.error("usage: DATABASE_URL_PLATFORM_OPS=... machine-licence (grant --account <id> --kind personal|business --people <n> [--servers <n>] --until <ISO date> | revoke --licence <id>) --by <name> --reason <text>");
  process.exit(2);
}
const pool = createPool(url);
try {
  if (what === "grant") {
    const id = await grantLicence(pool, { accountId: after("--account"), kind: after("--kind"), people: Number(after("--people")), servers: args.includes("--servers") ? Number(after("--servers")) : 1, until: new Date(after("--until")), by: after("--by"), reason: after("--reason") });
    console.log(`licence ${id} given`);
  } else {
    const { accountId } = await revokeLicence(pool, { licenceId: after("--licence"), by: after("--by"), reason: after("--reason") });
    console.log(`licence taken back from account ${accountId}`);
  }
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
} finally {
  await pool.end();
}
