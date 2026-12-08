-- D#845 TR-8d (FU-553 item 3): the periodic re-check backstop for a private twin's parity. A push notification marks a twin's parity check due; if one is dropped, nothing ever marks the twin again. This adds the one cross-tenant
-- list the sweep needs to find such twins: twin_parity_list_stale(p_limit, p_age_s), the twins that are ready or in conflict, have no due mark and no lease, and were last checked more than p_age_s seconds ago (or never).
--
--   It names the account and the twin, and nothing else: no repository, sha, path or result. It is owned by setup_request_lister (0874's role, as twin_parity_list_due), EXECUTE for agent_run_writer alone (the sweep's login);
--   an app session cannot call it. The role gains column SELECT on twin_parity_checks.checked_at and one more row policy on that table (rows with neither a due mark nor a lease; the existing policy shows the other rows).
--   The sweep marks each twin it finds through the existing twin_parity_mark_due, under the twin's own tenant: nothing here writes.
--
-- Numbered 1190 by the Team Lead. Re-check against main right before merging and renumber to stay above its highest.

GRANT SELECT (checked_at) ON twin_parity_checks TO setup_request_lister;
CREATE POLICY setup_request_lister_stale ON twin_parity_checks FOR SELECT TO setup_request_lister USING (due_at IS NULL AND work_lease_until IS NULL);

DO $$
DECLARE
  r text := 'setup_request_lister';
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = r::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on %; cannot ALTER FUNCTION ... OWNER TO %', r, r;
    END IF;
    EXECUTE format('GRANT %I TO CURRENT_USER WITH INHERIT TRUE, SET TRUE', r);
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO setup_request_lister;

CREATE FUNCTION twin_parity_list_stale(p_limit int, p_age_s int)
RETURNS TABLE (account_id uuid, twin_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'twin_parity_list_stale: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 200 OR p_age_s IS NULL OR p_age_s NOT BETWEEN 60 AND 2592000 THEN
    RAISE EXCEPTION 'twin_parity_list_stale: bad argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
  SELECT t.account_id, t.id
    FROM public.repo_twins t
    JOIN public.accounts a ON a.id = t.account_id AND a.deleted_at IS NULL
    LEFT JOIN public.twin_parity_checks c ON c.account_id = t.account_id AND c.twin_id = t.id
   WHERE t.state IN ('ready', 'conflict') AND t.private_repo_id IS NOT NULL
     AND (c.twin_id IS NULL OR (c.due_at IS NULL AND c.work_lease_until IS NULL AND (c.checked_at IS NULL OR c.checked_at < now() - make_interval(secs => p_age_s))))
   ORDER BY c.checked_at NULLS FIRST, t.id
   LIMIT p_limit;
END $$;

REVOKE ALL ON FUNCTION twin_parity_list_stale(int, int) FROM PUBLIC;
ALTER FUNCTION twin_parity_list_stale(int, int) OWNER TO setup_request_lister;
-- EXECUTE after the transfer (a transfer rewrites the ACL entries that named the old owner).
GRANT EXECUTE ON FUNCTION twin_parity_list_stale(int, int) TO agent_run_writer;

REVOKE CREATE ON SCHEMA public FROM setup_request_lister;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('REVOKE %I FROM CURRENT_USER', 'setup_request_lister');
  END IF;
END
$$;
