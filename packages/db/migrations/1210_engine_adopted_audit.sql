-- Bug 7 (re-place over an existing engine install): audit_write is carried forward whole from 1159 with one more action, `project.engine_adopted`, written once when a person keeps the engine already in the repository
-- (payload: setup id, repo id, the phase it was at and the plan paths that were not written; paths only). Every earlier action stays; the allowlist chain test fails a restatement that drops one.
-- Numbered 1210 by the Team Lead. Re-check against main right before merging: renumber above its highest, and carry forward the allowlist of the newest earlier restatement of audit_write.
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

  -- The 1159 allowlist carried forward whole, plus `project.engine_adopted`. NULL fails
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
    'machine.unpark_completed', 'machine.unpark_failed', 'machine.unpark_cancelled', 'labs.visual_qa_probe', 'project.engine_adopted'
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
