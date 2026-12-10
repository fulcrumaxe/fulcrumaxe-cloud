-- D#587 bug 16 item 3(a): an engine system start that expired undelivered is issued again while its cause still holds, at most three times.
--
-- Today every cause is consumed in the transaction that signs the start (the install's `start_pending`, the queue row, the update's restart phase, the identity flag), so a start whose job expired because the machine never claimed it left nothing for
-- any lister to find: the engine never started. A start job that ended `expired` with no delivery (delivered_at NULL, failure_code job_expired or unset) is the evidence; this migration reads it, it does not touch the expiry sweeper and it does not restore any cause row.
--   1. engine_start_expired_run(account, repo) (internal, no grant, not a SECURITY DEFINER, like 1137's engine_identity_restart_due): says whether the repo's NEWEST start-or-stop job is an expired undelivered start, and how many consecutive such starts end there
--      (no start that was delivered, done or failed lies between them): o_attempt, and o_open = o_attempt <= 3, the re-issue budget. engine_start_reissue_cause(account, job) reads the cause of a system start from its `engine_session.started` audit row, for the four causes of engine_system_start_issue.
--   2. engine_start_reissues_due (EXECUTE: platform_ops only): the lister of the re-issues of one of those four causes. The repo is placed on the expired job's machine, operated, covered, with operate_epoch >= 1, and its expired start carried the asked cause. The same gates the other listers use, nothing else.
--   3. engine_system_start_issue is restated with CREATE OR REPLACE (1138's body carried forward; the diff is in the PR): when the cause's own test no longer holds, a repo whose newest start is an expired undelivered one of the same cause, with budget left, is started again and the issuer
--      answers `engine_start_reissued` instead of `issued`; the audit row of the start gets `reissue_of` (the expired job) and `attempt`. Every other gate is unchanged. With the budget spent the answer stays `cause_gone` and the expired start is the last word.
--   4. state_carry_start_issue (1140's body carried forward) and state_carry_starts_due (1124's) get the same bound: a carry whose start expired undelivered is listed and started again until three consecutive expired starts of its machine since the seal; the third re-issue's expiry ends it
--      (the issuer answers `cause_gone`, the lister drops the carry). Before this the carry was listed again for ever.
-- engine_start_definer gains SELECT (delivered_at, failure_code) on machine_jobs and SELECT (account_id, actor, action, payload, created_at) on audit_log, the latter behind a policy that holds only for the `engine_session.started` rows written by the platform_ops system issuer (actor = 'platform_ops'; app_user can write that action through audit_write, with an actor that is its own user id, so a payload it builds is never read as a cause).
--
-- Numbered 1202 by the Team Lead. Re-check against main right before merging and renumber to stay above its highest.

GRANT SELECT (delivered_at, failure_code) ON machine_jobs TO engine_start_definer;
GRANT SELECT (account_id, actor, action, payload, created_at) ON audit_log TO engine_start_definer;
CREATE POLICY engine_start_definer_started_select ON audit_log FOR SELECT TO engine_start_definer USING (action = 'engine_session.started' AND actor = 'platform_ops');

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

  -- The repo's newest start-or-stop job, when it is a start that expired without the machine ever claiming it, and the run of such starts it ends. Internal: no grant, and not a SECURITY DEFINER: it runs as the definer that calls it.
  CREATE FUNCTION public.engine_start_expired_run(p_account uuid, p_repo uuid)
  RETURNS TABLE (o_job uuid, o_runner uuid, o_issued_at timestamptz, o_attempt integer, o_open boolean)
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, public, pg_temp
  AS $f$
    SELECT j.id, j.runner_id, j.issued_at, n.c, n.c <= 3
      FROM (SELECT x.id, x.runner_id, x.issued_at, x.kind, x.state, x.delivered_at, x.failure_code FROM public.machine_jobs x
             WHERE x.account_id = p_account AND x.repo_id = p_repo AND x.kind IN ('engine_session_start', 'engine_session_stop')
             ORDER BY x.issued_at DESC, x.id DESC LIMIT 1) j
      CROSS JOIN LATERAL (
        SELECT count(*)::integer AS c FROM public.machine_jobs e
         WHERE e.account_id = p_account AND e.repo_id = p_repo AND e.kind = 'engine_session_start' AND e.state = 'expired' AND e.delivered_at IS NULL AND (e.failure_code IS NULL OR e.failure_code = 'job_expired')
           AND e.issued_at > COALESCE((SELECT max(b.issued_at) FROM public.machine_jobs b
                                        WHERE b.account_id = p_account AND b.repo_id = p_repo AND b.kind = 'engine_session_start'
                                          AND NOT (b.state IN ('expired', 'superseded') AND b.delivered_at IS NULL)), '-infinity'::timestamptz)) n
     WHERE j.kind = 'engine_session_start' AND j.state = 'expired' AND j.delivered_at IS NULL AND (j.failure_code IS NULL OR j.failure_code = 'job_expired');
  $f$;
  REVOKE ALL ON FUNCTION public.engine_start_expired_run(uuid, uuid) FROM PUBLIC;
  ALTER FUNCTION public.engine_start_expired_run(uuid, uuid) OWNER TO engine_start_definer;

  -- The cause a system start was issued for, from its audit row; NULL for a start that was not a system start (a person's) or whose cause is not one of the four.
  CREATE FUNCTION public.engine_start_reissue_cause(p_account uuid, p_job uuid)
  RETURNS text
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, public, pg_temp
  AS $f$
    SELECT a.payload ->> 'cause' FROM public.audit_log a
     WHERE a.account_id = p_account AND a.action = 'engine_session.started' AND a.actor = 'platform_ops' AND a.payload ->> 'job_id' = p_job::text
       AND a.payload ->> 'cause' IN ('first_start', 'operate_on', 'engine_update', 'identity_switched')
     ORDER BY a.created_at DESC LIMIT 1;
  $f$;
  REVOKE ALL ON FUNCTION public.engine_start_reissue_cause(uuid, uuid) FROM PUBLIC;
  ALTER FUNCTION public.engine_start_reissue_cause(uuid, uuid) OWNER TO engine_start_definer;

  -- One row per repo whose newest start expired undelivered for the asked cause, with budget left, placed on that job's machine, operated and covered. Plan, a start or stop already waiting and every other gate are the issuer's.
  CREATE FUNCTION public.engine_start_reissues_due(p_account uuid, p_repo uuid, p_cause text, p_limit integer)
  RETURNS TABLE (o_account uuid, o_repo uuid, o_runner uuid, o_repo_gh_id bigint, o_owner text, o_name text, o_epoch integer, o_resume boolean)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
  AS $f$
  BEGIN
    IF session_user <> 'platform_ops' OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL OR NULLIF(current_setting('app.user_id', true), '') IS NOT NULL THEN
      RAISE EXCEPTION 'engine_start_reissues_due: refused' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 OR (p_repo IS NOT NULL AND p_account IS NULL)
       OR p_cause IS NULL OR p_cause <> ALL (ARRAY['first_start', 'operate_on', 'engine_update', 'identity_switched']) THEN
      RAISE EXCEPTION 'engine_start_reissues_due: invalid argument' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    RETURN QUERY
    SELECT pl.account_id, pl.repo_id, pl.runner_id, rp.gh_repo_id, rp.gh_owner, rp.gh_name, st.operate_epoch,
           (EXISTS (SELECT 1 FROM public.runner_sandboxes s WHERE s.account_id = pl.account_id AND s.runner_id = pl.runner_id AND s.name = 'fx-engine-' || rp.gh_repo_id::text)
            OR EXISTS (SELECT 1 FROM public.machine_jobs j WHERE j.account_id = pl.account_id AND j.repo_id = pl.repo_id AND j.runner_id = pl.runner_id AND j.kind = 'engine_session_start' AND j.state = 'done'))
      FROM public.project_placements pl
      JOIN public.accounts ac ON ac.id = pl.account_id AND ac.deleted_at IS NULL
      JOIN public.runners rn ON rn.account_id = pl.account_id AND rn.id = pl.runner_id AND rn.revoked_at IS NULL
      JOIN public.repos rp ON rp.account_id = pl.account_id AND rp.id = pl.repo_id
      JOIN public.engine_bridge_settings st ON st.account_id = pl.account_id
      CROSS JOIN LATERAL public.engine_start_expired_run(pl.account_id, pl.repo_id) er
     WHERE (p_account IS NULL OR pl.account_id = p_account) AND (p_repo IS NULL OR pl.repo_id = p_repo)
       AND er.o_open AND er.o_runner = pl.runner_id AND public.engine_start_reissue_cause(pl.account_id, er.o_job) = p_cause
       AND public.engine_repo_operated(pl.account_id, pl.repo_id) AND st.operate_epoch >= 1 AND public.engine_start_covered(pl.account_id, pl.repo_id)
     ORDER BY pl.account_id, pl.repo_id
     LIMIT p_limit;
  END;
  $f$;
  REVOKE ALL ON FUNCTION public.engine_start_reissues_due(uuid, uuid, text, integer) FROM PUBLIC;
  ALTER FUNCTION public.engine_start_reissues_due(uuid, uuid, text, integer) OWNER TO engine_start_definer;
  GRANT EXECUTE ON FUNCTION public.engine_start_reissues_due(uuid, uuid, text, integer) TO platform_ops;

  -- 1124's lister, with one more guard: a carry whose expired undelivered starts used up the re-issue budget is no longer listed. One row per sealed carry that may be started now. o_resume is always false: the team's memory is the carry's, never the machine's own.
  CREATE OR REPLACE FUNCTION public.state_carry_starts_due(p_account uuid, p_repo uuid, p_limit integer)
  RETURNS TABLE (o_account uuid, o_repo uuid, o_runner uuid, o_repo_gh_id bigint, o_owner text, o_name text, o_epoch integer, o_resume boolean, o_carry uuid, o_bytes integer, o_chunks integer, o_sha256 text)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
  AS $f$
  BEGIN
    IF session_user <> 'platform_ops' OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL OR NULLIF(current_setting('app.user_id', true), '') IS NOT NULL THEN
      RAISE EXCEPTION 'state_carry_starts_due: refused' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 OR (p_repo IS NOT NULL AND p_account IS NULL) THEN
      RAISE EXCEPTION 'state_carry_starts_due: invalid argument' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    RETURN QUERY
    SELECT c.account_id, c.repo_id, c.to_runner_id, rp.gh_repo_id, rp.gh_owner, rp.gh_name, st.operate_epoch, false, c.id, c.bytes, c.chunks, c.sha256
      FROM public.state_carries c
      JOIN public.project_placements pl ON pl.account_id = c.account_id AND pl.repo_id = c.repo_id AND pl.runner_id = c.to_runner_id
      JOIN public.accounts ac ON ac.id = c.account_id AND ac.deleted_at IS NULL
      JOIN public.runners rn ON rn.account_id = c.account_id AND rn.id = c.to_runner_id AND rn.revoked_at IS NULL
      JOIN public.repos rp ON rp.account_id = c.account_id AND rp.id = c.repo_id
      JOIN public.engine_bridge_settings st ON st.account_id = c.account_id
     WHERE (p_account IS NULL OR c.account_id = p_account) AND (p_repo IS NULL OR c.repo_id = p_repo)
       AND c.closed_at IS NULL AND c.sealed_at IS NOT NULL AND c.failure_code IS NULL
       AND public.engine_repo_operated(c.account_id, c.repo_id) AND st.operate_epoch >= 1 AND public.engine_start_covered(c.account_id, c.repo_id)
       AND NOT EXISTS (SELECT 1 FROM public.machine_jobs j WHERE j.account_id = c.account_id AND j.repo_id = c.repo_id AND j.kind IN ('engine_session_start', 'engine_session_stop') AND j.state IN ('issued', 'delivered'))
       AND NOT EXISTS (SELECT 1 FROM public.machine_jobs j WHERE j.account_id = c.account_id AND j.repo_id = c.repo_id AND j.runner_id = c.to_runner_id AND j.kind = 'engine_session_start' AND j.state = 'done' AND j.issued_at >= c.sealed_at)
       AND NOT EXISTS (SELECT 1 FROM public.engine_start_expired_run(c.account_id, c.repo_id) er WHERE er.o_runner = c.to_runner_id AND er.o_issued_at >= c.sealed_at AND NOT er.o_open)
     ORDER BY c.account_id, c.repo_id
     LIMIT p_limit;
  END;
  $f$;

  -- engine_system_start_issue: 1138's body with the re-issue of an expired undelivered start (the diff is in the PR).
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
    v_live   boolean;
    v_reissue boolean := false;
    v_re     record;
    v_re_job uuid;
    v_re_attempt integer;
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
    IF NOT public.engine_repo_operated(p_account, p_repo) THEN RETURN 'cause_gone'; END IF;
    v_live := (p_cause = 'first_start' AND EXISTS (SELECT 1 FROM public.project_setups ps WHERE ps.account_id = p_account AND ps.repo_id = p_repo AND ps.phase = 'done' AND ps.start_pending))
       OR (p_cause = 'operate_on' AND EXISTS (SELECT 1 FROM public.engine_operate_queue q WHERE q.account_id = p_account AND q.repo_id = p_repo AND q.operate_epoch = v_epoch AND q.action = 'start' AND q.state = 'running'))
       OR (p_cause = 'engine_update' AND EXISTS (SELECT 1 FROM public.engine_updates u WHERE u.account_id = p_account AND u.repo_id = p_repo AND u.phase = 'restart' AND u.restarted_at IS NULL))
       OR (p_cause = 'identity_switched' AND public.engine_identity_restart_due(p_account, p_repo, v_runner));
    -- A cause that was consumed by a start the machine never claimed (it expired undelivered) still holds when the repo's newest start or stop job is that expired start, it carried this same cause and the re-issue budget (3) is not spent.
    -- The cause row is not restored; the re-issue carries the original cause, read from the expired job's audit row.
    IF NOT v_live THEN
      SELECT * INTO v_re FROM public.engine_start_expired_run(p_account, p_repo);
      IF NOT FOUND OR NOT v_re.o_open OR v_re.o_runner <> v_runner OR public.engine_start_reissue_cause(p_account, v_re.o_job) IS DISTINCT FROM p_cause THEN
        RETURN 'cause_gone';
      END IF;
      v_reissue := true;
      v_re_job := v_re.o_job;
      v_re_attempt := v_re.o_attempt;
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
    VALUES (p_account, session_user, 'engine_session.started', jsonb_build_object('repo_id', p_repo, 'job_id', p_id, 'cause', p_cause, 'resume', v_resume, 'at_sha', p_job #>> '{job,args,at_sha}', 'operate_epoch', v_epoch)
      || CASE WHEN v_reissue THEN jsonb_build_object('reissue_of', v_re_job, 'attempt', v_re_attempt, 'outcome', 'engine_start_reissued') ELSE '{}'::jsonb END);
    RETURN CASE WHEN v_reissue THEN 'engine_start_reissued' ELSE 'issued' END;
  END;
  $f$;

  CREATE OR REPLACE FUNCTION public.state_carry_start_issue(p_id uuid, p_account uuid, p_repo uuid, p_carry uuid, p_job jsonb, p_issued_at timestamptz, p_expires_at timestamptz)
  RETURNS text
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
  AS $f$
  DECLARE
    c        record;
    v_runner uuid;
    v_gh     bigint;
    v_epoch  integer;
    v_reissue boolean := false;
    v_re     record;
    v_re_job uuid;
    v_re_attempt integer;
  BEGIN
    IF session_user <> 'platform_ops' OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL OR NULLIF(current_setting('app.user_id', true), '') IS NOT NULL THEN
      RAISE EXCEPTION 'state_carry_start_issue: refused' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_id IS NULL OR p_account IS NULL OR p_repo IS NULL OR p_carry IS NULL OR p_job IS NULL OR jsonb_typeof(p_job) <> 'object' OR jsonb_typeof(p_job -> 'job') IS DISTINCT FROM 'object'
       OR p_issued_at IS NULL OR p_expires_at IS NULL THEN
      RAISE EXCEPTION 'state_carry_start_issue: invalid argument' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('engine_session:' || p_account::text || ':' || p_repo::text, 0));
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('engine_bridge:' || p_account::text, 0));
    -- Then the account's engine count lock (the key lockEngineQuantity takes, in the global order: after the two above, before the carry and the placement row), so the coverage check below counts under the same serialization as a placement or a quantity change.
    PERFORM pg_advisory_xact_lock(hashtextextended('engine_quantity:' || p_account::text, 0));
    -- The carry is named by the account AND the repo the start is for: a carry of another repo is not found.
    SELECT x.id, x.account_id, x.to_runner_id, x.sealed_at, x.failure_code, x.bytes, x.chunks, x.sha256 INTO c FROM public.state_carries x WHERE x.id = p_carry AND x.account_id = p_account AND x.repo_id = p_repo AND x.closed_at IS NULL FOR UPDATE;
    IF NOT FOUND OR c.sealed_at IS NULL OR c.failure_code IS NOT NULL THEN RETURN 'carry_gone'; END IF;
    SELECT pl.runner_id, rp.gh_repo_id INTO v_runner, v_gh
      FROM public.project_placements pl
      JOIN public.accounts ac ON ac.id = pl.account_id AND ac.deleted_at IS NULL
      JOIN public.runners rn ON rn.account_id = pl.account_id AND rn.id = pl.runner_id AND rn.revoked_at IS NULL
      JOIN public.repos rp ON rp.account_id = pl.account_id AND rp.id = pl.repo_id
     WHERE pl.account_id = p_account AND pl.repo_id = p_repo;
    IF NOT FOUND OR v_runner <> c.to_runner_id THEN RETURN 'not_placed'; END IF;
    IF (p_job #>> '{job,kind}') IS DISTINCT FROM 'engine_session_start'
       OR (p_job #>> '{job,job_id}') IS DISTINCT FROM p_id::text
       OR (p_job #>> '{job,runner_id}') IS DISTINCT FROM c.to_runner_id::text
       OR jsonb_typeof(p_job #> '{job,repo_gh_id}') IS DISTINCT FROM 'number' OR (p_job #>> '{job,repo_gh_id}') IS DISTINCT FROM v_gh::text
       OR (p_job #>> '{job,setup_id}') IS NOT NULL
       OR jsonb_typeof(p_job #> '{job,args}') IS DISTINCT FROM 'object' OR ((p_job #> '{job,args}') - 'at_sha' - 'resume' - 'operate_epoch' - 'carry' - 'engine_version') <> '{}'::jsonb
       OR jsonb_typeof(p_job #> '{job,args,at_sha}') IS DISTINCT FROM 'string' OR COALESCE((p_job #>> '{job,args,at_sha}') !~ '^[0-9a-f]{40}$', true)
       OR (p_job #> '{job,args,resume}') IS DISTINCT FROM 'false'::jsonb
       OR ((p_job #> '{job,args}') ? 'engine_version' AND (jsonb_typeof(p_job #> '{job,args,engine_version}') IS DISTINCT FROM 'string' OR (p_job #>> '{job,args,engine_version}') !~ '^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$'))
       OR jsonb_typeof(p_job #> '{job,args,operate_epoch}') IS DISTINCT FROM 'number' OR COALESCE((p_job #>> '{job,args,operate_epoch}') !~ '^[1-9][0-9]{0,8}$', true)
       OR jsonb_typeof(p_job #> '{job,args,carry}') IS DISTINCT FROM 'object' OR ((p_job #> '{job,args,carry}') - 'id' - 'bytes' - 'chunks' - 'sha256') <> '{}'::jsonb
       OR jsonb_typeof(p_job #> '{job,args,carry,id}') IS DISTINCT FROM 'string' OR (p_job #>> '{job,args,carry,id}') IS DISTINCT FROM c.id::text
       OR jsonb_typeof(p_job #> '{job,args,carry,bytes}') IS DISTINCT FROM 'number' OR (p_job #>> '{job,args,carry,bytes}') IS DISTINCT FROM c.bytes::text
       OR jsonb_typeof(p_job #> '{job,args,carry,chunks}') IS DISTINCT FROM 'number' OR (p_job #>> '{job,args,carry,chunks}') IS DISTINCT FROM c.chunks::text
       OR jsonb_typeof(p_job #> '{job,args,carry,sha256}') IS DISTINCT FROM 'string' OR (p_job #>> '{job,args,carry,sha256}') IS DISTINCT FROM c.sha256 THEN
      RAISE EXCEPTION 'state_carry_start_issue: the signed job does not say what was asked' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT COALESCE((SELECT st.operate_epoch FROM public.engine_bridge_settings st WHERE st.account_id = p_account), 0) INTO v_epoch;
    IF (p_job #>> '{job,args,operate_epoch}') IS DISTINCT FROM v_epoch::text THEN RETURN 'epoch_moved'; END IF;
    IF NOT public.engine_repo_operated(p_account, p_repo) THEN RETURN 'cause_gone'; END IF;
    IF public.engine_plan_ended(p_account) OR NOT public.engine_start_covered(p_account, p_repo) THEN RETURN 'plan'; END IF;
    IF EXISTS (SELECT 1 FROM public.machine_jobs j WHERE j.account_id = p_account AND j.repo_id = p_repo AND j.kind IN ('engine_session_start', 'engine_session_stop') AND j.state IN ('issued', 'delivered'))
       OR EXISTS (SELECT 1 FROM public.machine_jobs j WHERE j.account_id = p_account AND j.repo_id = p_repo AND j.runner_id = c.to_runner_id AND j.kind = 'engine_session_start' AND j.state = 'done' AND j.issued_at >= c.sealed_at) THEN
      RETURN 'busy';
    END IF;
    IF (SELECT count(*) FROM public.machine_jobs j WHERE j.account_id = p_account AND j.repo_id = p_repo AND j.runner_id = c.to_runner_id AND j.kind = 'engine_session_start' AND j.state = 'failed' AND j.issued_at >= c.sealed_at) >= 3 THEN
      UPDATE public.state_carries SET failure_code = 'import_failed' WHERE id = c.id AND account_id = c.account_id;
      DELETE FROM public.state_carry_chunks WHERE account_id = c.account_id AND carry_id = c.id;
      RETURN 'import_failed';
    END IF;
    -- A carry whose start expired undelivered is started again, at most 3 times: consecutive expired-undelivered starts of this machine since the seal that no delivered, done or failed start separates. After that the expired start stays the final word.
    SELECT * INTO v_re FROM public.engine_start_expired_run(p_account, p_repo);
    IF FOUND AND v_re.o_runner = c.to_runner_id AND v_re.o_issued_at >= c.sealed_at THEN
      IF NOT v_re.o_open THEN RETURN 'cause_gone'; END IF;
      v_reissue := true;
      v_re_job := v_re.o_job;
      v_re_attempt := v_re.o_attempt;
    END IF;
    INSERT INTO public.machine_jobs (id, account_id, runner_id, repo_id, setup_id, kind, job, attempt, issued_at, expires_at)
    VALUES (p_id, p_account, c.to_runner_id, p_repo, NULL, 'engine_session_start', p_job, 1, p_issued_at, p_expires_at);
    INSERT INTO public.audit_log (account_id, actor, action, payload)
    VALUES (p_account, session_user, 'engine_session.started', jsonb_build_object('repo_id', p_repo, 'job_id', p_id, 'cause', 'move_carry', 'resume', false, 'at_sha', p_job #>> '{job,args,at_sha}', 'operate_epoch', v_epoch)
      || CASE WHEN v_reissue THEN jsonb_build_object('reissue_of', v_re_job, 'attempt', v_re_attempt, 'outcome', 'engine_start_reissued') ELSE '{}'::jsonb END);
    RETURN CASE WHEN v_reissue THEN 'engine_start_reissued' ELSE 'issued' END;
  END;
  $f$;

  REVOKE CREATE ON SCHEMA public FROM engine_start_definer;
  IF NOT super THEN
    REVOKE engine_start_definer FROM CURRENT_USER;
  END IF;
END
$$;
