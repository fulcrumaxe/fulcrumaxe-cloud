import { createPool } from "@fx/db/src/pool.js";
import { tunnelHome, zoneState } from "../src/machines/tunnel.js";
import { tunnelSettings } from "../src/machines/workspaces.js";
import { writeOffAddresses } from "../src/machines/writeOffAddresses.js";

/**
 * D#6, operator only: marks the public names of a Cloudflare account that no longer exists, or of a zone that was removed and made again, as gone, so their servers can be removed. A dry run that names
 * the servers unless `--apply` is given.
 *
 *   DATABASE_URL_PLATFORM_OPS=... FX_TUNNEL_ACCOUNT_ID=<the one set now> pnpm --filter @fx/api write-off-addresses --old-account <32 hex> [--apply]
 *   DATABASE_URL_PLATFORM_OPS=... FX_TUNNEL_DOMAIN=... FX_TUNNEL_ACCOUNT_ID=... FX_TUNNEL_API_TOKEN=... pnpm --filter @fx/api write-off-addresses --old-zone <zone id> [--apply]
 *   DATABASE_URL_PLATFORM_OPS=... pnpm --filter @fx/api write-off-addresses --unnamed <server id> [--apply]
 *
 * The last is for a server whose row holds no names, which can't be removed from the app: first remove its DNS records, certificate and tunnel at Cloudflare by hand.
 */
const args = process.argv.slice(2);
const after = (flag: string): string | undefined => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const oldAccount = after("--old-account"), oldZone = after("--old-zone"), unnamed = after("--unnamed");
const url = process.env.DATABASE_URL_PLATFORM_OPS;
if (!url || [oldAccount, oldZone, unnamed].filter((v) => v !== undefined).length !== 1) {
  console.error("usage: DATABASE_URL_PLATFORM_OPS=... write-off-addresses (--old-account <32 hex> | --old-zone <zone id> | --unnamed <server id>) [--apply]");
  process.exit(2);
}
const apply = args.includes("--apply");
// For a zone, Cloudflare is asked (read only) which zone the domain is now, and whether the old one is still there.
const settings = oldZone === undefined ? null : tunnelSettings();
if (oldZone !== undefined && settings === null) {
  console.error("--old-zone needs FX_TUNNEL_DOMAIN, FX_TUNNEL_ACCOUNT_ID and FX_TUNNEL_API_TOKEN");
  process.exit(2);
}
const currentZone = settings === null ? undefined : (await tunnelHome(settings)).zoneId;
const pool = createPool(url);
try {
  const servers = await writeOffAddresses(pool, unnamed !== undefined
    ? { kind: "unnamed", serverId: unnamed, apply }
    : oldZone === undefined
      ? { kind: "account", oldId: oldAccount!, currentId: process.env.FX_TUNNEL_ACCOUNT_ID, apply }
      : { kind: "zone", oldId: oldZone, currentId: currentZone, apply, domain: settings!.domain, oldZone: () => zoneState(settings!, oldZone) });
  for (const s of servers) console.log(`${s.accountId}  ${s.name}  ${s.id}  ${s.status}  ${s.domain}`);
  console.log(oldZone === undefined ? "Nothing was checked at Cloudflare: this goes by what the rows say." :"Cloudflare says the old zone is gone. Only rows made under the domain that is set are listed.");
  console.log(apply ? `${servers.length} marked as gone, one audit entry each.` : `${servers.length} would be marked as gone. Nothing was changed; run again with --apply.`);
} finally {
  await pool.end();
}
