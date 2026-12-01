-- D#291 FU-389: interview_session_finish stamped the draft it discards with final_at = now(), the START of the finish's transaction.
--   A "Write my own" blank that began later but committed first has created_at = its own later now(), so the discard wrote final_at < created_at and the
--   project_drafts_final_order check refused it (a rare failure when the finish races "Write my own" on one setup).
--   interview_session_finish (same signature, restated): the only change is final_at = clock_timestamp() in the discard. The draft is committed and visible when the
--   discard runs, so its created_at (the inserting transaction's start) is earlier than the moment the discard executes. clock_timestamp() needs no new column grant
--   (GREATEST(now(), d.created_at) would need SELECT on created_at for project_drafts_owner). Every other line, the owner, the grants and the search_path are 1143's.
-- Rollback: restore the 1143 finish.

DO $$
DECLARE
  n text;
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    FOREACH n IN ARRAY ARRAY['interview_session_definer', 'project_drafts_owner'] LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = n::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
        RAISE EXCEPTION 'current_user has no ADMIN option on %; cannot replace its functions', n;
      END IF;
      EXECUTE format('GRANT %I TO CURRENT_USER WITH INHERIT TRUE, SET TRUE', n);
    END LOOP;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO interview_session_definer, project_drafts_owner;

-- o_result: ok | not_found | not_active | stale_rev | no_repo | setup_moved (the setup is past the plan draft, or its survey is live: nothing was written).
CREATE OR REPLACE FUNCTION interview_session_finish(p_id uuid, p_rev integer, p_prd_md text) RETURNS TABLE (o_result text, o_draft uuid)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  usr  uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
  r    record;
  st   record;
  od   record;
  v_id uuid;
  v_found boolean := false;
BEGIN
  IF acct IS NULL OR usr IS NULL OR pg_has_role(session_user, 'platform_ops', 'MEMBER') OR pg_has_role(session_user, 'agent_run_writer', 'MEMBER')
     OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL OR NOT public.account_is_active(acct)
     OR NOT EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = acct AND a.deleted_at IS NULL)
     OR NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = usr) THEN
    RAISE EXCEPTION 'interview_session_finish: caller is not a member of a live account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_id IS NULL OR p_rev IS NULL OR p_prd_md IS NULL THEN
    RAISE EXCEPTION 'interview_session_finish: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT s.id, s.status, s.rev, s.repo_id, s.setup_id, s.project_draft_id INTO r
    FROM public.interview_sessions s WHERE s.id = p_id AND s.account_id = acct AND s.created_by = usr FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found', NULL::uuid; RETURN;
  END IF;
  IF r.status = 'finished' THEN
    RETURN QUERY SELECT 'ok', r.project_draft_id; RETURN;
  END IF;
  IF r.status NOT IN ('active', 'capped') THEN
    RETURN QUERY SELECT 'not_active', NULL::uuid; RETURN;
  END IF;
  IF r.rev <> p_rev THEN
    RETURN QUERY SELECT 'stale_rev', NULL::uuid; RETURN;
  END IF;
  IF r.repo_id IS NULL THEN
    RETURN QUERY SELECT 'no_repo', NULL::uuid; RETURN;
  END IF;
  IF r.setup_id IS NOT NULL THEN
    -- A setup's plan is for an owner or admin: one demoted since the start can no longer write its draft (the session stays as it was).
    IF NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = usr AND m.role IN ('owner', 'admin')) THEN
      RAISE EXCEPTION 'interview_setup_forbidden' USING ERRCODE = 'IV403';
    END IF;
    -- Lock order: the session (above), the setup, then the repo's draft lock inside project_draft_insert.
    SELECT x.id, x.repo_id, x.phase, x.state, x.survey_run_id INTO st FROM public.project_setups x WHERE x.account_id = acct AND x.id = r.setup_id FOR UPDATE;
    v_found := FOUND;
  END IF;
  IF v_found THEN
    IF st.phase = 'survey' THEN
      IF st.survey_run_id IS NOT NULL AND st.state = 'started'
         AND EXISTS (SELECT 1 FROM public.agent_runs a WHERE a.account_id = acct AND a.id = st.survey_run_id AND a.status IN ('pending', 'running', 'paused')) THEN
        RETURN QUERY SELECT 'setup_moved', NULL::uuid; RETURN;
      END IF;
    ELSIF st.phase = 'plan' THEN
      SELECT d.id, d.status INTO od FROM public.project_drafts d
       WHERE d.account_id = acct AND d.repo_id = st.repo_id AND d.setup_id = st.id AND d.status <> 'discarded' ORDER BY d.version DESC LIMIT 1;
      IF FOUND THEN
        IF od.status <> 'draft' THEN
          RETURN QUERY SELECT 'setup_moved', NULL::uuid; RETURN;
        END IF;
        UPDATE public.project_drafts d SET status = 'discarded', final_at = clock_timestamp() WHERE d.account_id = acct AND d.id = od.id AND d.status = 'draft';
      END IF;
    ELSE
      RETURN QUERY SELECT 'setup_moved', NULL::uuid; RETURN;
    END IF;
  END IF;
  v_id := public.project_draft_insert(acct, r.repo_id, CASE WHEN v_found THEN r.setup_id END, 'interview', p_prd_md,
    '[{"row_key": "FIRST", "title": "Plan and build the first version from docs/PRD.md", "summary": "", "size": "L", "depends_on": []}]'::jsonb);
  IF v_found THEN
    UPDATE public.project_setups x SET phase = 'plan', state = 'ok', sub_step = NULL, failure_code = NULL, failure_reason = NULL, failure_at = NULL, updated_at = now() WHERE x.account_id = acct AND x.id = st.id;
    PERFORM public.project_setup_notice(st.id, st.repo_id);
  END IF;
  UPDATE public.interview_sessions s SET status = 'finished', finished_at = now(), project_draft_id = v_id WHERE s.id = r.id AND s.account_id = acct;
  RETURN QUERY SELECT 'ok', v_id;
END;
$$;

REVOKE CREATE ON SCHEMA public FROM interview_session_definer, project_drafts_owner;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE interview_session_definer FROM CURRENT_USER;
    REVOKE project_drafts_owner FROM CURRENT_USER;
  END IF;
END
$$;
