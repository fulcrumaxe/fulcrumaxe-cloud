-- D#845 ON-12a: an interview started from a new project's setup finishes into that setup's plan review.
--   1. One live (active or capped) interview per setup: a partial unique index. A finished or abandoned session does not count.
--   2. interview_session_start (four arguments, restated): a setup-linked start is for an owner or admin only (whatever the members' switch says: 403, interview_setup_forbidden), the setup must be a new
--      project's, at the survey step or at the plan step with no live draft (where a new project's setup starts), of the same repo (else the foreign-key refusal the API shows as 404), and a second live interview for it is refused with SQLSTATE IV409, interview_exists.
--      interview_session_definer reads five columns of project_setups and three of project_drafts for that, in the session's account only.
--   3. interview_session_finish (same signature, restated): after the repeat/stale/no_repo answers it locks the setup (session, then setup, then the repo's draft lock, the order "Write my own" uses). A setup at
--      survey with no live survey run: the draft, the setup to plan/ok and one setup.changed (ids only). At plan with an open draft: that draft is discarded and the interview's draft is the next version.
--      A session with a setup also re-checks that the caller is still an owner or admin (IV403 interview_setup_forbidden).
--      Anything else (approved plan, a later step, a live survey): o_result setup_moved, nothing written, the session stays active. A session with no setup keeps writing a setup-less draft.
--      project_drafts_owner gains UPDATE of status and final_at on project_drafts (the discard) and the policy for it.
-- Rollback: restore the 1127 finish and the 1128 start, drop the index, the project_drafts update policy and the grants named above.

CREATE UNIQUE INDEX interview_sessions_one_live_per_setup ON interview_sessions (account_id, setup_id) WHERE setup_id IS NOT NULL AND status IN ('active', 'capped');

GRANT SELECT (id, account_id, repo_id, kind, phase) ON project_setups TO interview_session_definer;
CREATE POLICY interview_definer_select ON project_setups FOR SELECT TO interview_session_definer USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
GRANT UPDATE (status, final_at) ON project_drafts TO project_drafts_owner;
GRANT SELECT (account_id, setup_id, status) ON project_drafts TO interview_session_definer;
CREATE POLICY interview_definer_select ON project_drafts FOR SELECT TO interview_session_definer USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY project_drafts_owner_update ON project_drafts FOR UPDATE TO project_drafts_owner
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid) WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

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

CREATE OR REPLACE FUNCTION interview_session_start(p_manifest_id text, p_manifest_version text, p_repo_id uuid, p_setup_id uuid)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct       uuid;
  usr        uuid;
  v_role     text;
  v_paid     boolean;
  v_acct_n   integer;
  v_user_n   integer;
  v_starts   integer;
  v_user_max integer;
  v_starts_max integer;
  v_id       uuid;
BEGIN
  SELECT p.account_id, p.user_id INTO acct, usr FROM public.interview_assert_person('interview_session_start') p;
  SELECT m.role INTO v_role FROM public.account_members m WHERE m.account_id = acct AND m.user_id = usr;
  IF COALESCE(v_role, '') NOT IN ('owner', 'admin') THEN
    -- A setup's plan is admin-only, so a member never writes its first draft, whatever the switch says.
    IF p_setup_id IS NOT NULL THEN
      RAISE EXCEPTION 'interview_setup_forbidden' USING ERRCODE = 'IV403';
    ELSIF NOT public.interview_member_start_allowed() THEN
      RAISE EXCEPTION 'interview_members_disabled' USING ERRCODE = 'IV403';
    END IF;
  END IF;
  -- A foreign key whose column is null checks nothing, so a setup is accepted only together with the repo it belongs to.
  IF p_setup_id IS NOT NULL AND p_repo_id IS NULL THEN
    RAISE EXCEPTION 'interview_session_start: a setup needs its repo' USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF p_setup_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.project_setups s WHERE s.account_id = acct AND s.id = p_setup_id AND s.repo_id = p_repo_id AND s.kind = 'new'
          AND (s.phase = 'survey' OR (s.phase = 'plan' AND NOT EXISTS (SELECT 1 FROM public.project_drafts d WHERE d.account_id = acct AND d.setup_id = s.id AND d.status <> 'discarded')))) THEN
    RAISE EXCEPTION 'interview_session_start: no such setup' USING ERRCODE = 'foreign_key_violation';
  END IF;
  SELECT a.hosted_plan_paid INTO v_paid FROM public.accounts a WHERE a.id = acct;
  -- One start at a time per account, so two requests cannot both slip under a bound.
  PERFORM pg_advisory_xact_lock(hashtextextended('interview_start:' || acct::text, 0));
  IF p_setup_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.interview_sessions s WHERE s.account_id = acct AND s.setup_id = p_setup_id AND s.status IN ('active', 'capped')) THEN
    RAISE EXCEPTION 'interview_exists' USING ERRCODE = 'IV409';
  END IF;
  SELECT count(*) FILTER (WHERE s.status IN ('active', 'capped')),
         count(*) FILTER (WHERE s.status IN ('active', 'capped') AND s.created_by = usr),
         count(*) FILTER (WHERE s.started_at > now() - interval '24 hours')
    INTO v_acct_n, v_user_n, v_starts
    FROM public.interview_sessions s WHERE s.account_id = acct;
  v_user_max := CASE WHEN v_paid THEN 3 ELSE 2 END;
  v_starts_max := CASE WHEN v_paid THEN 20 ELSE 10 END;
  IF NOT v_paid AND v_acct_n >= 2 THEN
    RAISE EXCEPTION 'interview_limit' USING ERRCODE = 'IV429', DETAIL = 'active_per_account';
  ELSIF v_user_n >= v_user_max THEN
    RAISE EXCEPTION 'interview_limit' USING ERRCODE = 'IV429', DETAIL = 'active_per_user';
  ELSIF v_starts >= v_starts_max THEN
    RAISE EXCEPTION 'interview_limit' USING ERRCODE = 'IV429', DETAIL = 'starts_per_day';
  END IF;
  BEGIN
    INSERT INTO public.interview_sessions (account_id, created_by, manifest_id, manifest_version, repo_id, setup_id)
    VALUES (acct, usr, p_manifest_id, p_manifest_version, p_repo_id, p_setup_id) RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'interview_exists' USING ERRCODE = 'IV409';
  END;
  RETURN v_id;
END
$$;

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
        UPDATE public.project_drafts d SET status = 'discarded', final_at = now() WHERE d.account_id = acct AND d.id = od.id AND d.status = 'draft';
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
