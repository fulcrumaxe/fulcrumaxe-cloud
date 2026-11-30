-- D#845 FU-368: the system start takes the per-account engine count lock.
--
-- engine_system_start_issue (the one issuer of every system start; its coverage check is engine_start_covered) now takes the account's `engine_quantity:<account>` advisory lock, the key `lockEngineQuantity` takes (packages/core/src/onboarding/liveEngines.ts), straight after the
-- engine_session and engine_bridge locks and before it reads the placement or the plan: the global order is engine_session, engine_bridge, engine_quantity, the placement row, runner_repos, runner_register. A quantity change or a placement that holds the key makes the start wait
-- for it and then see the committed quantity and count, so a start can no longer go out on a plan that a drop has just made too small. 1137's body is carried forward; the only change is the one PERFORM line and this header (the diff is in the PR).
--
-- Numbered 1138 by the Team Lead. Re-check against main right before merging and renumber to stay above its highest.

DO $$
DECLARE
  super boolean := (SELECT rolsuper FROM pg_roles WHERE rolname = current_user);
BEGIN
  IF NOT super THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'engine_start_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on engine_start_definer; cannot ALTER FUNCTION ... OWNER TO engine_start_definer';
    END IF;
    GRANT engine_start_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
  GRANT CREATE ON SCHEMA public TO engine_start_definer;

  -- engine_system_start_issue: 1137's body with the engine count lock.
  CREATE OR REPLACE FUNCTION public.engine_system_start_issue(p_id uuid, p_account uuid, p_repo uuid, p_cause text, p_job jsonb, p_issued_at timestamptz, p_expires_at timestamptz)
  RETURNS text
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
  AS $f$
  DECLARE
    v_runner uuid;
    v_gh     bigint;
    v_epoch  integer;
    v_resume boolean;
  BEGIN
    IF session_user <> 'platform_ops' OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL OR NULLIF(current_setting('app.user_id', true), '') IS NOT NULL THEN
      RAISE EXCEPTION 'engine_system_start_issue: refused' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_id IS NULL OR p_account IS NULL OR p_repo IS NULL OR p_cause IS NULL OR p_cause <> ALL (ARRAY['first_start', 'operate_on', 'engine_update', 'identity_switched']) OR p_job IS NULL OR jsonb_typeof(p_job) <> 'object' OR jsonb_typeof(p_job -> 'job') IS DISTINCT FROM 'object'
       OR p_issued_at IS NULL OR p_expires_at IS NULL THEN
      RAISE EXCEPTION 'engine_system_start_issue: invalid argument' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    -- The repo's session lock (the key the person issuers take), then the account's bridge lock, shared (the key every writer of the switches and ticks takes exclusively): a person's start, an off and this start never interleave.
    PERFORM pg_advisory_xact_lock(hashtextextended('engine_session:' || p_account::text || ':' || p_repo::text, 0));
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('engine_bridge:' || p_account::text, 0));
    -- Then the account's engine count lock (the key lockEngineQuantity takes, in the global order: after the two above, before the placement row), so the coverage check below counts under the same serialization as a placement or a quantity change.
    PERFORM pg_advisory_xact_lock(hashtextextended('engine_quantity:' || p_account::text, 0));
    SELECT pl.runner_id, rp.gh_repo_id INTO v_runner, v_gh
      FROM public.project_placements pl
      JOIN public.accounts ac ON ac.id = pl.account_id AND ac.deleted_at IS NULL
      JOIN public.runners rn ON rn.account_id = pl.account_id AND rn.id = pl.runner_id AND rn.revoked_at IS NULL
      JOIN public.repos rp ON rp.account_id = pl.account_id AND rp.id = pl.repo_id
     WHERE pl.account_id = p_account AND pl.repo_id = p_repo;
    IF NOT FOUND THEN RETURN 'not_placed'; END IF;
    v_resume := EXISTS (SELECT 1 FROM public.runner_sandboxes s WHERE s.account_id = p_account AND s.runner_id = v_runner AND s.name = 'fx-engine-' || v_gh::text)
                OR EXISTS (SELECT 1 FROM public.machine_jobs j WHERE j.account_id = p_account AND j.repo_id = p_repo AND j.runner_id = v_runner AND j.kind = 'engine_session_start' AND j.state = 'done');
    IF (p_job #>> '{job,kind}') IS DISTINCT FROM 'engine_session_start'
       OR (p_job #>> '{job,job_id}') IS DISTINCT FROM p_id::text
       OR (p_job #>> '{job,runner_id}') IS DISTINCT FROM v_runner::text
       OR (p_job #>> '{job,repo_gh_id}') IS DISTINCT FROM v_gh::text
       OR (p_job #>> '{job,setup_id}') IS NOT NULL
       OR jsonb_typeof(p_job #> '{job,repo_gh_id}') IS DISTINCT FROM 'number' OR jsonb_typeof(p_job #> '{job,args,at_sha}') IS DISTINCT FROM 'string'
       OR jsonb_typeof(p_job #> '{job,args,resume}') IS DISTINCT FROM 'boolean' OR jsonb_typeof(p_job #> '{job,args,operate_epoch}') IS DISTINCT FROM 'number'
       OR COALESCE((p_job #>> '{job,args,at_sha}') !~ '^[0-9a-f]{40}$', true)
       OR (p_job #>> '{job,args,resume}') IS DISTINCT FROM v_resume::text
       OR COALESCE((p_job #>> '{job,args,operate_epoch}') !~ '^[1-9][0-9]{0,8}$', true) THEN
      RAISE EXCEPTION 'engine_system_start_issue: the signed job does not say what was asked' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT COALESCE((SELECT st.operate_epoch FROM public.engine_bridge_settings st WHERE st.account_id = p_account), 0) INTO v_epoch;
    IF (p_job #>> '{job,args,operate_epoch}') IS DISTINCT FROM v_epoch::text THEN RETURN 'epoch_moved'; END IF;
    -- The cause first: a replay finds it consumed and answers cause_gone, whatever the issued start now makes of the other gates. `first_start`'s cause is the finished install's `start_pending`; `operate_on`'s is the queue row of this repo at the current epoch, which must be `running`
    -- (claimed by the drain, not yet consumed).
    IF NOT public.engine_repo_operated(p_account, p_repo)
       OR (p_cause = 'first_start' AND NOT EXISTS (SELECT 1 FROM public.project_setups ps WHERE ps.account_id = p_account AND ps.repo_id = p_repo AND ps.phase = 'done' AND ps.start_pending))
       OR (p_cause = 'operate_on' AND NOT EXISTS (SELECT 1 FROM public.engine_operate_queue q WHERE q.account_id = p_account AND q.repo_id = p_repo AND q.operate_epoch = v_epoch AND q.action = 'start' AND q.state = 'running'))
       OR (p_cause = 'engine_update' AND NOT EXISTS (SELECT 1 FROM public.engine_updates u WHERE u.account_id = p_account AND u.repo_id = p_repo AND u.phase = 'restart' AND u.restarted_at IS NULL))
       OR (p_cause = 'identity_switched' AND NOT public.engine_identity_restart_due(p_account, p_repo, v_runner)) THEN
      RETURN 'cause_gone';
    END IF;
    -- A session this row's own cause already brought up (a first start or a person's start, issued after the row was queued, delivered or finished, and not stopped since) ends the row without a second start.
    IF p_cause = 'operate_on' AND EXISTS (
         SELECT 1 FROM public.engine_operate_queue q JOIN public.machine_jobs j ON j.account_id = q.account_id AND j.repo_id = q.repo_id AND j.runner_id = v_runner AND j.kind = 'engine_session_start' AND j.state IN ('delivered', 'done') AND j.issued_at > q.enqueued_at
          WHERE q.account_id = p_account AND q.repo_id = p_repo AND q.operate_epoch = v_epoch AND q.action = 'start' AND q.state = 'running'
            AND NOT EXISTS (SELECT 1 FROM public.machine_jobs sj WHERE sj.account_id = j.account_id AND sj.repo_id = j.repo_id AND sj.runner_id = j.runner_id AND sj.kind = 'engine_session_stop' AND sj.state IN ('issued', 'delivered', 'done') AND sj.issued_at > j.issued_at)) THEN
      UPDATE public.engine_operate_queue SET state = 'done' WHERE account_id = p_account AND repo_id = p_repo AND operate_epoch = v_epoch AND action = 'start' AND state = 'running';
      RETURN 'cause_gone';
    END IF;
    IF public.engine_plan_ended(p_account) OR NOT public.engine_start_covered(p_account, p_repo) THEN RETURN 'plan'; END IF;
    IF EXISTS (SELECT 1 FROM public.machine_jobs j WHERE j.account_id = p_account AND j.repo_id = p_repo AND j.kind IN ('engine_session_start', 'engine_session_stop') AND j.state IN ('issued', 'delivered')) THEN RETURN 'busy'; END IF;
    -- The start that follows covers both causes: a finished install's `start_pending` is cleared whichever cause asked, so one start is not followed by a second for the same session.
    UPDATE public.project_setups SET start_pending = false WHERE account_id = p_account AND repo_id = p_repo AND phase = 'done' AND start_pending;
    IF p_cause = 'operate_on' THEN
      UPDATE public.engine_operate_queue SET state = 'done' WHERE account_id = p_account AND repo_id = p_repo AND operate_epoch = v_epoch AND action = 'start' AND state = 'running';
    END IF;
    -- Any start the issuer makes ends a pending restart of the identity switch (one start serves it, never a second).
    UPDATE public.repo_github_identity SET restart_pending_at = NULL WHERE account_id = p_account AND repo_id = p_repo AND restart_pending_at IS NOT NULL;
    IF p_cause = 'engine_update' THEN
      UPDATE public.engine_updates SET phase = 'done', restarted_at = now(), updated_at = now() WHERE account_id = p_account AND repo_id = p_repo AND phase = 'restart' AND restarted_at IS NULL;
    END IF;
    INSERT INTO public.machine_jobs (id, account_id, runner_id, repo_id, setup_id, kind, job, attempt, issued_at, expires_at)
    VALUES (p_id, p_account, v_runner, p_repo, NULL, 'engine_session_start', p_job, 1, p_issued_at, p_expires_at);
    INSERT INTO public.audit_log (account_id, actor, action, payload)
    VALUES (p_account, session_user, 'engine_session.started', jsonb_build_object('repo_id', p_repo, 'job_id', p_id, 'cause', p_cause, 'resume', v_resume, 'at_sha', p_job #>> '{job,args,at_sha}', 'operate_epoch', v_epoch));
    RETURN 'issued';
  END;
  $f$;

  REVOKE CREATE ON SCHEMA public FROM engine_start_definer;
  IF NOT super THEN
    REVOKE engine_start_definer FROM CURRENT_USER;
  END IF;
END
$$;
