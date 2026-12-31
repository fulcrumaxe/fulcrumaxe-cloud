-- D#6: a server with a public address can wait for its certificate. It reports that wait as a step of its own (`ws-address`, packages/runner-cloud/src/workspacesUserData.ts), so the cloud can tell it from
-- a failed install or a failed check: the boot_stage CHECK is widened and machine_server_boot_report is restated whole with that one name added. Owner, grants and every other line are unchanged.
-- `address_retry_at` is when a new certificate was last asked for. app_user may now also set `net_gone_at` (1274): the cloud marks names it has itself removed, so they are not counted or asked about again.
-- platform_ops (1274's write-off) may also read `net_hosts`, to find the rows that hold none.
-- Rollback: restate the function with 1270's list, re-add the CHECK with it (only once no row holds 'ws-address'), revoke the grants and drop the column.

ALTER TABLE managed_servers ADD COLUMN address_retry_at timestamptz;
GRANT SELECT (address_retry_at), UPDATE (address_retry_at, net_gone_at) ON managed_servers TO app_user;
GRANT SELECT (net_hosts) ON managed_servers TO platform_ops;

ALTER TABLE managed_servers DROP CONSTRAINT managed_servers_boot_stage_check;
ALTER TABLE managed_servers ADD CONSTRAINT managed_servers_boot_stage_check CHECK (boot_stage IN (
  '00-host-firewall', '01-metadata-drop', '02-user', '03-upgrades', '04-packages', '05-claude', '06-runner', '07-register', '08-service', '09-ssh', '10-verify', '11-microvm', 'ws-kit', 'ws-tools', 'ws-network', 'ws-address', 'ws-setup', 'ws-check', 'ws-done'));

DO $$
DECLARE
  super boolean := (SELECT rolsuper FROM pg_roles WHERE rolname = current_user);
BEGIN
  IF NOT super THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'runner_provisioning_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on runner_provisioning_definer; cannot replace a function owned by it';
    END IF;
    GRANT runner_provisioning_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
  GRANT CREATE ON SCHEMA public TO runner_provisioning_definer;

  CREATE OR REPLACE FUNCTION public.machine_server_boot_report(p_sha256 text, p_stage text, p_status text, p_class text)
  RETURNS text
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
  AS $f$
  BEGIN
    IF session_user = 'platform_ops' THEN
      RAISE EXCEPTION 'machine_server_boot_report: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- Bad input writes nothing and answers like a good one.
    IF p_sha256 IS NULL OR p_sha256 !~ '^[0-9a-f]{64}$'
       OR p_stage IS NULL OR p_stage NOT IN ('00-host-firewall', '01-metadata-drop', '02-user', '03-upgrades', '04-packages', '05-claude', '06-runner', '07-register', '08-service', '09-ssh', '10-verify', '11-microvm', 'ws-kit', 'ws-tools', 'ws-network', 'ws-address', 'ws-setup', 'ws-check', 'ws-done')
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
  $f$;

  REVOKE CREATE ON SCHEMA public FROM runner_provisioning_definer;
  IF NOT super THEN
    REVOKE runner_provisioning_definer FROM CURRENT_USER;
  END IF;
END
$$;
