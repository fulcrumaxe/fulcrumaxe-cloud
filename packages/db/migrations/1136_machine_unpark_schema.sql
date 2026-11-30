-- D#845 MC-6b1a: the schema and definers for unparking a machine (the workflow that uses them is the next row).
--   * machine_park_jobs takes the unpark steps, the `unparked` outcome and `parked` as a prior status, and gains the new provider server id, its IPv4, the sealed link code (ciphertext and nonce) and `unpark_token_id`. A tenant writes the
--     token id and the sealed pair; the provider id and the address only through runner_unpark_record_server, which sets both in one statement.
--   * runner_provisioning_tokens.purpose ('enroll' by default, or 'unpark'); runner_provisioning_token_mint_unpark mints a 600 s token with no repositories. The token binds to the JOB (unpark_token_id), so managed_servers_one_per_token stays.
--   * runner_provisioning_token_bound_ip (1050) answers an unpark token with the open job's new IPv4: always bound, NULL until an address is recorded. An enroll token behaves exactly as before.
--   * managed_servers.provider_ssh_key_id: the SSH key a server was created with (insert only); NULL on a machine made before this.
--   * audit_write is carried forward whole from 1133 (1135 does not restate it) with the four `machine.unpark_*` actions.
-- Numbered 1136 by the Team Lead; re-check main's highest, and that every action of the newest earlier restatement is present, right before merging.

ALTER TABLE managed_servers ADD COLUMN provider_ssh_key_id text CONSTRAINT managed_servers_ssh_key_check CHECK (provider_ssh_key_id ~ '^[0-9]{1,20}$');

ALTER TABLE runner_provisioning_tokens ADD COLUMN purpose text NOT NULL DEFAULT 'enroll' CONSTRAINT runner_provisioning_tokens_purpose_check CHECK (purpose IN ('enroll', 'unpark'));

ALTER TABLE machine_park_jobs DROP CONSTRAINT machine_park_jobs_step_check;
ALTER TABLE machine_park_jobs ADD CONSTRAINT machine_park_jobs_step_check
  CHECK (step IN ('pausing', 'powering_off', 'snapshotting', 'verifying', 'revoking', 'deleting', 'pruning', 'parked', 'creating', 'booting', 'registering', 'running'));
ALTER TABLE machine_park_jobs DROP CONSTRAINT machine_park_jobs_failed_step_check;
ALTER TABLE machine_park_jobs ADD CONSTRAINT machine_park_jobs_failed_step_check
  CHECK (failed_step IN ('pausing', 'powering_off', 'snapshotting', 'verifying', 'revoking', 'deleting', 'pruning', 'creating', 'booting', 'registering', 'running'));
ALTER TABLE machine_park_jobs DROP CONSTRAINT machine_park_jobs_substep_check;
ALTER TABLE machine_park_jobs ADD CONSTRAINT machine_park_jobs_substep_check
  CHECK (substep IN ('stop', 'halt', 'shutdown', 'poweroff', 'creating', 'booting', 'registering', 'running'));
ALTER TABLE machine_park_jobs DROP CONSTRAINT machine_park_jobs_outcome_check;
ALTER TABLE machine_park_jobs ADD CONSTRAINT machine_park_jobs_outcome_check CHECK (outcome IN ('parked', 'cancelled', 'unparked'));
ALTER TABLE machine_park_jobs DROP CONSTRAINT machine_park_jobs_prior_check;
ALTER TABLE machine_park_jobs ADD CONSTRAINT machine_park_jobs_prior_check CHECK (prior_status IN ('ready', 'needs_claude_login', 'parked'));

ALTER TABLE machine_park_jobs ADD COLUMN new_provider_server_id text CONSTRAINT machine_park_jobs_new_server_check CHECK (new_provider_server_id ~ '^[0-9]{1,20}$');
ALTER TABLE machine_park_jobs ADD COLUMN new_server_ipv4 inet CONSTRAINT machine_park_jobs_new_ip_check CHECK (family(new_server_ipv4) = 4 AND masklen(new_server_ipv4) = 32);
ALTER TABLE machine_park_jobs ADD COLUMN link_code_ciphertext bytea CONSTRAINT machine_park_jobs_link_ct_check CHECK (octet_length(link_code_ciphertext) BETWEEN 1 AND 4096);
ALTER TABLE machine_park_jobs ADD COLUMN link_code_nonce bytea CONSTRAINT machine_park_jobs_link_nonce_check CHECK (octet_length(link_code_nonce) = 12);
ALTER TABLE machine_park_jobs ADD COLUMN unpark_token_id uuid REFERENCES runner_provisioning_tokens (id) ON DELETE SET NULL;
ALTER TABLE machine_park_jobs ADD CONSTRAINT machine_park_jobs_link_pair CHECK ((link_code_ciphertext IS NULL) = (link_code_nonce IS NULL));
ALTER TABLE machine_park_jobs ADD CONSTRAINT machine_park_jobs_new_server_pair CHECK ((new_provider_server_id IS NULL) = (new_server_ipv4 IS NULL));
ALTER TABLE machine_park_jobs ADD CONSTRAINT machine_park_jobs_unpark_only
  CHECK (direction = 'unpark' OR (new_provider_server_id IS NULL AND link_code_ciphertext IS NULL AND unpark_token_id IS NULL));
