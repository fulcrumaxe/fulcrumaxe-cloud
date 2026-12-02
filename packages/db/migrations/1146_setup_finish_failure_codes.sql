-- D#845 FU-392: the finish step fails visibly, with a code that matches its cause. Numbered 1146 by the Team Lead.
--   1. setup_finish_fail_coded(setup, attempt, code): like setup_finish_fail (1085) but takes one of three codes: `seed_failed` (Discussions off, no category), `token_unavailable` (the installation cannot
--      give the token the step asks for, which waiting does not heal) and `retries_exhausted` (the 24th retry in a row, or the time bound below). platform_ops only, owned by setup_finish_definer.
--   2. setup_finish_retry (1085) is made again: the 24th pass that could not reach GitHub records `retries_exhausted` in place of `seed_failed`.
--   3. setup_finish_claim (1120) is made again: before it takes a setup it records `failed` / `retries_exhausted` for every setup still at finish, not failed, not leased, whose row has not changed for
--      24 hours (the time bound; it holds even when the tick was off, and the next Retry click or tick takes this path first). A failed setup is due again when its code is `seed_failed` (15 minutes after the
--      failure, as before) or one of the two new codes (6 hours after it, or at once after a person's Retry, which moves failure_at back past that); both under the 96 pass cap.
--   4. setup_finish_pending (1085) counts the same failed codes as due.
--   5. setup_finish_make_due (1145) accepts the two new codes and moves failure_at back past the six hours.
-- Rollback: restore 1120's setup_finish_claim, 1085's setup_finish_pending and setup_finish_retry, 1145's setup_finish_make_due; DROP FUNCTION setup_finish_fail_coded(uuid, integer, text).

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'setup_finish_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on setup_finish_definer; cannot ALTER FUNCTION ... OWNER TO setup_finish_definer';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'setup_install_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on setup_install_definer; cannot ALTER FUNCTION ... OWNER TO setup_install_definer';
    END IF;
    GRANT setup_finish_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
    GRANT setup_install_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO setup_finish_definer;
GRANT CREATE ON SCHEMA public TO setup_install_definer;

CREATE FUNCTION setup_finish_fail_coded(p_setup uuid, p_attempt integer, p_code text)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  s_account uuid;
BEGIN
  IF session_user <> 'platform_ops' THEN
    RAISE EXCEPTION 'setup_finish_fail_coded: platform_ops only' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_setup IS NULL OR p_attempt IS NULL OR p_code IS NULL OR p_code NOT IN ('seed_failed', 'token_unavailable', 'retries_exhausted') THEN
    RAISE EXCEPTION 'setup_finish_fail_coded: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT x.account_id INTO s_account FROM public.project_setups x WHERE x.id = p_setup AND x.phase = 'finish' AND x.attempt = p_attempt FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.project_setups x SET sub_step = 'seed', state = 'failed', failure_code = p_code, failure_reason = NULL, failure_at = now(), finish_tries = LEAST(x.finish_tries + 1, 96), finish_retries = 0, finish_claim_at = NULL, updated_at = now()
   WHERE x.account_id = s_account AND x.id = p_setup;
  RETURN true;
END;
$$;

DROP FUNCTION setup_finish_retry(uuid, integer);
CREATE FUNCTION setup_finish_retry(p_setup uuid, p_attempt integer)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  s_account uuid; n integer;
BEGIN
  IF session_user <> 'platform_ops' THEN
    RAISE EXCEPTION 'setup_finish_retry: platform_ops only' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_setup IS NULL OR p_attempt IS NULL THEN
    RAISE EXCEPTION 'setup_finish_retry: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT x.account_id, x.finish_retries + 1 INTO s_account, n FROM public.project_setups x WHERE x.id = p_setup AND x.phase = 'finish' AND x.attempt = p_attempt FOR UPDATE;
  IF NOT FOUND THEN RETURN 'skipped'; END IF;
  IF n >= 24 THEN
    UPDATE public.project_setups x SET sub_step = 'seed', state = 'failed', failure_code = 'retries_exhausted', failure_reason = NULL, failure_at = now(), finish_tries = LEAST(x.finish_tries + 1, 96), finish_retries = 0, finish_claim_at = NULL, updated_at = now()
     WHERE x.account_id = s_account AND x.id = p_setup;
    RETURN 'failed';
  END IF;
  UPDATE public.project_setups x SET finish_retries = n WHERE x.account_id = s_account AND x.id = p_setup;
  RETURN 'retry';
END;
$$;

DROP FUNCTION setup_finish_pending();
CREATE FUNCTION setup_finish_pending()
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF session_user <> 'platform_ops' THEN
    RAISE EXCEPTION 'setup_finish_pending: platform_ops only' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM public.project_setups x
     WHERE x.phase = 'finish' AND (x.state <> 'failed' OR (x.failure_code IN ('seed_failed', 'token_unavailable', 'retries_exhausted') AND x.finish_tries < 96)) AND public.account_is_active(x.account_id)
  );
END;
$$;

