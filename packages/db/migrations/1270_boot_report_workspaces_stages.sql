-- D#6: a server that gets Workspaces reports its own six steps (ws-kit, ws-tools, ws-network, ws-setup, ws-check, ws-done; packages/runner-cloud/src/workspacesUserData.ts). Such a server has no runner, so
-- `ws-done` is how the cloud learns it has finished. This migration lets the database keep the six names, exactly as 1222 did for two: the managed_servers.boot_stage CHECK is widened and
-- machine_server_boot_report is restated whole with the same names added. Owner, grants and every other line of the function are unchanged.
-- It also adds how such a server is reached: `tailscale` (private only) or `tunnel` (our Cloudflare tunnel). `net_domain` is the domain the tunnel's names were made under, so that they can be removed
-- even if the setting changes. The names themselves come from the row's id, and the tunnel's token is not kept anywhere. app_user reads and writes this table by named columns (1152 for INSERT, 1158 for
-- SELECT), so both are granted here; neither column is updatable.
-- Rollback: restate the function with 1222's list, re-add the CHECK with it (only once no row holds a ws- name) and drop the two columns.

ALTER TABLE managed_servers ADD COLUMN net_kind text CONSTRAINT managed_servers_net_kind_check CHECK (net_kind IN ('tunnel', 'tailscale'));
ALTER TABLE managed_servers ADD COLUMN net_domain text CONSTRAINT managed_servers_net_domain_check CHECK (net_domain ~ '^[a-z0-9.-]{3,180}$');
ALTER TABLE managed_servers ADD CONSTRAINT managed_servers_net_domain_tunnel_check CHECK ((net_domain IS NOT NULL) = (net_kind IS NOT DISTINCT FROM 'tunnel'));
GRANT SELECT (net_kind, net_domain), INSERT (net_kind, net_domain) ON managed_servers TO app_user;
-- The account purge (run as platform_ops) leaves an account alone while one of its servers still has public names: it must see that much of every account's rows.
GRANT SELECT (account_id, net_domain, status) ON managed_servers TO platform_ops;
CREATE POLICY platform_ops_public_address_read ON managed_servers FOR SELECT TO platform_ops USING (true);

ALTER TABLE managed_servers DROP CONSTRAINT managed_servers_boot_stage_check;
ALTER TABLE managed_servers ADD CONSTRAINT managed_servers_boot_stage_check CHECK (boot_stage IN (
  '00-host-firewall', '01-metadata-drop', '02-user', '03-upgrades', '04-packages', '05-claude', '06-runner', '07-register', '08-service', '09-ssh', '10-verify', '11-microvm', 'ws-kit', 'ws-tools', 'ws-network','ws-setup', 'ws-check', 'ws-done'));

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
       OR p_stage IS NULL OR p_stage NOT IN ('00-host-firewall', '01-metadata-drop', '02-user', '03-upgrades', '04-packages', '05-claude', '06-runner', '07-register', '08-service', '09-ssh', '10-verify', '11-microvm', 'ws-kit', 'ws-tools', 'ws-network','ws-setup', 'ws-check', 'ws-done')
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

