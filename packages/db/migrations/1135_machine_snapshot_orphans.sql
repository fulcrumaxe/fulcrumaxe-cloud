-- D#845 MC-6a2: two small pieces for a parked machine's snapshots.
--   1. machine_orphan_snapshots: where the orphan sweep records a snapshot in the person's Hetzner project that carries our park labels and has no row in machine_snapshots. One row per (account, image), written by the sweep and
--      removed again when the image is gone or has become a tracked snapshot. The sweep never deletes the image; the person decides. Row security is forced, the identity columns are fixed once a row exists.
--   2. machine_server_stopped(account, runner): platform_ops only, owned by engine_start_definer (1100). True when the runner's managed server is parking, park_failed, parked or starting. The system start issuer asks it before it reads
--      GitHub or spends anything, so a machine that is being stopped or is stopped causes zero requests. It reads managed_servers through the four-column select and policy that 1133 gave engine_start_definer; nothing else is granted.
-- Numbered 1135 by the Team Lead; re-check against main right before merging and renumber to stay above its highest.

CREATE TABLE machine_orphan_snapshots (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id        uuid        NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  credential_id     uuid        NOT NULL,
  provider_image_id text        NOT NULL CONSTRAINT machine_orphan_snapshots_image_check CHECK (provider_image_id ~ '^[0-9]{1,20}$'),
  labels            jsonb       NOT NULL DEFAULT '{}' CONSTRAINT machine_orphan_snapshots_labels_check CHECK (jsonb_typeof(labels) = 'object' AND pg_column_size(labels) <= 4096),
  found_at          timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (account_id, credential_id) REFERENCES machine_provider_credentials (account_id, id) ON DELETE CASCADE,
  UNIQUE (account_id, provider_image_id)
);

ALTER TABLE machine_orphan_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE machine_orphan_snapshots FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON machine_orphan_snapshots TO app_user
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid)))
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid)));
GRANT SELECT, INSERT, DELETE ON machine_orphan_snapshots TO app_user;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'engine_start_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on engine_start_definer; cannot create machine_server_stopped';
    END IF;
    GRANT engine_start_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
  GRANT CREATE ON SCHEMA public TO engine_start_definer;
END
$$;

CREATE FUNCTION public.machine_server_stopped(p_account uuid, p_runner uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $f$
BEGIN
  IF session_user <> 'platform_ops' OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL OR NULLIF(current_setting('app.user_id', true), '') IS NOT NULL THEN
    RAISE EXCEPTION 'machine_server_stopped: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_account IS NULL OR p_runner IS NULL THEN
    RAISE EXCEPTION 'machine_server_stopped: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN EXISTS (SELECT 1 FROM public.managed_servers s WHERE s.account_id = p_account AND s.runner_id = p_runner AND s.status IN ('parking', 'park_failed', 'parked', 'starting'));
END;
$f$;

REVOKE ALL ON FUNCTION public.machine_server_stopped(uuid, uuid) FROM PUBLIC;
ALTER FUNCTION public.machine_server_stopped(uuid, uuid) OWNER TO engine_start_definer;
GRANT EXECUTE ON FUNCTION public.machine_server_stopped(uuid, uuid) TO platform_ops;

DO $$
BEGIN
  EXECUTE 'REVOKE CREATE ON SCHEMA public FROM engine_start_definer';
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE 'REVOKE engine_start_definer FROM CURRENT_USER';
  END IF;
END
$$;
