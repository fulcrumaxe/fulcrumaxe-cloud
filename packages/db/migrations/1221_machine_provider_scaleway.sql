-- D#587 (Scaleway Elastic Metal, slice S1): the machine tables learn a second provider, scaleway_elastic_metal. Nothing here changes a Hetzner row or what a Hetzner
-- row may hold: each widened check keeps Hetzner's old pattern for kind = 'hetzner_cloud' and adds the Scaleway pattern for the new kind, so a row is still
-- checked against its own provider's shape and no other.
--
--  1. machine_provider_credentials.provider and managed_servers.kind accept 'scaleway_elastic_metal'.
--  2. managed_servers.provider_server_id and provider_ssh_key_id: Hetzner's numeric id, or (Scaleway) a UUID. server_type: Hetzner's lower-case name, or (Scaleway)
--     an offer name, which has upper-case letters and may be longer.
--  3. New columns, all unused until the API slice that connects Scaleway lands:
--     machine_provider_credentials.provider_scope  the Scaleway project id (not secret); NULL for Hetzner, required for Scaleway.
--     managed_servers.provider_offer_id            the Scaleway offer's UUID; NULL for Hetzner.
--     managed_servers.price_setup_fee              a one-time fee stamped at create, 0 where there is none.
--     managed_servers.price_basis                  'gross' (as every Hetzner price is stamped) or 'net' (a price before VAT).
--  4. fake_provider_state accepts the 'scaleway' fake.
--
-- Not done here: machine_sweep_credentials() (1055) stays Hetzner-only. The 6-hourly sweep opens every row it returns with a Hetzner client, so returning a Scaleway
-- credential before the Scaleway sweep exists would hand it the wrong provider. The API slice widens it together with the sweep.
--
-- Numbered 1221: re-check against main right before merging and renumber to stay above its highest.

ALTER TABLE machine_provider_credentials DROP CONSTRAINT machine_provider_credentials_provider_check;
ALTER TABLE machine_provider_credentials ADD CONSTRAINT machine_provider_credentials_provider_check CHECK (provider IN ('hetzner_cloud', 'scaleway_elastic_metal'));
ALTER TABLE machine_provider_credentials ADD COLUMN provider_scope text CONSTRAINT machine_credentials_scope_check CHECK (provider_scope ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');
ALTER TABLE machine_provider_credentials ADD CONSTRAINT machine_credentials_scope_per_provider CHECK ((provider = 'hetzner_cloud' AND provider_scope IS NULL) OR (provider = 'scaleway_elastic_metal' AND provider_scope IS NOT NULL));
GRANT SELECT (provider_scope) ON machine_provider_credentials TO app_user;

ALTER TABLE managed_servers DROP CONSTRAINT managed_servers_kind_check;
ALTER TABLE managed_servers ADD CONSTRAINT managed_servers_kind_check CHECK (kind IN ('hetzner_cloud', 'scaleway_elastic_metal'));

ALTER TABLE managed_servers DROP CONSTRAINT managed_servers_provider_server_id_check;
ALTER TABLE managed_servers ADD CONSTRAINT managed_servers_provider_server_id_check CHECK (
  provider_server_id IS NULL
  OR (kind = 'hetzner_cloud' AND provider_server_id ~ '^[0-9]{1,20}$')
  OR (kind = 'scaleway_elastic_metal' AND provider_server_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
);
ALTER TABLE managed_servers DROP CONSTRAINT managed_servers_server_type_check;
ALTER TABLE managed_servers ADD CONSTRAINT managed_servers_server_type_check CHECK (
  server_type IS NULL
  OR (kind = 'hetzner_cloud' AND server_type ~ '^[a-z0-9][a-z0-9._-]{0,31}$')
  OR (kind = 'scaleway_elastic_metal' AND server_type ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$')
);
ALTER TABLE managed_servers DROP CONSTRAINT managed_servers_ssh_key_check;
ALTER TABLE managed_servers ADD CONSTRAINT managed_servers_ssh_key_check CHECK (
  provider_ssh_key_id IS NULL
  OR (kind = 'hetzner_cloud' AND provider_ssh_key_id ~ '^[0-9]{1,20}$')
  OR (kind = 'scaleway_elastic_metal' AND provider_ssh_key_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
);

ALTER TABLE managed_servers ADD COLUMN provider_offer_id text CONSTRAINT managed_servers_offer_id_check CHECK (provider_offer_id IS NULL OR (kind = 'scaleway_elastic_metal' AND provider_offer_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'));
ALTER TABLE managed_servers ADD COLUMN price_setup_fee numeric(12, 4) NOT NULL DEFAULT 0 CONSTRAINT managed_servers_setup_fee_check CHECK (price_setup_fee >= 0);
ALTER TABLE managed_servers ADD COLUMN price_basis text NOT NULL DEFAULT 'gross' CONSTRAINT managed_servers_price_basis_check CHECK (price_basis IN ('gross', 'net'));

ALTER TABLE fake_provider_state DROP CONSTRAINT fake_provider_state_provider_check;
ALTER TABLE fake_provider_state ADD CONSTRAINT fake_provider_state_provider_check CHECK (provider IN ('hetzner', 'scaleway'));
