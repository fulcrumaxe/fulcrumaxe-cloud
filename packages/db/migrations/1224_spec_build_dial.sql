-- D#587: the "approve_spec_build" dial (building a feature once its Spec is written).
--
--   1. work_item_driver_events gains one kind, `spec_build_by_dial`: the fact the driver writes when the dial, not a second click, let the build follow the
--      Spec. The whole kind list is restated, as 1003 did.
--   2. work_item_list_spec_build_due: the cross-tenant list the stage-resume sweep reads to find items parked at Spec ready on a repository whose newest
--      version of the dial is `act`. Same shape and the same lister role as 0845's work_item_list_parked_stage; it reads ids and the dial's value, nothing else.
--   3. Backfill: a repository whose three start dials and its sub-item dial are all `act` was put on the Autonomous preset. That preset now also holds this dial at
--      `act`; without a row it would read as `ask` and the repository would stop reading as Autonomous. One version 1 row is written for each, by the person who
--      wrote the repository's newest sub-item dial. Balanced and Cautious repositories get no row (no row is `ask`).

ALTER TABLE work_item_driver_events DROP CONSTRAINT work_item_driver_events_kind_check;
ALTER TABLE work_item_driver_events
  ADD CONSTRAINT work_item_driver_events_kind_check CHECK (kind IN (
    'build_refused', 'build_waiting', 'stage_waiting', 'review_started', 'security_review_required', 'review_verdicts',
    'fix_round_started', 'fix_round_refused', 'fix_pushed_nothing', 'fix_round_failed', 'escalated',
    'review_status', 'merge_gate', 'merged_by_gate', 'stopped', 'pr_head_pushed', 'platform_check', 'correction_applied', 'resume_refused',
    'head_refresh', 'main_guard', 'merge_enqueued', 'merge_dequeued', 'merged_via_queue',
    'verify_started', 'verify_passed', 'verify_failed', 'verify_unverified',
    'spec_build_by_dial'
  ));

-- ---- the lister's added reach -----------------------------------------------------------------------------------------------------------
GRANT SELECT (repo_id, provenance) ON work_items TO stage_resume_lister;
GRANT SELECT (account_id, repo_id, decision_type, disposition, version) ON decision_settings TO stage_resume_lister;
CREATE POLICY stage_resume_lister_select ON decision_settings FOR SELECT TO stage_resume_lister USING (decision_type = 'approve_spec_build');

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_auth_members m
      WHERE m.roleid = 'stage_resume_lister'::regrole AND m.member = current_user::regrole AND m.admin_option
    ) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on stage_resume_lister; cannot ALTER FUNCTION ... OWNER TO stage_resume_lister';
    END IF;
    GRANT stage_resume_lister TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;

GRANT CREATE ON SCHEMA public TO stage_resume_lister;

CREATE FUNCTION work_item_list_spec_build_due(p_limit int)
RETURNS TABLE (account_id uuid, work_item_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'work_item_list_spec_build_due: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'work_item_list_spec_build_due: bad argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
  SELECT w.account_id, w.id
    FROM public.work_items w
    JOIN LATERAL (
      SELECT d.disposition FROM public.decision_settings d
       WHERE d.account_id = w.account_id AND d.repo_id = w.repo_id AND d.decision_type = 'approve_spec_build'
       ORDER BY d.version DESC LIMIT 1
    ) s ON s.disposition = 'act'
   WHERE w.stage = 'spec_ready' AND w.halted_at IS NULL AND w.provenance = 'internal' AND w.repo_id IS NOT NULL
   ORDER BY w.id
   LIMIT p_limit;
END $$;

REVOKE ALL ON FUNCTION work_item_list_spec_build_due(int) FROM PUBLIC;
ALTER FUNCTION work_item_list_spec_build_due(int) OWNER TO stage_resume_lister;
GRANT EXECUTE ON FUNCTION work_item_list_spec_build_due(int) TO agent_run_writer;
REVOKE CREATE ON SCHEMA public FROM stage_resume_lister;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE stage_resume_lister FROM CURRENT_USER;
  END IF;
END
$$;

-- ---- backfill (decision_settings forces row security; lifted for this one statement inside this transaction, 1147's shape) -----------------------
ALTER TABLE decision_settings NO FORCE ROW LEVEL SECURITY;
INSERT INTO decision_settings (account_id, repo_id, decision_type, disposition, preset, version, changed_by)
SELECT l.account_id, l.repo_id, 'approve_spec_build', 'act', l.preset, 1, l.changed_by
  FROM (
    SELECT DISTINCT ON (account_id, repo_id) account_id, repo_id, disposition, preset, changed_by
      FROM decision_settings WHERE decision_type = 'launch_sub_item'
     ORDER BY account_id, repo_id, version DESC
  ) l
 WHERE l.disposition = 'act'
   AND NOT EXISTS (SELECT 1 FROM decision_settings x WHERE x.account_id = l.account_id AND x.repo_id = l.repo_id AND x.decision_type = 'approve_spec_build')
   AND 3 = (
     SELECT count(*) FROM (
       SELECT DISTINCT ON (decision_type) decision_type, disposition
         FROM decision_settings s
        WHERE s.account_id = l.account_id AND s.repo_id = l.repo_id AND s.decision_type IN ('start_work_small', 'start_work_bug', 'start_work_doc')
        ORDER BY decision_type, version DESC
     ) t WHERE t.disposition = 'act'
   );
ALTER TABLE decision_settings FORCE ROW LEVEL SECURITY;
