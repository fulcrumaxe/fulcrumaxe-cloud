-- FU-471 (D#587): a rented server reports each setup step to the cloud, so a server that sits in "Registering" for many minutes can say where it is.
--
--  1. managed_servers gains five columns. boot_report_sha256 is the SHA-256 of a random per-server report secret (fxbr_...) minted when the row is made; the secret
--     itself goes only into the server's user_data. The other four are the last step the boot script reported: its name (the ten fixed stage names), 'started' or
--     'failed', a short error class (a snake_case word, never text from the server) and when it was reported. None of the four is writable by app_user.
--  2. The hash is readable by no one but the definer below. app_user and machine_ops held a table-wide SELECT on managed_servers, which covers every column, so app_user is
--     re-granted SELECT column by column on everything EXCEPT the hash (a column cannot be taken out of a table-wide grant), and machine_ops (the retention prune of long-deleted rows) on id and deleted_at, the two columns its prune reads. A later migration that adds a column
--     to managed_servers and wants app_user to read it must grant it by name. INSERT (boot_report_sha256) goes to app_user: the create writes the hash with the row.
--  3. machine_server_boot_report(p_sha256, p_stage, p_status, p_class) is the one reader and the one writer of the four step columns. The route that calls it has no
--     session and no account (a booting server has neither), so the row is found by the hash alone, through two row policies of runner_provisioning_definer that
--     compare the hash with a transaction-local setting the function sets from its own argument. It writes only the row whose hash matches, only while the
--     server is still being set up (creating .. needs_claude_login, not deleted), and ALWAYS returns the same text: a wrong hash, a finished row, a deleted row
--     and a malformed argument are indistinguishable from a write. Nothing is raised for bad input, so the route cannot become an oracle for which hashes exist.
--
-- The definer is runner_provisioning_definer (0786). EXECUTE goes to app_user alone (the pool the public route uses), after REVOKE ALL FROM PUBLIC.
-- Rollback: DROP FUNCTION machine_server_boot_report(text, text, text, text); DROP POLICY boot_report_definer_select ON managed_servers; DROP POLICY boot_report_definer_update ON managed_servers; the five columns can be dropped once nothing reads them.
-- Numbered 1158: re-check against main right before merging and renumber to stay above its highest.

ALTER TABLE managed_servers
  ADD COLUMN boot_report_sha256 text CONSTRAINT managed_servers_boot_report_sha256_check CHECK (boot_report_sha256 ~ '^[0-9a-f]{64}$'),
  ADD COLUMN boot_stage text CONSTRAINT managed_servers_boot_stage_check CHECK (boot_stage IN (
    '01-metadata-drop', '02-user', '03-upgrades', '04-packages', '05-claude', '06-runner', '07-register', '08-service', '09-ssh', '10-verify')),
  ADD COLUMN boot_stage_status text CONSTRAINT managed_servers_boot_stage_status_check CHECK (boot_stage_status IN ('started', 'failed')),
  ADD COLUMN boot_error_class text CONSTRAINT managed_servers_boot_error_class_check CHECK (boot_error_class IN ('stage_failed')),
  ADD COLUMN boot_stage_at timestamptz,
  ADD CONSTRAINT managed_servers_boot_stage_together CHECK (
    (boot_stage IS NULL) = (boot_stage_status IS NULL) AND (boot_stage IS NULL) = (boot_stage_at IS NULL)
    AND (boot_error_class IS NULL OR boot_stage_status = 'failed'));
CREATE UNIQUE INDEX managed_servers_boot_report_sha256 ON managed_servers (boot_report_sha256) WHERE boot_report_sha256 IS NOT NULL;

-- ---- the hash is read by the definer alone --------------------------------------------------------------------------------------------------------------

DO $$
DECLARE
  cols text;
BEGIN
  SELECT string_agg(format('%I', a.attname), ', ' ORDER BY a.attnum) INTO cols
    FROM pg_attribute a
   WHERE a.attrelid = 'public.managed_servers'::regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attname <> 'boot_report_sha256';
  REVOKE SELECT ON public.managed_servers FROM app_user;
  EXECUTE format('GRANT SELECT (%s) ON public.managed_servers TO app_user', cols);
END
$$;
-- machine_ops (1035) reads the table only to prune long-deleted servers: its prune function and its row policy name id and deleted_at and nothing else.
REVOKE SELECT ON managed_servers FROM machine_ops;
GRANT SELECT (id, deleted_at) ON managed_servers TO machine_ops;
GRANT INSERT (boot_report_sha256) ON managed_servers TO app_user;

-- ---- the definer ------------------------------------------------------------------------------------------------------------------------------------------

GRANT SELECT (id, status, deleted_at, boot_report_sha256), UPDATE (boot_stage, boot_stage_status, boot_error_class, boot_stage_at) ON managed_servers TO runner_provisioning_definer;
CREATE POLICY boot_report_definer_select ON managed_servers FOR SELECT TO runner_provisioning_definer
  USING (boot_report_sha256 IS NOT NULL AND boot_report_sha256 = NULLIF(current_setting('app.boot_report_sha256', true), ''));
CREATE POLICY boot_report_definer_update ON managed_servers FOR UPDATE TO runner_provisioning_definer
  USING (boot_report_sha256 IS NOT NULL AND boot_report_sha256 = NULLIF(current_setting('app.boot_report_sha256', true), ''))
  WITH CHECK (boot_report_sha256 IS NOT NULL AND boot_report_sha256 = NULLIF(current_setting('app.boot_report_sha256', true), ''));

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'runner_provisioning_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on runner_provisioning_definer; cannot ALTER FUNCTION ... OWNER TO runner_provisioning_definer';
    END IF;
    GRANT runner_provisioning_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO runner_provisioning_definer;

CREATE FUNCTION machine_server_boot_report(p_sha256 text, p_stage text, p_status text, p_class text)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'machine_server_boot_report: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Bad input writes nothing and answers like a good one.
  IF p_sha256 IS NULL OR p_sha256 !~ '^[0-9a-f]{64}$'
     OR p_stage IS NULL OR p_stage NOT IN ('01-metadata-drop', '02-user', '03-upgrades', '04-packages', '05-claude', '06-runner', '07-register', '08-service', '09-ssh', '10-verify')
     OR p_status IS NULL OR p_status NOT IN ('started', 'failed')
     OR (p_class IS NOT NULL AND p_class NOT IN ('stage_failed'))
     OR (p_class IS NOT NULL AND p_status <> 'failed') THEN
    RETURN 'ok';
  END IF;
  PERFORM set_config('app.boot_report_sha256', p_sha256, true);
  UPDATE public.managed_servers s
     SET boot_stage = p_stage, boot_stage_status = p_status, boot_error_class = p_class, boot_stage_at = now()
   WHERE s.boot_report_sha256 = p_sha256 AND s.deleted_at IS NULL
     AND s.status IN ('creating', 'booting', 'installing', 'registering', 'needs_claude_login');
  PERFORM set_config('app.boot_report_sha256', '', true);
  RETURN 'ok';
END;
$$;

REVOKE ALL ON FUNCTION machine_server_boot_report(text, text, text, text) FROM PUBLIC;
ALTER FUNCTION machine_server_boot_report(text, text, text, text) OWNER TO runner_provisioning_definer;
GRANT EXECUTE ON FUNCTION machine_server_boot_report(text, text, text, text) TO app_user;
REVOKE CREATE ON SCHEMA public FROM runner_provisioning_definer;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE runner_provisioning_definer FROM CURRENT_USER;
  END IF;
END
$$;
