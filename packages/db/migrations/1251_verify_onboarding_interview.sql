-- D#6: a sandbox check may choose a track, change the interview setting, and start an interview and answer it. All three are recorded and put back.
--
--   * `onboarding_tracks`, `account_interview_settings` and `interview_sessions` join verify_recorded_tables() (1244).
--   * An interview someone has run a model turn in (a hold or a turn hangs off it) is never deleted: the record of what it cost goes with it. Both tables
--     join verify_looked_at_tables().
--   * A person who chooses the same track, or sets the setting, while a check holds that row keeps their value: verify_person_keeps() closes the check's records
--     of the row, so nothing puts it back over them. A look at the row alone could not tell: choosing a track already chosen writes nothing, and a setting a
--     person turned off and on again reads as the check left it.
--
--   * interview_member_start_set() makes the row again when a put-back removed it under it, so a person's setting is never written to nothing.
--
-- Expand-only: an older deployment never calls the new function, the restated one answers as before, and its checks are refused these writes by their route. Lock: CREATE POLICY on five tables and
-- the trigger on three.

SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION verify_recorded_tables() RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$ SELECT ARRAY['account_interview_settings', 'account_notices', 'account_wallpapers', 'context_rules', 'discussion_comments', 'discussion_revisions', 'discussions',
                   'interview_sessions', 'onboarding_tracks', 'work_item_corrections', 'work_item_transitions', 'work_items'] $$;

CREATE OR REPLACE FUNCTION verify_looked_at_tables() RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$ SELECT ARRAY['agent_runs', 'interview_session_holds', 'interview_turns', 'work_item_approvals'] $$;

GRANT SELECT (account_id, session_id) ON interview_session_holds, interview_turns TO verify_keeper;

-- A person's write of the row, said before it is made. The check's open records of it are settled as left changed and their copies cleared; a write the check
-- makes afterwards is recorded from the person's value on. It takes each such run's lock first, so it never interleaves with that run's put-back.
CREATE FUNCTION verify_person_keeps(p_table text, p_track text DEFAULT NULL) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  run  uuid;
  n    integer;
BEGIN
  -- The check's own request is not a person's.
  IF acct IS NULL OR COALESCE(current_setting('app.verify_run_id', true), '') <> '' THEN RETURN 0; END IF;
  IF p_table IS NULL OR p_table NOT IN ('onboarding_tracks', 'account_interview_settings') THEN
    RAISE EXCEPTION 'verify_person_keeps: not a table it speaks for' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  FOR run IN SELECT DISTINCT v.run_id FROM public.verify_changes v
              WHERE v.account_id = acct AND v.table_name = p_table AND v.settled_at IS NULL AND (p_track IS NULL OR v.row_key ->> 'track' = p_track)
              ORDER BY 1 LOOP
    PERFORM pg_advisory_xact_lock(hashtext('fx.verify_changes'), hashtext(run::text));
  END LOOP;
  UPDATE public.verify_changes v SET outcome = 'left_changed', settled_at = clock_timestamp(), old_row = NULL, new_row = NULL
   WHERE v.account_id = acct AND v.table_name = p_table AND v.settled_at IS NULL AND (p_track IS NULL OR v.row_key ->> 'track' = p_track);
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$$;
REVOKE ALL ON FUNCTION verify_person_keeps(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION verify_person_keeps(text, text) TO app_user;

GRANT CREATE ON SCHEMA public TO verify_keeper;
ALTER FUNCTION verify_person_keeps(text, text) OWNER TO verify_keeper;
REVOKE CREATE ON SCHEMA public FROM verify_keeper;

-- interview_member_start_set (1128) restated with that one change. It keeps its owner and grants; the migrator takes the owner's membership to replace it.
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT interview_settings_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO interview_settings_definer;
CREATE OR REPLACE FUNCTION interview_member_start_set(p_enabled boolean) RETURNS TABLE (previous boolean, changed boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct   uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  usr    uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
  v_role text;
  prev   boolean;
BEGIN
  IF acct IS NULL OR usr IS NULL OR pg_has_role(session_user, 'platform_ops', 'MEMBER') OR pg_has_role(session_user, 'agent_run_writer', 'MEMBER')
     OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL THEN
    RAISE EXCEPTION 'interview_member_start_set: refused for this login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT m.role INTO v_role FROM public.account_members m WHERE m.account_id = acct AND m.user_id = usr;
  IF COALESCE(v_role, '') NOT IN ('owner', 'admin') OR NOT EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = acct AND a.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'interview_member_start_set: caller is not an owner or admin of a live account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_enabled IS NULL THEN
    RAISE EXCEPTION 'interview_member_start_set: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- A check's put-back may remove the row between the two statements: the lock then finds nothing, and the row is made again.
  LOOP
    INSERT INTO public.account_interview_settings (account_id, members_may_start, updated_by) VALUES (acct, false, usr) ON CONFLICT DO NOTHING;
    SELECT s.members_may_start INTO prev FROM public.account_interview_settings s WHERE s.account_id = acct FOR UPDATE;
    EXIT WHEN FOUND;
  END LOOP;
  IF prev IS DISTINCT FROM p_enabled THEN
    UPDATE public.account_interview_settings s SET members_may_start = p_enabled, updated_by = usr, updated_at = clock_timestamp() WHERE s.account_id = acct;
    INSERT INTO public.audit_log (account_id, actor, action, payload, created_at)
    VALUES (acct, usr::text, 'interview.members_may_start_changed', jsonb_build_object('previous', prev, 'members_may_start', p_enabled), clock_timestamp());
  END IF;
  RETURN QUERY SELECT prev, prev IS DISTINCT FROM p_enabled;
END
$$;
REVOKE CREATE ON SCHEMA public FROM interview_settings_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE interview_settings_definer FROM CURRENT_USER;
  END IF;
END
$$;

-- The put-back reads and writes them, one account at a time. The policy before the guard: it takes the stronger lock.
DO $$
DECLARE
  own constant text := $q$account_id = NULLIF(current_setting('app.verify_restore_account', true), '')::uuid$q$;
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['account_interview_settings', 'interview_sessions', 'onboarding_tracks'] LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO verify_keeper', t);
    EXECUTE format('CREATE POLICY verify_keeper_all ON public.%I FOR ALL TO verify_keeper USING (%s) WITH CHECK (%s)', t, own, own);
    PERFORM public.verify_attach_guard(t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['interview_session_holds', 'interview_turns'] LOOP
    EXECUTE format('CREATE POLICY verify_keeper_select ON public.%I FOR SELECT TO verify_keeper USING (%s)', t, own);
  END LOOP;
END
$$;