DROP FUNCTION setup_finish_claim(uuid);
CREATE FUNCTION setup_finish_claim(p_setup uuid DEFAULT NULL)
RETURNS TABLE (o_account uuid, o_setup uuid, o_repo uuid, o_attempt integer, o_owner text, o_name text, o_roadmap jsonb, o_seeded jsonb, o_install_pr integer, o_install_head_sha text, o_twin uuid, o_claim_at text)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  s_id uuid; s_account uuid; s_repo uuid; s_attempt integer; s_pr integer; s_head text; s_twin uuid; s_at timestamptz;
BEGIN
  IF session_user <> 'platform_ops' THEN
    RAISE EXCEPTION 'setup_finish_claim: platform_ops only' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- the time bound: a setup that has sat at finish, unfailed and unleased, for 24 hours is failed (a setup in the middle of a pass is left alone; its lease lapses first)
  UPDATE public.project_setups x SET sub_step = 'seed', state = 'failed', failure_code = 'retries_exhausted', failure_reason = NULL, failure_at = now(), finish_tries = LEAST(x.finish_tries + 1, 96), finish_retries = 0, finish_claim_at = NULL, updated_at = now()
   WHERE x.phase = 'finish' AND x.state <> 'failed' AND x.updated_at < now() - interval '24 hours'
     AND (x.finish_claim_at IS NULL OR x.finish_claim_at < now() - interval '10 minutes')
     AND public.account_is_active(x.account_id);
  SELECT x.id, x.account_id, x.repo_id, x.attempt, x.install_pr, x.install_head_sha INTO s_id, s_account, s_repo, s_attempt, s_pr, s_head FROM public.project_setups x
   WHERE x.phase = 'finish'
     AND (p_setup IS NULL OR x.id = p_setup)
     AND (x.state <> 'failed'
          OR (x.failure_code = 'seed_failed' AND x.failure_at < now() - interval '15 minutes' AND x.finish_tries < 96)
          OR (x.failure_code IN ('token_unavailable', 'retries_exhausted') AND x.failure_at < now() - interval '6 hours' AND x.finish_tries < 96))
     AND (x.finish_claim_at IS NULL OR x.finish_claim_at < now() - interval '10 minutes')
     AND public.account_is_active(x.account_id)
   ORDER BY x.updated_at, x.id
   LIMIT 1
   FOR UPDATE OF x SKIP LOCKED;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE public.project_setups x SET finish_claim_at = clock_timestamp() WHERE x.account_id = s_account AND x.id = s_id RETURNING x.finish_claim_at INTO s_at;
  SELECT t.id INTO s_twin FROM public.repo_twins t WHERE t.account_id = s_account AND t.private_repo_id = s_repo AND t.state <> 'removed';
  RETURN QUERY
    SELECT s_account, s_id, s_repo, s_attempt, r.gh_owner, r.gh_name, public.setup_finish_kept_rows(s_account, s_repo, s_id),
           COALESCE((SELECT jsonb_agg(jsonb_build_object('row_key', q.row_key, 'discussion_number', q.discussion_number) ORDER BY q.row_key) FROM public.project_seeded_rows q WHERE q.account_id = s_account AND q.setup_id = s_id), '[]'::jsonb),
           s_pr, s_head, s_twin, s_at::text
      FROM public.repos r WHERE r.account_id = s_account AND r.id = s_repo;
END;
$$;

DROP FUNCTION setup_finish_make_due(uuid);
CREATE FUNCTION setup_finish_make_due(p_setup uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  usr uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
  v_id uuid;
BEGIN
  IF acct IS NULL OR p_setup IS NULL THEN
    RETURN false;
  END IF;
  IF usr IS NULL OR NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = usr AND m.role IN ('owner', 'admin')) THEN
    RAISE EXCEPTION 'setup_finish_make_due: owner or admin only' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT x.id INTO v_id FROM public.project_setups x
   WHERE x.account_id = acct AND x.id = p_setup AND x.phase = 'finish' AND x.state = 'failed' AND x.failure_code IN ('seed_failed', 'token_unavailable', 'retries_exhausted') FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  UPDATE public.project_setups x SET failure_at = LEAST(x.failure_at, now() - interval '7 hours'), finish_tries = LEAST(x.finish_tries, 95) WHERE x.account_id = acct AND x.id = v_id;
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION setup_finish_fail_coded(uuid, integer, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION setup_finish_retry(uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION setup_finish_pending() FROM PUBLIC;
REVOKE ALL ON FUNCTION setup_finish_claim(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION setup_finish_make_due(uuid) FROM PUBLIC;
ALTER FUNCTION setup_finish_fail_coded(uuid, integer, text) OWNER TO setup_finish_definer;
ALTER FUNCTION setup_finish_retry(uuid, integer) OWNER TO setup_finish_definer;
ALTER FUNCTION setup_finish_pending() OWNER TO setup_finish_definer;
ALTER FUNCTION setup_finish_claim(uuid) OWNER TO setup_finish_definer;
ALTER FUNCTION setup_finish_make_due(uuid) OWNER TO setup_install_definer;
GRANT EXECUTE ON FUNCTION setup_finish_fail_coded(uuid, integer, text) TO platform_ops;
GRANT EXECUTE ON FUNCTION setup_finish_retry(uuid, integer) TO platform_ops;
GRANT EXECUTE ON FUNCTION setup_finish_pending() TO platform_ops;
GRANT EXECUTE ON FUNCTION setup_finish_claim(uuid) TO platform_ops;
GRANT EXECUTE ON FUNCTION setup_finish_make_due(uuid) TO app_user;

REVOKE CREATE ON SCHEMA public FROM setup_finish_definer;
REVOKE CREATE ON SCHEMA public FROM setup_install_definer;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE setup_finish_definer FROM CURRENT_USER;
    REVOKE setup_install_definer FROM CURRENT_USER;
  END IF;
END
$$;
