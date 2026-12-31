-- D#6: what a server needs remembered so that its removal stays honest.
-- `net_account_id` and `net_zone_id` are the Cloudflare account and zone its public address was made in, written with the row and never changed. Removal refuses when the settings no longer lead there: a lookup
-- in another account finds nothing, which would read as "removed" while the tunnel and its records stay.
-- `delete_refused_since` is when Hetzner first refused to delete the server. Once such a refusal has lasted a day, the person may remove the server here anyway.
-- app_user reads and writes this table by named columns (1152 for INSERT, 1158 for SELECT), so they are granted here; only the last one is updatable.
-- Rollback: drop the three columns.

ALTER TABLE managed_servers ADD COLUMN net_account_id text CONSTRAINT managed_servers_net_account_id_check CHECK (net_account_id ~ '^[0-9a-f]{32}$');
ALTER TABLE managed_servers ADD COLUMN net_zone_id text CONSTRAINT managed_servers_net_zone_id_check CHECK (net_zone_id ~ '^[A-Za-z0-9]{1,64}$');
ALTER TABLE managed_servers ADD COLUMN delete_refused_since timestamptz;
GRANT SELECT (net_account_id, net_zone_id, delete_refused_since), INSERT (net_account_id, net_zone_id), UPDATE (delete_refused_since) ON managed_servers TO app_user;
