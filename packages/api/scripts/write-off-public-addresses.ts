import { createPool } from "@fx/db/src/pool.js";
import { writeOffAddresses } from "../src/machines/writeOffAddresses.js";

/**
 * D#6, operator only: marks the public names of a Cloudflare account that no longer exists as gone, so their servers can be removed. A dry run that names the servers unless `--apply` is given.
 *
 *   DATABASE_URL_PLATFORM_OPS=... FX_TUNNEL_ACCOUNT_ID=<the one set now> pnpm --filter @fx/api write-off-addresses --old-account <32 hex> [--apply]
 */
const args = process.argv.slice(2);
const at = args.indexOf("--old-account");
const oldAccountId = at >= 0 ? args[at + 1] : undefined;
const url = process.env.DATABASE_URL_PLATFORM_OPS;
if (!oldAccountId || !url) {
  console.error("usage: DATABASE_URL_PLATFORM_OPS=... write-off-addresses --old-account <32 hex> [--apply]");
  process.exit(2);
}
const apply = args.includes("--apply");
const pool = createPool(url);
try {
  const servers = await writeOffAddresses(pool, { oldAccountId, currentAccountId: process.env.FX_TUNNEL_ACCOUNT_ID, apply });
  for (const s of servers) console.log(`${s.accountId}  ${s.name}  ${s.id}  ${s.status}  ${s.domain}`);
  console.log(apply ? `${servers.length} marked as gone, one audit entry each.` : `${servers.length} would be marked as gone. Nothing was changed; run again with --apply.`);
} finally {
  await pool.end();
}