-- `server.removed_unconfirmed`: a person took a server off their account although we could not reach it at Hetzner, so it may still be there. It is not `server.deleted`.
-- audit_write is carried forward whole from 1210 with that one action added.
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_ops TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION audit_write(p_action text, p_payload jsonb DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct            uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  who             uuid := current_member_user_id();
  ts              timestamptz := clock_timestamp();
  stamped_payload jsonb := p_payload;
  new_id          uuid;
BEGIN
  IF acct IS NULL THEN
    RAISE EXCEPTION 'audit_write: no app.account_id set'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF who IS NULL THEN
    RAISE EXCEPTION 'audit_write: caller is not a verified member of account %', acct
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NOT account_is_active(acct) THEN
    RAISE EXCEPTION 'audit_write: account % is not active', acct
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- The 1210 allowlist carried forward whole, plus `server.removed_unconfirmed`. NULL fails
  -- closed explicitly instead of relying on `NOT (p_action = ANY(...))` evaluating to NULL
  -- (falsy for IF) on a NULL p_action.
  IF p_action IS NULL OR NOT (p_action = ANY (ARRAY[
    'decision_dial_changed', 'model_connection.connect', 'model_connection.replace', 'model_connection.remove',
    'role_settings.mode_changed', 'role_settings.guard_changed', 'role_settings.model_changed', 'run_limits.changed',
    'decision_ask_setting.changed', 'ask_route.changed', 'discovery_setting.changed', 'build_concurrency.changed',
    'envelope.changed', 'autostart_envelope.changed', 'envelope_margin.changed', 'context_rule.saved',
    'context_rule.replaced', 'context_rule.removed', 'vercel_connection.connect', 'vercel_connection.rotate',
    'vercel_connection.remove', 'plan_writeback_setting.changed', 'context_budget.changed', 'verify_settings.changed',
    'engine_bridge.settings_changed', 'engine_bridge.data_deleted', 'engine_command.issued', 'engine_command.acked',
    'engine_command.cancelled', 'engine_decision.recorded', 'engine_decision.answered', 'engine_halt.set',
    'engine_halt.cleared', 'onboarding.track_chosen', 'runner.device_approved', 'runner.device_denied',
    'project.setup_started', 'project.plan_approved', 'project.install_merged', 'project.moved',
    'project.removed', 'engine_session.started', 'engine_session.stopped', 'engine_session.deleted',
    'machine_credential.added', 'machine_credential.removed', 'server.create_confirmed', 'server.deleted',
    'server.orphan_kept', 'server.unsealed', 'machine.login_started', 'machine.linked_notified',
    'machine_server.credential_rebound', 'project.public_survey_consented', 'project.github_identity_changed', 'machine.park_requested',
    'machine.park_completed', 'machine.park_failed', 'machine.park_cancelled', 'machine.unpark_requested',
    'machine.unpark_completed', 'machine.unpark_failed', 'machine.unpark_cancelled', 'labs.visual_qa_probe', 'project.engine_adopted',
    'server.removed_unconfirmed'
  ])) THEN
    RAISE EXCEPTION 'audit_write: action % is not on the allowlist', p_action
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_payload IS NOT NULL AND jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION 'audit_write: payload must be a JSON object'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Bounds a single payload's serialized size, and (D#97 fix round 1) fails closed on any
  -- TOAST-compressed argument regardless of its compressed size.
  IF p_payload IS NOT NULL AND (
    pg_column_compression(p_payload) IS NOT NULL OR pg_column_size(p_payload) > 65536
  ) THEN
    RAISE EXCEPTION 'audit_write: payload exceeds 65536 bytes'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- A caller-supplied `actor`, `account_id` or `created_at` key inside the payload is overwritten
  -- with the stamped value, never trusted. Every other key (including nested ones) is stored exactly as sent.
  IF stamped_payload ? 'actor' THEN
    stamped_payload := stamped_payload || jsonb_build_object('actor', to_jsonb(who::text));
  END IF;
  IF stamped_payload ? 'account_id' THEN
    stamped_payload := stamped_payload || jsonb_build_object('account_id', to_jsonb(acct::text));
  END IF;
  IF stamped_payload ? 'created_at' THEN
    stamped_payload := stamped_payload || jsonb_build_object('created_at', to_jsonb(ts));
  END IF;

  INSERT INTO audit_log (account_id, actor, action, payload, created_at)
  VALUES (acct, who::text, p_action, stamped_payload, ts)
  RETURNING id INTO new_id;

  RETURN new_id;
END;
$$;

-- CREATE OR REPLACE preserves the owner and grants on an unchanged signature; re-run because they are idempotent (0651's pattern).
REVOKE ALL ON FUNCTION audit_write(text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION audit_write(text, jsonb) TO app_user;
GRANT EXECUTE ON FUNCTION audit_write(text, jsonb) TO context_rules_definer;
GRANT EXECUTE ON FUNCTION audit_write(text, jsonb) TO repo_context_settings_definer;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_ops TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;
