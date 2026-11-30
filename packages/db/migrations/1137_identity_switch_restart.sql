-- D#845 FU-365 (R71): switching a project's GitHub identity back to the app restarts its engine session. The runner stops the session with `token_refresh_failed` when the identity goes personal -> app (ON-19b2); the cloud now issues the
-- fresh system start that brings the engine back on the app token, once, without the person acting.
--
--   1. repo_github_identity gains restart_pending_at (NULL: nothing pending). repo_github_identity_set (1134's body) sets it, and only, on a real switch personal -> app; a switch to `personal` clears it; a repeat leaves it alone. No tenant write sets it.
--   2. engine_identity_restart_due(account, repo, runner), owned by engine_start_definer, no grant (called only by the two functions below): the flag is set, the identity is `app`, and the newest stop or start job of that repo on that runner is a stop
--      with reason `token_refresh_failed`, failed or done, issued after the flag. A person's start or stop since, a switch to personal and a repeat of the same restart all end it.
--   3. engine_identity_switch_starts_due (EXECUTE: platform_ops only): the lister of the `identity_switched` start, the twin of 1109's engine_update_starts_due.
--   4. engine_system_start_issue is restated with CREATE OR REPLACE (1109's body carried forward; the diff is in the PR): the closed cause list gains `identity_switched`, its cause is engine_identity_restart_due, and every start the issuer makes clears the flag
--      in the same transaction (a replay answers cause_gone). Every other gate (operated, plan, busy, the machine park guard of 1133) is the issuer's own and unchanged.
--   engine_start_definer gains SELECT (account_id, repo_id, identity, restart_pending_at) and UPDATE (restart_pending_at) on repo_github_identity, each behind a policy of its own, and SELECT (stop_reason) on machine_jobs.
--
-- Numbered 1137 by the Team Lead. Re-check against main right before merging and renumber to stay above its highest.

ALTER TABLE repo_github_identity
  ADD COLUMN restart_pending_at timestamptz,
  ADD CONSTRAINT repo_github_identity_restart_app CHECK (restart_pending_at IS NULL OR identity = 'app');
GRANT UPDATE (restart_pending_at) ON repo_github_identity TO repo_identity_definer;

GRANT SELECT (account_id, repo_id, identity, restart_pending_at) ON repo_github_identity TO engine_start_definer;
GRANT UPDATE (restart_pending_at) ON repo_github_identity TO engine_start_definer;
GRANT SELECT (stop_reason) ON machine_jobs TO engine_start_definer;
CREATE POLICY engine_start_definer_select ON repo_github_identity FOR SELECT TO engine_start_definer USING (true);
CREATE POLICY engine_start_definer_restart ON repo_github_identity FOR UPDATE TO engine_start_definer USING (restart_pending_at IS NOT NULL) WITH CHECK (restart_pending_at IS NULL);

-- ---- repo_identity_definer: the setter, 1134's body with the flag ---------------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'repo_identity_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on repo_identity_definer; cannot ALTER FUNCTION ... OWNER';
    END IF;
    GRANT repo_identity_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO repo_identity_definer;

CREATE OR REPLACE FUNCTION repo_github_identity_set(p_repo_id uuid, p_identity text, p_consent_user_id bigint DEFAULT NULL, p_consent_runner_id uuid DEFAULT NULL)
RETURNS TABLE (previous text, changed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct     uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  v_role   text;
  prev     text;
  prev_uid bigint;
  prev_run uuid;
  prev_rs  timestamptz;
  new_uid  bigint := CASE WHEN p_identity = 'personal' AND p_consent_user_id IS NOT NULL AND p_consent_runner_id IS NOT NULL THEN p_consent_user_id END;
  new_run  uuid   := CASE WHEN p_identity = 'personal' AND p_consent_user_id IS NOT NULL AND p_consent_runner_id IS NOT NULL THEN p_consent_runner_id END;
  new_rs   timestamptz;
BEGIN
  IF pg_has_role(session_user, 'platform_ops', 'MEMBER') OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL OR pg_has_role(session_user, 'agent_run_writer', 'MEMBER') THEN
    RAISE EXCEPTION 'repo_github_identity_set: refused for a platform or runner session' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT m.role INTO v_role FROM public.account_members m WHERE m.account_id = acct AND m.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid;
  IF acct IS NULL OR v_role IS NULL OR v_role NOT IN ('owner', 'admin') OR NOT public.account_is_active(acct) THEN
    RAISE EXCEPTION 'repo_github_identity_set: caller is not an owner or admin of an active account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_repo_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.repos rp WHERE rp.account_id = acct AND rp.id = p_repo_id) THEN
    RAISE EXCEPTION 'repo_github_identity_set: no such repo' USING ERRCODE = 'no_data_found';
  END IF;
  IF p_identity IS NULL OR p_identity NOT IN ('app', 'personal') THEN
    RAISE EXCEPTION 'repo_github_identity_set: identity must be app or personal' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO public.repo_github_identity (account_id, repo_id, identity) VALUES (acct, p_repo_id, 'app') ON CONFLICT DO NOTHING;
  SELECT i.identity, i.consent_github_user_id, i.consent_runner_id, i.restart_pending_at INTO prev, prev_uid, prev_run, prev_rs FROM public.repo_github_identity i WHERE i.account_id = acct AND i.repo_id = p_repo_id FOR UPDATE;
  -- A real switch personal -> app asks for a restart; a switch to personal ends any; a repeat of `app` keeps what was there.
  new_rs := CASE WHEN p_identity = 'personal' THEN NULL WHEN prev = 'personal' THEN clock_timestamp() ELSE prev_rs END;
  IF prev IS DISTINCT FROM p_identity OR prev_uid IS DISTINCT FROM new_uid OR prev_run IS DISTINCT FROM new_run THEN
    UPDATE public.repo_github_identity i SET identity = p_identity, consent_github_user_id = new_uid, consent_runner_id = new_run, restart_pending_at = new_rs, updated_at = clock_timestamp() WHERE i.account_id = acct AND i.repo_id = p_repo_id;
  END IF;
  RETURN QUERY SELECT prev, prev IS DISTINCT FROM p_identity;
END
$$;
REVOKE ALL ON FUNCTION repo_github_identity_set(uuid, text, bigint, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION repo_github_identity_set(uuid, text, bigint, uuid) TO app_user;

REVOKE CREATE ON SCHEMA public FROM repo_identity_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE repo_identity_definer FROM CURRENT_USER;
  END IF;
END
$$;

-- ---- engine_start_definer: the cause, its lister and the restated issuer ------------------------------------------------------------------------------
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

  -- Whether the repo's identity switch to the app is waiting for its restart: see the header. Internal: no grant, and not a SECURITY DEFINER (like 1109's engine_update_merged): it runs as the definer that calls it.
  CREATE FUNCTION public.engine_identity_restart_due(p_account uuid, p_repo uuid, p_runner uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, public, pg_temp
  AS $f$
    SELECT EXISTS (
      SELECT 1 FROM public.repo_github_identity gi
       WHERE gi.account_id = p_account AND gi.repo_id = p_repo AND gi.identity = 'app' AND gi.restart_pending_at IS NOT NULL
         AND EXISTS (SELECT 1 FROM public.machine_jobs s
                      WHERE s.account_id = p_account AND s.repo_id = p_repo AND s.runner_id = p_runner AND s.kind = 'engine_session_stop' AND s.stop_reason = 'token_refresh_failed'
                        AND s.state IN ('failed', 'done') AND s.issued_at > gi.restart_pending_at
                        AND NOT EXISTS (SELECT 1 FROM public.machine_jobs n
                                         WHERE n.account_id = p_account AND n.repo_id = p_repo AND n.runner_id = p_runner AND n.kind IN ('engine_session_start', 'engine_session_stop') AND n.issued_at > s.issued_at)));
  $f$;
  REVOKE ALL ON FUNCTION public.engine_identity_restart_due(uuid, uuid, uuid) FROM PUBLIC;
  ALTER FUNCTION public.engine_identity_restart_due(uuid, uuid, uuid) OWNER TO engine_start_definer;

  -- One row per repo whose identity switch waits for its restart, placed on a live machine and operated: the twin of 1109's lister. Plan, a start or stop already waiting and every other gate are the issuer's.
  CREATE FUNCTION public.engine_identity_switch_starts_due(p_account uuid, p_repo uuid, p_limit integer)
  RETURNS TABLE (o_account uuid, o_repo uuid, o_runner uuid, o_repo_gh_id bigint, o_owner text, o_name text, o_epoch integer, o_resume boolean)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
  AS $f$
  BEGIN
    IF session_user <> 'platform_ops' OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL OR NULLIF(current_setting('app.user_id', true), '') IS NOT NULL THEN
      RAISE EXCEPTION 'engine_identity_switch_starts_due: refused' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 OR (p_repo IS NOT NULL AND p_account IS NULL) THEN
      RAISE EXCEPTION 'engine_identity_switch_starts_due: invalid argument' USING ERRCODE = 'invalid_parameter_value';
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
     WHERE (p_account IS NULL OR pl.account_id = p_account) AND (p_repo IS NULL OR pl.repo_id = p_repo)
       AND public.engine_identity_restart_due(pl.account_id, pl.repo_id, pl.runner_id)
       AND public.engine_repo_operated(pl.account_id, pl.repo_id) AND st.operate_epoch >= 1
     ORDER BY pl.account_id, pl.repo_id
     LIMIT p_limit;
  END;
  $f$;
  REVOKE ALL ON FUNCTION public.engine_identity_switch_starts_due(uuid, uuid, integer) FROM PUBLIC;
  ALTER FUNCTION public.engine_identity_switch_starts_due(uuid, uuid, integer) OWNER TO engine_start_definer;
  GRANT EXECUTE ON FUNCTION public.engine_identity_switch_starts_due(uuid, uuid, integer) TO platform_ops;

  -- engine_system_start_issue: 1109's body with the cause `identity_switched` (the closed list, its cause test and the flag's consumption).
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
