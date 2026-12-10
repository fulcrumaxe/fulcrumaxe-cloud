-- D#587 bug 57b: a merged engine update ends when the machine's own engine reports the new version.
--
-- An update at phase `restart` (merged, restarted_at NULL) was ended only by the engine session start the cloud issues (1109's engine_system_start_issue), which runs only on a runner that advertises engine_session_v1. On any other
-- machine the engine picks the merged update up at the next engine-host start, nothing in the cloud ever moved the row, and the card and the issuer (1201's engine_update_issue, the unique index engine_updates_one_live) kept it "under way"
-- for good, so a later release was never offered.
--
-- engine_update_issue (1201's body carried forward; the diff is in the PR) now first completes such a row: phase done, restarted_at the creation time of the earliest engine session of the SAME account, repo and placed runner that
-- was created after the merge (updated_at is stable from the merge until the row ends) and reports a version at or above to_version, compared as numeric parts ("0.4.10" is above "0.4.9"). The installed-version read starts at that
-- instant inclusive (>=), so the session that proved the update counts as the installed version. engine_update_definer already has SELECT/UPDATE on engine_updates and SELECT on engine_sessions in its own account (1093, 1201); no grant changes.
--
-- Numbered 1205 by the Team Lead. Re-check against main right before merging and renumber to stay above its highest.

DO $$
DECLARE
  super boolean := (SELECT rolsuper FROM pg_roles WHERE rolname = current_user);
BEGIN
  IF NOT super THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'engine_update_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on engine_update_definer; cannot ALTER FUNCTION ... OWNER TO engine_update_definer';
    END IF;
    GRANT engine_update_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
  GRANT CREATE ON SCHEMA public TO engine_update_definer;

  CREATE OR REPLACE FUNCTION public.engine_update_issue(p_id uuid, p_job uuid, p_repo uuid, p_setup uuid, p_env jsonb, p_issued_at timestamptz, p_expires_at timestamptz)
  RETURNS TABLE (o_result text, o_attempt integer)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
  AS $f$
  DECLARE
    acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
    usr  uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
    v_from text; v_sess text; v_runner uuid; v_proto integer; v_gh text; rel public.engine_releases%ROWTYPE; v_attempt integer;
    j jsonb := p_env -> 'job';
  BEGIN
    IF session_user = 'platform_ops' OR acct IS NULL OR usr IS NULL OR NOT public.account_is_active(acct) OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL
       OR NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = usr AND m.role IN ('owner', 'admin')) THEN
      RAISE EXCEPTION 'engine_update_issue: refused' USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- The key project removal and the engine session start take (projectRemoval.ts, engineSession.ts): a removal and an update of one repo never run side by side.
    PERFORM pg_advisory_xact_lock(hashtextextended('engine_session:' || acct::text || ':' || p_repo::text, 0));
    SELECT s.engine_version, pl.runner_id, rn.protocol_version, r.gh_repo_id::text INTO v_from, v_runner, v_proto, v_gh
      FROM public.project_setups s
      JOIN public.repos r ON r.account_id = s.account_id AND r.id = s.repo_id
      LEFT JOIN public.project_placements pl ON pl.account_id = s.account_id AND pl.repo_id = s.repo_id
      LEFT JOIN public.runners rn ON rn.account_id = pl.account_id AND rn.id = pl.runner_id AND rn.revoked_at IS NULL
     WHERE s.account_id = acct AND s.id = p_setup AND s.repo_id = p_repo AND s.phase = 'done';
    IF NOT FOUND THEN RETURN QUERY SELECT 'not_found', NULL::integer; RETURN; END IF;
    -- A merged update the placed machine's engine has since reported at (or above) its target version is finished, whoever restarted it; restarted_at is the first such report, so the installed-version read below starts there.
    UPDATE public.engine_updates u SET phase = 'done', restarted_at = q.first_at, updated_at = now()
      FROM (SELECT x.id, (SELECT min(es.created_at) FROM public.engine_sessions es
                           WHERE es.account_id = acct AND es.repo_id = p_repo AND es.session_kind = 'engine' AND es.runner_id = v_runner AND es.created_at > x.updated_at
                             AND string_to_array(es.engine_version, '.')::int[] >= string_to_array(x.to_version, '.')::int[]) AS first_at
              FROM public.engine_updates x WHERE x.account_id = acct AND x.repo_id = p_repo AND x.phase = 'restart' AND x.restarted_at IS NULL) q
     WHERE u.account_id = acct AND u.id = q.id AND q.first_at IS NOT NULL;
    -- The installed version is the one the machine's own engine reported (the newest engine session of this repo on the machine it is placed on, started after the last finished update's restart; the column's CHECK holds it to a dotted version); only a repo that has never reported keeps the setup's recorded value.
    SELECT es.engine_version INTO v_sess FROM public.engine_sessions es
     WHERE es.account_id = acct AND es.repo_id = p_repo AND es.session_kind = 'engine' AND es.runner_id = v_runner
       AND es.created_at >= COALESCE((SELECT u.restarted_at FROM public.engine_updates u WHERE u.account_id = acct AND u.repo_id = p_repo AND u.phase = 'done' ORDER BY u.created_at DESC, u.id DESC LIMIT 1), '-infinity'::timestamptz)
     ORDER BY es.created_at DESC, es.id DESC LIMIT 1;
    IF v_sess IS NOT NULL THEN v_from := v_sess; END IF;
    IF v_runner IS NULL OR v_proto IS NULL OR j #>> '{runner_id}' IS DISTINCT FROM v_runner::text THEN RETURN QUERY SELECT 'not_placed', NULL::integer; RETURN; END IF;
    IF EXISTS (SELECT 1 FROM public.engine_updates u WHERE u.account_id = acct AND u.repo_id = p_repo AND u.phase NOT IN ('done', 'failed')) THEN RETURN QUERY SELECT 'update_live', NULL::integer; RETURN; END IF;
    SELECT * INTO rel FROM public.engine_releases e
     WHERE e.withdrawn_at IS NULL AND e.min_runner_protocol <= v_proto AND e.version ~ '^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$'
     ORDER BY e.published_at DESC, e.id DESC LIMIT 1;
    IF NOT FOUND OR v_from IS NULL OR v_from !~ '^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$' OR string_to_array(rel.version, '.')::int[] <= string_to_array(v_from, '.')::int[] THEN RETURN QUERY SELECT 'not_behind', NULL::integer; RETURN; END IF;
    IF j #>> '{kind}' IS DISTINCT FROM 'engine_update' OR j #>> '{job_id}' IS DISTINCT FROM p_job::text OR j #>> '{setup_id}' IS DISTINCT FROM p_setup::text OR j #>> '{repo_gh_id}' IS DISTINCT FROM v_gh OR j #>> '{requires_engine}' IS DISTINCT FROM 'any' THEN
      RAISE EXCEPTION 'engine_update_issue: not an engine_update job of this setup' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF j #>> '{args,branch}' IS DISTINCT FROM 'fx/engine-update-' || rel.version OR j #>> '{args,engine,version}' IS DISTINCT FROM rel.version OR j #>> '{args,engine,commit_sha}' IS DISTINCT FROM rel.commit_sha
       OR j #>> '{args,engine,tarball_sha256}' IS DISTINCT FROM rel.tarball_sha256 OR j #>> '{args,engine,tarball_url}' IS DISTINCT FROM 'https://codeload.github.com/fulcrumaxe/fulcrumaxe/tar.gz/' || rel.commit_sha THEN
      RETURN QUERY SELECT 'setup_changed', NULL::integer; RETURN;
    END IF;
    SELECT COALESCE(max(x.attempt), 0) + 1 INTO v_attempt FROM public.machine_jobs x WHERE x.account_id = acct AND x.setup_id = p_setup;
    IF EXISTS (SELECT 1 FROM public.machine_jobs x WHERE x.account_id = acct AND x.setup_id = p_setup AND x.state IN ('issued', 'delivered')) THEN RETURN QUERY SELECT 'update_live', NULL::integer; RETURN; END IF;
    INSERT INTO public.machine_jobs (id, account_id, runner_id, repo_id, setup_id, kind, job, attempt, issued_at, expires_at) VALUES (p_job, acct, v_runner, p_repo, p_setup, 'engine_update', p_env, v_attempt, p_issued_at, p_expires_at);
    INSERT INTO public.engine_updates (id, account_id, repo_id, setup_id, from_version, to_version, attempt, created_by) VALUES (p_id, acct, p_repo, p_setup, v_from, rel.version, v_attempt, usr);
    RETURN QUERY SELECT 'ok', v_attempt;
  EXCEPTION WHEN unique_violation THEN
    RETURN QUERY SELECT 'update_live', NULL::integer;
  END;
  $f$;

  REVOKE CREATE ON SCHEMA public FROM engine_update_definer;
  IF NOT super THEN
    REVOKE engine_update_definer FROM CURRENT_USER;
  END IF;
END
$$;
