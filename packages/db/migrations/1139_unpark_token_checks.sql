-- D#845 FU-362 / FU-363: tighter checks around parking and unparking. Three definers are restated whole (CREATE OR REPLACE keeps each one's owner and grants); every line of each body is the earlier migration's except the hunks marked FU-363 and the comment that names them.
--   * runner_provisioning_token_mint (0786): the "at most 5 outstanding" count is of enroll tokens only, so an unpark token (1136) never uses up a person's five.
--   * runner_provisioning_token_mint_unpark (1136): refuses a mint while the account already holds as many outstanding unpark tokens (unused, unrevoked, unexpired) as it has open unpark jobs, so a job holds one at a time. One mint at a time per account.
--   * runner_unpark_record_server (1136): refuses a caller who is not an owner or admin of an active account, as the mint does (defence in depth; the row security and the job's own account already bound it).
-- No table, column, grant or role changes. Numbered 1139 by the Team Lead; re-check main's highest right before merging.

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'runner_provisioning_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on runner_provisioning_definer; cannot restate the provisioning token functions';
    END IF;
    GRANT runner_provisioning_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO runner_provisioning_definer;

CREATE OR REPLACE FUNCTION runner_provisioning_token_mint(p_token_sha256 text, p_name text, p_credential_mode text, p_allowed_repo_ids uuid[], p_labels text[], p_ttl_seconds integer)
RETURNS TABLE (token_id uuid, expires_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct    uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  usr     uuid;
  v_role  text;
  v_repos uuid[];
  v_id    uuid;
  v_exp   timestamptz;
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'runner_provisioning_token_mint: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT m.user_id, m.role INTO usr, v_role FROM public.account_members m
   WHERE m.account_id = acct AND m.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid;
  IF acct IS NULL OR NOT account_is_active(acct) OR usr IS NULL OR v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'runner_provisioning_token_mint: caller is not an owner or admin of an active account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$'
     OR p_credential_mode IS NULL OR p_credential_mode NOT IN ('subscription', 'api_key')
     OR p_ttl_seconds IS NULL OR p_ttl_seconds < 60 OR p_ttl_seconds > 86400
     OR p_allowed_repo_ids IS NULL OR cardinality(p_allowed_repo_ids) > 100 OR array_position(p_allowed_repo_ids, NULL) IS NOT NULL
     OR (p_name IS NOT NULL AND NOT public.runner_name_valid(p_name))
     OR p_labels IS NULL OR NOT public.runner_labels_valid(p_labels) THEN
    RAISE EXCEPTION 'runner_provisioning_token_mint: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT COALESCE(array_agg(DISTINCT x), '{}') INTO v_repos FROM unnest(p_allowed_repo_ids) AS x;
  IF (SELECT count(*) FROM public.repos rp WHERE rp.account_id = acct AND rp.id = ANY (v_repos)) <> cardinality(v_repos) THEN
    RAISE EXCEPTION 'runner_provisioning_token_mint: a repo is not one of the account''s' USING ERRCODE = 'no_data_found';
  END IF;

  -- One mint at a time per account, so the count cannot be raced past the limit. A token counts while it could still be redeemed. An unpark token (1136) is not an enroll token and is not counted here: it has its own cap in runner_provisioning_token_mint_unpark.
  PERFORM pg_advisory_xact_lock(hashtextextended('runner_provisioning_token_mint:' || acct::text, 0));
  IF (SELECT count(*) FROM public.runner_provisioning_tokens t
       WHERE t.account_id = acct AND t.purpose = 'enroll' AND t.used_at IS NULL AND t.revoked_at IS NULL AND t.expires_at > now()
         AND EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = t.created_by AND m.role IN ('owner', 'admin'))) >= 5 THEN
    RAISE EXCEPTION 'runner_provisioning_token_mint: too many outstanding tokens' USING ERRCODE = 'configuration_limit_exceeded';
  END IF;

  INSERT INTO public.runner_provisioning_tokens AS t (account_id, created_by, token_sha256, name, labels, credential_mode, allowed_repo_ids, expires_at)
  VALUES (acct, usr, p_token_sha256, p_name, p_labels, p_credential_mode, v_repos, now() + make_interval(secs => p_ttl_seconds))
  RETURNING t.id, t.expires_at INTO v_id, v_exp;

  INSERT INTO public.audit_log (account_id, actor, action, payload, created_at)
  VALUES (acct, usr::text, 'runner.provisioning_token.minted', jsonb_build_object(
    'token_id', v_id, 'name', p_name, 'credential_mode', p_credential_mode, 'repo_count', cardinality(v_repos), 'expires_at', v_exp), clock_timestamp());
  RETURN QUERY SELECT v_id, v_exp;
END;
$$;

CREATE OR REPLACE FUNCTION runner_provisioning_token_mint_unpark(p_token_sha256 text)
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
  -- FU-363 (b): one outstanding unpark token per open unpark job. One mint at a time per account, so the count cannot be raced past the limit; a token counts while it could still be redeemed.
  PERFORM pg_advisory_xact_lock(hashtextextended('runner_provisioning_token_mint_unpark:' || acct::text, 0));
  IF (SELECT count(*) FROM public.runner_provisioning_tokens t
       WHERE t.account_id = acct AND t.purpose = 'unpark' AND t.used_at IS NULL AND t.revoked_at IS NULL AND t.expires_at > now())
     >= (SELECT count(*) FROM public.machine_park_jobs j WHERE j.account_id = acct AND j.direction = 'unpark' AND j.finished_at IS NULL) THEN
    RAISE EXCEPTION 'runner_provisioning_token_mint_unpark: too many outstanding tokens' USING ERRCODE = 'configuration_limit_exceeded';
  END IF;
  INSERT INTO public.runner_provisioning_tokens AS t (account_id, created_by, token_sha256, labels, credential_mode, allowed_repo_ids, expires_at, purpose)
  VALUES (acct, usr, p_token_sha256, '{}', 'subscription', '{}', now() + interval '600 seconds', 'unpark')
  RETURNING t.id, t.expires_at INTO v_id, v_exp;
  INSERT INTO public.audit_log (account_id, actor, action, payload, created_at)
  VALUES (acct, usr::text, 'runner.provisioning_token.minted', jsonb_build_object('token_id', v_id, 'purpose', 'unpark', 'repo_count', 0, 'expires_at', v_exp), clock_timestamp());
  RETURN QUERY SELECT v_id, v_exp;
END;
$$;

CREATE OR REPLACE FUNCTION runner_unpark_record_server(p_job uuid, p_provider_server_id text, p_ipv4 inet)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct   uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  v_role text;
  n      integer;
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'runner_unpark_record_server: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- FU-363 (c): the same caller check as the mint, here too (defence in depth): an owner or admin of an active account.
  SELECT m.role INTO v_role FROM public.account_members m
   WHERE m.account_id = acct AND m.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid;
  IF acct IS NULL OR NOT account_is_active(acct) OR v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'runner_unpark_record_server: caller is not an owner or admin of an active account' USING ERRCODE = 'insufficient_privilege';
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

REVOKE CREATE ON SCHEMA public FROM runner_provisioning_definer;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE runner_provisioning_definer FROM CURRENT_USER;
  END IF;
END
$$;
