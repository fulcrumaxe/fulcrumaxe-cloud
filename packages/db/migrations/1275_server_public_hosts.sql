-- D#6: the public names a server was made with (app, files, editor), written with the row and never changed. Removal and the outside check go by these, not by how names happen to be built later.
-- app_user reads and writes this table by named columns, so they are granted here. The operator's login also reads the zone id, to write off the names of a zone that was removed and made again.
-- Rollback: drop the column, revoke the platform_ops grant.

ALTER TABLE managed_servers ADD COLUMN net_hosts text[] CONSTRAINT managed_servers_net_hosts_check CHECK (cardinality(net_hosts) = 3);
GRANT SELECT (net_hosts), INSERT (net_hosts) ON managed_servers TO app_user;
GRANT SELECT (net_zone_id) ON managed_servers TO platform_ops;
