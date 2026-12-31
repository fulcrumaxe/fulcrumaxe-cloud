-- D#6: two facts a server's removal needs.
-- `delete_refused_last` is when Hetzner last refused to delete the server (`delete_refused_since`, 1271, is when it first did). A refusal counts as lasting only while it keeps being refused.
-- `net_gone_at` is set by an operator, never by a customer, when the Cloudflare account a server's public names were made in no longer exists: removal then leaves the names alone.
-- platform_ops is the operator's login. It already reads (account_id, net_domain, status) through 1270's policy; it gets the few columns the write-off shows and the one it sets.
-- Rollback: drop the policy, revoke the platform_ops grants and drop the two columns.

ALTER TABLE managed_servers ADD COLUMN delete_refused_last timestamptz;
ALTER TABLE managed_servers ADD COLUMN net_gone_at timestamptz;
GRANT SELECT (delete_refused_last, net_gone_at), UPDATE (delete_refused_last) ON managed_servers TO app_user;
GRANT SELECT (id, name, net_account_id, net_gone_at), UPDATE (net_gone_at) ON managed_servers TO platform_ops;
CREATE POLICY platform_ops_public_address_write_off ON managed_servers FOR UPDATE TO platform_ops
  USING (net_domain IS NOT NULL) WITH CHECK (net_domain IS NOT NULL);
