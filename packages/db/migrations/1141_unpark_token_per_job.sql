-- D#845 FU-373: an unpark token is minted for one job. runner_provisioning_token_mint_unpark (1136, restated by 1139) took no job, so its cap (1139) was per account: as many outstanding tokens as the account had open unpark jobs, which a stale token of one job could use up for another. The function is replaced by one that takes the job.
--   * runner_provisioning_token_mint_unpark(p_job uuid, p_token_sha256 text) replaces runner_provisioning_token_mint_unpark(text), which is dropped (its one caller, the unpark workflow, passes the job). The body is 1139's apart from the hunks marked FU-373: the job is checked to be an open unpark job of the caller's account (a closed job, another account's job or no job is refused), and the mint is refused while the job's own token is still live, so a job holds at most one at a time. The binding itself stays machine_park_jobs.unpark_token_id, written by the caller in the minting transaction (the definer needs no new grant); another job's token is never counted.
--   * Same owner, search_path, REVOKE from PUBLIC and EXECUTE for app_user as 1136 gave the old signature.
-- Numbered 1141 by the Team Lead; re-check main's highest right before merging.

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'runner_provisioning_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on runner_provisioning_definer; cannot replace the unpark mint';
    END IF;
    GRANT runner_provisioning_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO runner_provisioning_definer;

DROP FUNCTION runner_provisioning_token_mint_unpark(text);

CREATE FUNCTION runner_provisioning_token_mint_unpark(p_job uuid, p_token_sha256 text)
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
  v_tok  uuid;
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'runner_provisioning_token_mint_unpark: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT m.user_id, m.role INTO usr, v_role FROM public.account_members m
   WHERE m.account_id = acct AND m.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid;
  IF acct IS NULL OR NOT account_is_active(acct) OR usr IS NULL OR v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'runner_provisioning_token_mint_unpark: caller is not an owner or admin of an active account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_job IS NULL OR p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'runner_provisioning_token_mint_unpark: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- FU-373: the token is made for one job. The job must be an open unpark job of this account, and it holds one live token at a time (the one it is bound to, unused, unrevoked and unexpired). One mint per job at a time, so the check cannot be raced; another job's token never counts.
  PERFORM pg_advisory_xact_lock(hashtextextended('runner_provisioning_token_mint_unpark:' || p_job::text, 0));
  SELECT j.unpark_token_id INTO v_tok FROM public.machine_park_jobs j
   WHERE j.id = p_job AND j.account_id = acct AND j.direction = 'unpark' AND j.finished_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'runner_provisioning_token_mint_unpark: not an open unpark job of this account' USING ERRCODE = 'no_data_found';
  END IF;
  IF v_tok IS NOT NULL AND EXISTS (SELECT 1 FROM public.runner_provisioning_tokens t
       WHERE t.id = v_tok AND t.account_id = acct AND t.purpose = 'unpark' AND t.used_at IS NULL AND t.revoked_at IS NULL AND t.expires_at > now()) THEN
    RAISE EXCEPTION 'runner_provisioning_token_mint_unpark: the job already holds a live token' USING ERRCODE = 'configuration_limit_exceeded';
  END IF;
  INSERT INTO public.runner_provisioning_tokens AS t (account_id, created_by, token_sha256, labels, credential_mode, allowed_repo_ids, expires_at, purpose)
  VALUES (acct, usr, p_token_sha256, '{}', 'subscription', '{}', now() + interval '600 seconds', 'unpark')
  RETURNING t.id, t.expires_at INTO v_id, v_exp;
  INSERT INTO public.audit_log (account_id, actor, action, payload, created_at)
  VALUES (acct, usr::text, 'runner.provisioning_token.minted', jsonb_build_object('token_id', v_id, 'purpose', 'unpark', 'repo_count', 0, 'expires_at', v_exp), clock_timestamp());
  RETURN QUERY SELECT v_id, v_exp;
END;
$$;

REVOKE ALL ON FUNCTION runner_provisioning_token_mint_unpark(uuid, text) FROM PUBLIC;
ALTER FUNCTION runner_provisioning_token_mint_unpark(uuid, text) OWNER TO runner_provisioning_definer;
GRANT EXECUTE ON FUNCTION runner_provisioning_token_mint_unpark(uuid, text) TO app_user;

REVOKE CREATE ON SCHEMA public FROM runner_provisioning_definer;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE runner_provisioning_definer FROM CURRENT_USER;
  END IF;
END
$$;
