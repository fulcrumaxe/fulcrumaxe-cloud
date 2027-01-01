import { createPool } from "@fx/db/src/pool.js";
import { grantLicence, regrantLicence, revokeLicence } from "../src/machines/licenceAdmin.js";

/**
 * D#6, operator only: gives an account a licence for new servers until a day, takes a licence back, or, after a dispute was won, gives a bought one again. Servers that exist are never touched.
 * Who and why go into the account's audit log, which the account reads: for --by write a role ("support"), not a person's name, and write --reason as the customer may read it.
 *
 *   DATABASE_URL_PLATFORM_OPS=... pnpm --filter @fx/api machine-licence grant --account <id> --kind personal|business --people <n> [--servers <n>] --until <ISO date> --by <role> --reason <text>
 *   DATABASE_URL_PLATFORM_OPS=... pnpm --filter @fx/api machine-licence revoke --licence <id> --by <role> --reason <text>
 *   DATABASE_URL_PLATFORM_OPS=... pnpm --filter @fx/api machine-licence regrant --licence <id> --by <role> --reason <text>
 */
const args = process.argv.slice(2);
const after = (flag: string): string => (args.includes(flag) ? (args[args.indexOf(flag) + 1] ?? "") : "");
const url = process.env.DATABASE_URL_PLATFORM_OPS;
const what = args[0];
if (!url || (what !== "grant" && what !== "revoke" && what !== "regrant")) {
  console.error("usage: DATABASE_URL_PLATFORM_OPS=... machine-licence (grant --account <id> --kind personal|business --people <n> [--servers <n>] --until <ISO date> | revoke --licence <id> | regrant --licence <id>) --by <role> --reason <text>\n"
    + "The account reads --by and --reason in its audit log: write a role, not a person's name.");
  process.exit(2);
}
const pool = createPool(url);
try {
  const said = { by: after("--by"), reason: after("--reason") };
  if (what === "grant") {
    const id = await grantLicence(pool, { accountId: after("--account"), kind: after("--kind"), people: Number(after("--people")), servers: args.includes("--servers") ? Number(after("--servers")) : 1, until: new Date(after("--until")), ...said });
    console.log(`licence ${id} given`);
  } else if (what === "regrant") {
    console.log(`licence ${await regrantLicence(pool, { licenceId: after("--licence"), ...said })} given in place of ${after("--licence")}`);
  } else {
    const { accountId } = await revokeLicence(pool, { licenceId: after("--licence"), ...said });
    console.log(`licence taken back from account ${accountId}`);
  }
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
} finally {
  await pool.end();
}
