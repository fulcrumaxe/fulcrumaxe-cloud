-- D#6 P5: what the post-merge check's closing sweep needs from the database. Two cross-account lists, expand-only.
--
-- The verify stage works through the repositories that are switched on (1005). A row, or a sandbox run, of a repository that leaves that list is looked at by nobody:
-- switched off, its GitHub name or app address gone, or its account inactive. The sweep that closes them runs under no tenant, and no existing list answers either
-- question: the settle list (0691) knows only runs that asked for a sandbox and are due, the lost-run list (0704) only `running` ones, and verify_stage_list_enabled
-- (1005) only the repositories that are still on.
--
--   verify_row_list_unlisted(limit)            unfinished rows the stage will not look at, with which of three reasons.
--   verify_run_list_dead(limit, min_age)       live sandbox runs of the check nobody is going to end: not started for min_age seconds, or their row finished.
--
-- Both write nothing, answer ids and a closed word, in random order (one that cannot be ended must not hide the rest), at most 50. Built like 1005's list: their own
-- NOLOGIN role that holds exactly the column reads the bodies make and one row policy per table for itself alone, a pinned search_path, EXECUTE for the run-writer
-- login only, refused for platform_ops.

DO $$
DECLARE
  n text := 'verify_closer_lister';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = n) THEN
    EXECUTE format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', n);
  END IF;
  IF (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('ALTER ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', n);
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = n AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) THEN
    RAISE EXCEPTION 'role % still has a privileged attribute', n;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO verify_closer_lister;
GRANT SELECT (id, account_id, repo_id, status) ON verify_rows TO verify_closer_lister;
GRANT SELECT (repo_id, account_id, enabled, base_url) ON verify_settings TO verify_closer_lister;
GRANT SELECT (id, account_id, gh_owner, gh_name) ON repos TO verify_closer_lister;
GRANT SELECT (id, deleted_at, status) ON accounts TO verify_closer_lister;
GRANT SELECT (id, account_id, role, runtime, status, created_at) ON agent_runs TO verify_closer_lister;
GRANT SELECT (account_id, idempotency_key, run_id) ON agent_run_idempotency_keys TO verify_closer_lister;
CREATE POLICY verify_closer_lister_select ON verify_rows FOR SELECT TO verify_closer_lister USING (true);
CREATE POLICY verify_closer_lister_select ON verify_settings FOR SELECT TO verify_closer_lister USING (true);
CREATE POLICY verify_closer_lister_select ON repos FOR SELECT TO verify_closer_lister USING (true);
CREATE POLICY verify_closer_lister_select ON accounts FOR SELECT TO verify_closer_lister USING (true);
CREATE POLICY verify_closer_lister_select ON agent_runs FOR SELECT TO verify_closer_lister USING (role = 'deploy-verifier');
CREATE POLICY verify_closer_lister_select ON agent_run_idempotency_keys FOR SELECT TO verify_closer_lister USING (idempotency_key LIKE 'verify-stage:%');

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_auth_members m
      WHERE m.roleid = 'verify_closer_lister'::regrole AND m.member = current_user::regrole AND m.admin_option
    ) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on verify_closer_lister; cannot ALTER FUNCTION ... OWNER TO verify_closer_lister';
    END IF;
    GRANT verify_closer_lister TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;

GRANT CREATE ON SCHEMA public TO verify_closer_lister;

CREATE FUNCTION verify_row_list_unlisted(p_limit int)
RETURNS TABLE (account_id uuid, row_id uuid, why text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'verify_row_list_unlisted: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 THEN
    RAISE EXCEPTION 'verify_row_list_unlisted: bad argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
  SELECT r.account_id, r.id,
         CASE WHEN a.deleted_at IS NOT NULL OR a.status <> 'active' THEN 'account_inactive'
              WHEN s.enabled IS NOT TRUE THEN 'switched_off'
              ELSE 'repo_not_reachable' END
    FROM public.verify_rows r
    JOIN public.accounts a ON a.id = r.account_id
    LEFT JOIN public.verify_settings s ON s.repo_id = r.repo_id AND s.account_id = r.account_id
    LEFT JOIN public.repos p ON p.id = r.repo_id AND p.account_id = r.account_id
   WHERE r.status IN ('pending', 'deploying', 'running')
     AND (a.deleted_at IS NOT NULL OR a.status <> 'active' OR s.enabled IS NOT TRUE OR s.base_url IS NULL
          OR COALESCE(p.gh_owner, '') = '' OR COALESCE(p.gh_name, '') = '')
   ORDER BY random()
   LIMIT p_limit;
END $$;

-- The key of a row's run is 'verify-stage:<row id>', with a suffix for a later try (verifyStageRunKey).
CREATE FUNCTION verify_run_list_dead(p_limit int, p_min_age_seconds int)
RETURNS TABLE (account_id uuid, run_id uuid, row_finished boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'verify_run_list_dead: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 OR p_min_age_seconds IS NULL OR p_min_age_seconds < 0 THEN
    RAISE EXCEPTION 'verify_run_list_dead: bad argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
  SELECT a.account_id, a.id, COALESCE(r.status IN ('verified', 'failed', 'unverified'), true)
    FROM public.agent_runs a
    JOIN public.agent_run_idempotency_keys k ON k.account_id = a.account_id AND k.run_id = a.id AND k.idempotency_key LIKE 'verify-stage:%'
    LEFT JOIN public.verify_rows r ON r.account_id = a.account_id AND r.id::text = substr(k.idempotency_key, 14, 36)
   WHERE a.role = 'deploy-verifier' AND a.runtime <> 'runner' AND a.status IN ('pending', 'paused', 'running')
     AND (r.id IS NULL OR r.status IN ('verified', 'failed', 'unverified')
          OR (a.status IN ('pending', 'paused') AND a.created_at <= now() - make_interval(secs => p_min_age_seconds)))
   ORDER BY random()
   LIMIT p_limit;
END $$;

REVOKE ALL ON FUNCTION verify_row_list_unlisted(int) FROM PUBLIC;
REVOKE ALL ON FUNCTION verify_run_list_dead(int, int) FROM PUBLIC;
ALTER FUNCTION verify_row_list_unlisted(int) OWNER TO verify_closer_lister;
ALTER FUNCTION verify_run_list_dead(int, int) OWNER TO verify_closer_lister;
GRANT EXECUTE ON FUNCTION verify_row_list_unlisted(int) TO agent_run_writer;
GRANT EXECUTE ON FUNCTION verify_run_list_dead(int, int) TO agent_run_writer;
REVOKE CREATE ON SCHEMA public FROM verify_closer_lister;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE verify_closer_lister FROM CURRENT_USER;
  END IF;
END
$$;