-- The tenant writes the token id and the sealed pair; the provider id and the address only through runner_unpark_record_server (below), so the address a token is bound to is never a tenant's plain write.
GRANT UPDATE (link_code_ciphertext, link_code_nonce, unpark_token_id) ON machine_park_jobs TO app_user;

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

  -- The 1133 allowlist carried forward whole, plus the four `machine.unpark_*` actions. NULL fails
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
    'machine.unpark_completed', 'machine.unpark_failed', 'machine.unpark_cancelled'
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

-- ---- the token's purpose ----------------------------------------------------------------------------------------------------------------------------------------------------
-- 0786's write-once guard, restated with `purpose` among the columns that never change. It stays owned by the migrator and grants nothing.
CREATE OR REPLACE FUNCTION runner_provisioning_tokens_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.account_id IS DISTINCT FROM OLD.account_id OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.token_sha256 IS DISTINCT FROM OLD.token_sha256 OR NEW.expires_at IS DISTINCT FROM OLD.expires_at OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.credential_mode IS DISTINCT FROM OLD.credential_mode OR NEW.allowed_repo_ids IS DISTINCT FROM OLD.allowed_repo_ids
     OR NEW.name IS DISTINCT FROM OLD.name OR NEW.labels IS DISTINCT FROM OLD.labels OR NEW.purpose IS DISTINCT FROM OLD.purpose THEN
    RAISE EXCEPTION 'runner_provisioning_tokens: a token''s secret, owner, scope, purpose and expiry never change' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF (OLD.used_at IS NOT NULL AND NEW.used_at IS DISTINCT FROM OLD.used_at)
     OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at)
     OR (OLD.first_ip IS NOT NULL AND NEW.first_ip IS DISTINCT FROM OLD.first_ip)
     OR (OLD.runner_id IS NOT NULL AND NEW.runner_id IS DISTINCT FROM OLD.runner_id) THEN
    RAISE EXCEPTION 'runner_provisioning_tokens: use and revocation are written once' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  RETURN NEW;
END;
$$;

-- runner_provisioning_definer (0786) reads the purpose and writes it only at insert; it reads the job columns the bound-address lookup needs and writes the new server's id and address (nothing else of the job).
GRANT SELECT (purpose), INSERT (purpose) ON runner_provisioning_tokens TO runner_provisioning_definer;
GRANT SELECT (id, account_id, direction, finished_at, unpark_token_id, new_provider_server_id, new_server_ipv4), UPDATE (new_provider_server_id, new_server_ipv4) ON machine_park_jobs TO runner_provisioning_definer;
CREATE POLICY runner_provisioning_definer_select ON machine_park_jobs FOR SELECT TO runner_provisioning_definer
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY runner_provisioning_definer_update ON machine_park_jobs FOR UPDATE TO runner_provisioning_definer
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid)
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'runner_provisioning_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on runner_provisioning_definer; cannot create the unpark functions';
    END IF;
    GRANT runner_provisioning_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO runner_provisioning_definer;

