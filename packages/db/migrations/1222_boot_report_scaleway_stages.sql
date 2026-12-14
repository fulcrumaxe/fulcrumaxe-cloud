-- D#587 (Scaleway Elastic Metal, slice S4a): a Scaleway server's boot script reports two more steps than a Hetzner server's: `00-host-firewall` (the host firewall, which runs first because
-- Scaleway has no cloud firewall) and `11-microvm` (the optional microVM install, which never fails the boot). The boot report's route already accepts both names; this migration lets the
-- database keep them, by widening the two lists that fixed the stage names at ten:
--
--  1. managed_servers.boot_stage CHECK (1158): the twelve names.
--  2. machine_server_boot_report(text, text, text, text) (1158), restated whole with the same two names added. Everything else about it is as 1158 made it: SECURITY DEFINER, owned by
--     runner_provisioning_definer, search_path pinned, EXECUTE for app_user alone, the same answer ('ok') for every input, and a write only to the one row whose hash matches while the server is
--     still being set up. CREATE OR REPLACE keeps the owner and the grants, so no grant is repeated here.
--
-- Written to stand alone: it reads nothing a later migration changes, and a later migration that widens the list again restates the function the same way.
-- Rollback: restate the function with the ten names and re-add the CHECK with them (no row holds the two new names once none has been reported).

ALTER TABLE managed_servers DROP CONSTRAINT managed_servers_boot_stage_check;
ALTER TABLE managed_servers ADD CONSTRAINT managed_servers_boot_stage_check CHECK (boot_stage IN (
  '00-host-firewall', '01-metadata-drop', '02-user', '03-upgrades', '04-packages', '05-claude', '06-runner', '07-register', '08-service', '09-ssh', '10-verify', '11-microvm'));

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
       OR p_stage IS NULL OR p_stage NOT IN ('00-host-firewall', '01-metadata-drop', '02-user', '03-upgrades', '04-packages', '05-claude', '06-runner', '07-register', '08-service', '09-ssh', '10-verify', '11-microvm')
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
