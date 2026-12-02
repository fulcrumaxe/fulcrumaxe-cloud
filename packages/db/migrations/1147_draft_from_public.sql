-- PH-4.10e (security sweep PH-4.5-F1): a private twin keeps the public-repo review and consent rules.
--   The twin is private, so its setup used to get the "standard" plan review and the survey with no consent, even though its files and its plan came from a public repo's (attacker-influenced) text.
--   1. project_drafts.from_public: set when a draft comes from a survey of a public repo (a survey that carried the person's public consent) or is a copy of such a draft into a twin. It only ever turns on
--      (a trigger refuses turning it off). The default is false.
--   2. survey_draft_record (same signature, restated from 1059): after it stores a survey draft it marks it from_public when this run was consented as a public survey
--      (the audit row project.public_survey_consented names the run).
--   3. twin_adopt_draft (same signature, restated from 1103): adopts only an APPROVED draft of the public repo (never one still being edited), and the copy is from_public.
--   4. Backfill, conservative: a draft is from_public when its repo is either side of a twin, or the audit trail shows a consented public survey of its setup or an adoption into it.
--   project_drafts_owner gains UPDATE of from_public and a read of the consent audit rows (this action only, in the session's account).
-- Rollback: restore the 1059 survey_draft_record and the 1103 twin_adopt_draft, drop the trigger, the policy, the grants named above and the column.

ALTER TABLE project_drafts ADD COLUMN from_public boolean NOT NULL DEFAULT false;

CREATE FUNCTION project_drafts_from_public_sticky() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF OLD.from_public AND NOT NEW.from_public THEN
    RAISE EXCEPTION 'project_drafts.from_public cannot be turned off' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION project_drafts_from_public_sticky() FROM PUBLIC;
CREATE TRIGGER project_drafts_from_public_sticky BEFORE UPDATE OF from_public ON project_drafts
  FOR EACH ROW EXECUTE FUNCTION project_drafts_from_public_sticky();

-- The consent lookups (the backfill below and survey_draft_record) name the action and the run or setup; audit_log has only the account index, so a partial index serves them.
CREATE INDEX audit_log_public_survey_consent ON audit_log (account_id, (payload->>'run_id'), (payload->>'setup_id')) WHERE action = 'project.public_survey_consented';
CREATE INDEX audit_log_twin_draft_adopted ON audit_log (account_id, (payload->>'draft_id')) WHERE action = 'twin.draft_adopted';

-- Backfill. These tables force row security; the migrator lifts it for this one statement inside this migration's transaction (1066's shape) and puts it back.
ALTER TABLE project_drafts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE repo_twins NO FORCE ROW LEVEL SECURITY;
ALTER TABLE audit_log NO FORCE ROW LEVEL SECURITY;
UPDATE project_drafts d SET from_public = true
 WHERE EXISTS (SELECT 1 FROM repo_twins t WHERE t.account_id = d.account_id AND (t.public_repo_id = d.repo_id OR t.private_repo_id = d.repo_id))
    OR EXISTS (SELECT 1 FROM audit_log a WHERE a.account_id = d.account_id
                 AND ((a.action = 'project.public_survey_consented' AND d.source = 'survey' AND d.setup_id IS NOT NULL AND a.payload->>'setup_id' = d.setup_id::text)
                      OR (a.action = 'twin.draft_adopted' AND a.payload->>'draft_id' = d.id::text)));
ALTER TABLE project_drafts FORCE ROW LEVEL SECURITY;
ALTER TABLE repo_twins FORCE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;

GRANT UPDATE (from_public) ON project_drafts TO project_drafts_owner;
GRANT SELECT (account_id, action, payload) ON audit_log TO project_drafts_owner;
CREATE POLICY project_drafts_owner_consent ON audit_log FOR SELECT TO project_drafts_owner
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid AND action = 'project.public_survey_consented');

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'project_drafts_owner'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on project_drafts_owner; cannot replace its functions';
    END IF;
    GRANT project_drafts_owner TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO project_drafts_owner;

-- The draft of a finished survey, written in the done transaction of its run (1059), now marked from_public when the run was a consented public survey.
CREATE OR REPLACE FUNCTION survey_draft_record(p_run uuid, p_runner uuid, p_generation integer, p_prd_md text, p_roadmap jsonb) RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  r    record;
  s    record;
  v_id uuid;