-- The unpark token's issuer: a 600 s token with no repositories, bound later to the job. The life is fixed here, not taken from the caller. The same checks as the ordinary mint (an owner or admin of an active account;
-- never a platform_ops login) and the same audit row. No outstanding-token count: a job is one per server, so the tokens it can hold are bounded by the machines, and each lives ten minutes.
CREATE FUNCTION runner_provisioning_token_mint_unpark(p_token_sha256 text)
RETURNS TABLE (token_id uuid, expires_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct   uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  usr    uuid;
  v_role text;
  v_id   uuid;
  v_exp  timestamptz;
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'runner_provisioning_token_mint_unpark: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT m.user_id, m.role INTO usr, v_role FROM public.account_members m
   WHERE m.account_id = acct AND m.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid;
  IF acct IS NULL OR NOT account_is_active(acct) OR usr IS NULL OR v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'runner_provisioning_token_mint_unpark: caller is not an owner or admin of an active account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'runner_provisioning_token_mint_unpark: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO public.runner_provisioning_tokens AS t (account_id, created_by, token_sha256, labels, credential_mode, allowed_repo_ids, expires_at, purpose)
  VALUES (acct, usr, p_token_sha256, '{}', 'subscription', '{}', now() + interval '600 seconds', 'unpark')
  RETURNING t.id, t.expires_at INTO v_id, v_exp;
  INSERT INTO public.audit_log (account_id, actor, action, payload, created_at)
  VALUES (acct, usr::text, 'runner.provisioning_token.minted', jsonb_build_object('token_id', v_id, 'purpose', 'unpark', 'repo_count', 0, 'expires_at', v_exp), clock_timestamp());
  RETURN QUERY SELECT v_id, v_exp;
END;
$$;
REVOKE ALL ON FUNCTION runner_provisioning_token_mint_unpark(text) FROM PUBLIC;
ALTER FUNCTION runner_provisioning_token_mint_unpark(text) OWNER TO runner_provisioning_definer;
GRANT EXECUTE ON FUNCTION runner_provisioning_token_mint_unpark(text) TO app_user;

-- 1050's lookup, extended. An enroll token (the default) goes through the same query as before. An unpark token is looked up by its hash and the caller's account; it is ALWAYS bound, and its address is the open job's new IPv4,
-- or NULL (the route refuses) while there is none, when the job is finished or cancelled, or when the token is not of the 600 s no-repository shape.
CREATE OR REPLACE FUNCTION runner_provisioning_token_bound_ip(p_token_sha256 text)
RETURNS TABLE (bound boolean, ip text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct      uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  v_purpose text;
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'runner_provisioning_token_bound_ip: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF acct IS NULL OR p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'runner_provisioning_token_bound_ip: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT t.purpose INTO v_purpose FROM public.runner_provisioning_tokens t WHERE t.token_sha256 = p_token_sha256 AND t.account_id = acct;
  IF v_purpose = 'unpark' THEN
    RETURN QUERY
      SELECT true,
             (SELECT host(j.new_server_ipv4)
                FROM public.runner_provisioning_tokens t
                JOIN public.machine_park_jobs j ON j.unpark_token_id = t.id AND j.account_id = t.account_id
               WHERE t.token_sha256 = p_token_sha256 AND t.account_id = acct AND t.purpose = 'unpark'
                 AND t.expires_at - t.created_at = interval '600 seconds' AND cardinality(t.allowed_repo_ids) = 0
                 AND j.direction = 'unpark' AND j.finished_at IS NULL
               LIMIT 1);
    RETURN;
  END IF;
  RETURN QUERY
    SELECT true,
           CASE WHEN t.expires_at - t.created_at = interval '1800 seconds' AND cardinality(t.allowed_repo_ids) = 0 THEN host(s.public_ipv4) END
      FROM public.runner_provisioning_tokens t
      JOIN public.managed_servers s ON s.provisioning_token_id = t.id AND s.account_id = t.account_id
     WHERE t.token_sha256 = p_token_sha256 AND t.account_id = acct;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, NULL::text;
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION runner_provisioning_token_bound_ip(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runner_provisioning_token_bound_ip(text) TO app_user;

-- The new server's provider id and IPv4, written together in one statement, only on the caller's own open unpark job whose token is still unused: an address is never recorded without a live token behind it, and it is
-- never a tenant's plain write. A repeat with other values replaces them (a retry that made a new server); a finished job is refused. Returns whether a job was updated.
CREATE FUNCTION runner_unpark_record_server(p_job uuid, p_provider_server_id text, p_ipv4 inet)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  n    integer;
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'runner_unpark_record_server: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF acct IS NULL OR p_job IS NULL OR p_provider_server_id IS NULL OR p_provider_server_id !~ '^[0-9]{1,20}$'
     OR p_ipv4 IS NULL OR family(p_ipv4) <> 4 OR masklen(p_ipv4) <> 32 THEN
    RAISE EXCEPTION 'runner_unpark_record_server: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  UPDATE public.machine_park_jobs j
     SET new_provider_server_id = p_provider_server_id, new_server_ipv4 = p_ipv4
   WHERE j.id = p_job AND j.account_id = acct AND j.direction = 'unpark' AND j.finished_at IS NULL AND j.unpark_token_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.runner_provisioning_tokens t
                  WHERE t.id = j.unpark_token_id AND t.account_id = acct AND t.purpose = 'unpark' AND t.used_at IS NULL AND t.revoked_at IS NULL);
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n = 1;
END;
$$;
REVOKE ALL ON FUNCTION runner_unpark_record_server(uuid, text, inet) FROM PUBLIC;
ALTER FUNCTION runner_unpark_record_server(uuid, text, inet) OWNER TO runner_provisioning_definer;
GRANT EXECUTE ON FUNCTION runner_unpark_record_server(uuid, text, inet) TO app_user;

REVOKE CREATE ON SCHEMA public FROM runner_provisioning_definer;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE runner_provisioning_definer FROM CURRENT_USER;
  END IF;
END
$$;
