-- D#291 PI-5a: an interview's finish hands the PRD to the plan review as one draft.
--   1. interview_sessions.setup_id (the new-project setup it started from) and project_draft_id (the draft its finish made). app_user cannot write either. setup_id is set when the row is made;
--      project_draft_id once, in the update that finishes the session (the guard below). Each foreign key clears its column when the row it names goes (a removed setup, a pruned draft).
--   2. interview_session_finish(id, rev, prd_md), owned by project_drafts_owner (the only owner that can call the internal project_draft_insert of 1059), like twin_adopt_draft (1103). One transaction: lock the
--      caller's own session, answer a repeat with the first draft, refuse a stale rev or a dead session, insert one draft (source interview, one fixed roadmap row that is a constant here, never an argument), mark
--      the session finished with the draft's id. The API renders the PRD from the answers at the rev it names; the rev check under the lock ties the two.
--   3. The 1065 guard trigger is restated with the two link rules.
-- Rollback: drop the function, restore the 1065 guard, drop the two columns and the unique key.

ALTER TABLE project_drafts ADD CONSTRAINT project_drafts_account_id_key UNIQUE (account_id, id);

ALTER TABLE interview_sessions
  ADD COLUMN setup_id uuid,
  ADD COLUMN project_draft_id uuid,
  ADD FOREIGN KEY (account_id, repo_id, setup_id) REFERENCES project_setups (account_id, repo_id, id) ON DELETE SET NULL (setup_id),
  ADD FOREIGN KEY (account_id, project_draft_id) REFERENCES project_drafts (account_id, id) ON DELETE SET NULL (project_draft_id),
  ADD CONSTRAINT interview_sessions_draft_finished CHECK (project_draft_id IS NULL OR status = 'finished');

GRANT SELECT (id, account_id, created_by, status, rev, repo_id, setup_id, project_draft_id), UPDATE (status, finished_at, project_draft_id) ON interview_sessions TO project_drafts_owner;
CREATE POLICY project_drafts_owner_select ON interview_sessions FOR SELECT TO project_drafts_owner USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY project_drafts_owner_update ON interview_sessions FOR UPDATE TO project_drafts_owner
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid) WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

-- ---- the guard, restated from 1065 with the two rules for the new columns --------------------------------------------------------------------
CREATE OR REPLACE FUNCTION interview_sessions_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.account_id IS DISTINCT FROM OLD.account_id OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.manifest_id IS DISTINCT FROM OLD.manifest_id OR NEW.manifest_version IS DISTINCT FROM OLD.manifest_version OR NEW.started_at IS DISTINCT FROM OLD.started_at THEN
    RAISE EXCEPTION 'interview_sessions: identity and the pinned manifest never change' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.project_discussion_id IS NOT NULL AND NEW.project_discussion_id IS DISTINCT FROM OLD.project_discussion_id THEN
    RAISE EXCEPTION 'interview_sessions: the project link is set once' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
    IF NEW.setup_id IS NOT NULL AND NEW.setup_id IS DISTINCT FROM OLD.setup_id THEN
    RAISE EXCEPTION 'interview_sessions: the setup link is set when the session starts' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.project_draft_id IS NOT NULL AND NEW.project_draft_id IS DISTINCT FROM OLD.project_draft_id
     AND NOT (OLD.project_draft_id IS NULL AND OLD.status IN ('active', 'capped') AND NEW.status = 'finished') THEN
    RAISE EXCEPTION 'interview_sessions: the draft link is set once, when the session finishes' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.status IN ('finished', 'abandoned')
     AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.answers IS DISTINCT FROM OLD.answers OR NEW.followups IS DISTINCT FROM OLD.followups
          OR (NEW.repo_id IS DISTINCT FROM OLD.repo_id AND NEW.repo_id IS NOT NULL) OR NEW.project_discussion_id IS DISTINCT FROM OLD.project_discussion_id OR NEW.finished_at IS DISTINCT FROM OLD.finished_at) THEN
    RAISE EXCEPTION 'interview_sessions: a % session is read-only', OLD.status USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  -- A terminal row's repo link may still be cleared (the foreign key does it when the repo is deleted); that moves nothing a person sees, so rev stays.
  IF OLD.status IN ('active', 'capped')
     AND (NEW.answers IS DISTINCT FROM OLD.answers OR NEW.followups IS DISTINCT FROM OLD.followups OR NEW.repo_id IS DISTINCT FROM OLD.repo_id OR NEW.status IS DISTINCT FROM OLD.status) THEN
    NEW.rev := OLD.rev + 1;
  ELSE
    NEW.rev := OLD.rev;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

-- ---- the finish ----------------------------------------------------------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'project_drafts_owner'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on project_drafts_owner; cannot ALTER FUNCTION ... OWNER TO project_drafts_owner';
    END IF;
    GRANT project_drafts_owner TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO project_drafts_owner;

-- o_result: ok (o_draft is the draft; a repeat finish answers the first one's) | not_found (no such session of the caller's) | not_active (abandoned) | stale_rev | no_repo (the draft needs a repo).
CREATE FUNCTION interview_session_finish(p_id uuid, p_rev integer, p_prd_md text) RETURNS TABLE (o_result text, o_draft uuid)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  usr  uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
  r    record;
  v_id uuid;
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
  v_id := public.project_draft_insert(acct, r.repo_id, r.setup_id, 'interview', p_prd_md,
    '[{"row_key": "FIRST", "title": "Plan and build the first version from docs/PRD.md", "summary": "", "size": "L", "depends_on": []}]'::jsonb);
  UPDATE public.interview_sessions s SET status = 'finished', finished_at = now(), project_draft_id = v_id WHERE s.id = r.id AND s.account_id = acct;
  RETURN QUERY SELECT 'ok', v_id;
END;
$$;

REVOKE ALL ON FUNCTION interview_session_finish(uuid, integer, text) FROM PUBLIC;
ALTER FUNCTION interview_session_finish(uuid, integer, text) OWNER TO project_drafts_owner;
GRANT EXECUTE ON FUNCTION interview_session_finish(uuid, integer, text) TO app_user;

REVOKE CREATE ON SCHEMA public FROM project_drafts_owner;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE project_drafts_owner FROM CURRENT_USER;
  END IF;
END
$$;