BEGIN
  IF session_user = 'platform_ops' OR acct IS NULL OR NOT public.account_is_active(acct) THEN
    RAISE EXCEPTION 'survey_draft_record: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_run IS NULL OR p_runner IS NULL OR p_generation IS NULL OR p_generation < 0 OR p_prd_md IS NULL OR p_roadmap IS NULL THEN
    RAISE EXCEPTION 'survey_draft_record: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT a.role, a.runner_id, a.lease_generation, a.status INTO r FROM public.agent_runs a WHERE a.account_id = acct AND a.id = p_run;
  IF NOT FOUND OR r.role <> 'project-surveyor' OR r.runner_id IS DISTINCT FROM p_runner OR r.lease_generation <> p_generation OR r.status NOT IN ('running', 'succeeded') THEN
    RAISE EXCEPTION 'survey_draft_record: not permitted' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT x.id, x.repo_id, x.phase, x.state INTO s FROM public.project_setups x WHERE x.account_id = acct AND x.survey_run_id = p_run FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF r.status = 'succeeded' THEN
    RETURN (SELECT d.id FROM public.project_drafts d WHERE d.account_id = acct AND d.setup_id = s.id AND d.source = 'survey' ORDER BY d.version DESC LIMIT 1);
  END IF;
  IF s.phase <> 'survey' OR s.state <> 'started' THEN RETURN NULL; END IF;
  BEGIN
    v_id := public.project_draft_insert(acct, s.repo_id, s.id, 'survey', p_prd_md, p_roadmap);
  EXCEPTION WHEN check_violation OR invalid_parameter_value THEN
    RETURN NULL;
  END;
  -- The consent row of this very run (written in the run's create transaction) says the survey read a public repo's text, or a private twin of one.
  IF EXISTS (SELECT 1 FROM public.audit_log a WHERE a.account_id = acct AND a.action = 'project.public_survey_consented' AND a.payload->>'run_id' = p_run::text) THEN
    UPDATE public.project_drafts d SET from_public = true WHERE d.account_id = acct AND d.id = v_id;
  END IF;
  UPDATE public.project_setups x SET phase = 'plan', state = 'ok', sub_step = NULL, failure_code = NULL, failure_reason = NULL, failure_at = NULL, updated_at = now() WHERE x.account_id = acct AND x.id = s.id;
  PERFORM public.project_setup_notice(s.id, s.repo_id);
  RETURN v_id;
END;
$$;

-- o_result: ok | not_found | bad_state | no_draft (the public repo has no APPROVED plan draft with rows to carry, or it no longer passes the plan shape).
CREATE OR REPLACE FUNCTION twin_adopt_draft(p_twin uuid, p_setup uuid) RETURNS TABLE (o_result text, o_draft uuid)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  usr  uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
  w    record;
  s    record;
  d    record;
  v_id uuid;
BEGIN
  IF acct IS NULL OR usr IS NULL OR NOT EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = acct AND a.deleted_at IS NULL) OR NOT public.account_is_active(acct)
     OR NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = usr AND m.role IN ('owner', 'admin')) THEN
    RAISE EXCEPTION 'twin_adopt_draft: caller is not an owner or admin of an active account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_twin IS NULL OR p_setup IS NULL THEN
    RAISE EXCEPTION 'twin_adopt_draft: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT t.public_repo_id, t.private_repo_id, t.state INTO w FROM public.repo_twins t WHERE t.id = p_twin AND t.account_id = acct;
  SELECT x.id, x.repo_id, x.phase, x.survey_run_id INTO s FROM public.project_setups x WHERE x.id = p_setup AND x.account_id = acct FOR UPDATE;
  IF w.public_repo_id IS NULL OR s.id IS NULL OR w.private_repo_id IS NULL OR s.repo_id <> w.private_repo_id THEN
    RETURN QUERY SELECT 'not_found', NULL::uuid; RETURN;
  END IF;
  IF w.state = 'removed' OR s.phase <> 'survey' OR s.survey_run_id IS NOT NULL THEN
    RETURN QUERY SELECT 'bad_state', NULL::uuid; RETURN;
  END IF;
  -- Only a plan a person approved is carried over: an unreviewed draft of a public repo holds that repo's text, and nobody has read it.
  -- A draft the public repo's own setup approved (setup_id set): a setup-less row is never what a person reviewed there.
  SELECT x.id, x.source, x.prd_md, x.roadmap INTO d FROM public.project_drafts x
   WHERE x.account_id = acct AND x.repo_id = w.public_repo_id AND x.status = 'approved' AND x.setup_id IS NOT NULL AND jsonb_array_length(x.roadmap) > 0
   ORDER BY x.version DESC LIMIT 1;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'no_draft', NULL::uuid; RETURN;
  END IF;
  BEGIN
    v_id := public.project_draft_insert(acct, s.repo_id, s.id, d.source, d.prd_md, d.roadmap);
  EXCEPTION WHEN check_violation OR invalid_parameter_value THEN
    RETURN QUERY SELECT 'no_draft', NULL::uuid; RETURN;
  END;
  UPDATE public.project_drafts x SET from_public = true WHERE x.account_id = acct AND x.id = v_id;
  UPDATE public.project_setups x SET phase = 'plan', state = 'ok', sub_step = NULL, failure_code = NULL, failure_reason = NULL, failure_at = NULL, updated_at = now() WHERE x.account_id = acct AND x.id = s.id;
  PERFORM public.project_setup_notice(s.id, s.repo_id);
  INSERT INTO public.audit_log (account_id, actor, action, payload, created_at)
  VALUES (acct, usr::text, 'twin.draft_adopted',
          jsonb_build_object('twin_id', p_twin, 'public_repo_id', w.public_repo_id, 'private_repo_id', w.private_repo_id, 'setup_id', s.id, 'draft_id', v_id, 'from_draft_id', d.id), clock_timestamp());
  RETURN QUERY SELECT 'ok', v_id;
END;
$$;

REVOKE CREATE ON SCHEMA public FROM project_drafts_owner;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE project_drafts_owner FROM CURRENT_USER;
  END IF;
END
$$;
