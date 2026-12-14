-- D#587 bug 102: a halted repo's engine is never started, by any path.
--
-- Before this, only the person's Start route read the halt marker. The system issuers (the first start after an install, operate on, the restart after a merged engine update, an identity switch, the re-issue of an
-- expired start, and the carry start after a move's seal) and the move route signed an `engine_session_start` for a halted repo, so a halt the halt route had just stopped could come back on its own.
--   1. engine_start_halted(account, repo) (internal, no grant, not a SECURITY DEFINER, like 1202's engine_start_expired_run): whether the repo's halt marker is set. A plain read, never FOR SHARE.
--   2. engine_halt_start_guard, a BEFORE INSERT trigger on machine_jobs (1133's machine_park_start_guard shape): an `engine_session_start` for a halted repo raises HX409 `engine_halted` (the code the 1031 halt
--      triggers raise). The gate of record: it covers every issuer, today's and any later one. The person issuers (Start, Move) refuse earlier, with their own 409, under the halt's lock.
--   3. engine_system_start_issue and state_carry_start_issue (1202's bodies carried forward; the diff is in the PR) answer `halted` right after their locks, before any cause is consumed, so the cause is still
--      there once a person clears the halt. The read is plain: those definers take the repo's `engine_session:` lock first, and the halt route holds the marker FOR UPDATE while it waits for that same lock (it now
--      takes it after setting the marker on every halt), so a share lock here would deadlock, and a plain read under that lock cannot miss a committed halt.
--   4. The listers engine_system_starts_due (1100), engine_update_starts_due (1109), engine_identity_switch_starts_due (1137), engine_start_reissues_due and state_carry_starts_due (1202) skip a halted repo, so the
--      tick does not ask for a start it would be refused. engine_operate_on_starts_due (1105) is deliberately left as it is: the operate queue marks a row `done` when its lister names no repo, which would drop the
--      `operate_on` start for good; listed, the issuer answers `halted` and the queue keeps the row for a retry (30 s per attempt, at most 5 minutes apart) until the halt is cleared.
-- engine_start_definer gains SELECT (account_id, repo_id, halted_at) on engine_repo_controls, behind a policy of its own.
--
-- Numbered 1220 by the Team Lead (claims file). Re-check against main right before merging and renumber to stay above its highest.

GRANT SELECT (account_id, repo_id, halted_at) ON engine_repo_controls TO engine_start_definer;
CREATE POLICY engine_start_definer_select ON engine_repo_controls FOR SELECT TO engine_start_definer USING (true);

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

  -- Whether the repo is halted. Internal: no grant, and not a SECURITY DEFINER: it runs as the definer that calls it (the issuers, the listers and the guard below, all engine_start_definer's).
  CREATE FUNCTION public.engine_start_halted(p_account uuid, p_repo uuid) RETURNS boolean
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, public, pg_temp
  AS $f$
    SELECT EXISTS (SELECT 1 FROM public.engine_repo_controls hc WHERE hc.account_id = p_account AND hc.repo_id = p_repo AND hc.halted_at IS NOT NULL);
  $f$;
  REVOKE ALL ON FUNCTION public.engine_start_halted(uuid, uuid) FROM PUBLIC;
  ALTER FUNCTION public.engine_start_halted(uuid, uuid) OWNER TO engine_start_definer;

  -- The gate of record: no engine start is written for a halted repo, whoever writes it.
  CREATE FUNCTION public.engine_halt_start_guard() RETURNS trigger
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $f$
  BEGIN
    IF NEW.repo_id IS NOT NULL AND public.engine_start_halted(NEW.account_id, NEW.repo_id) THEN
      RAISE EXCEPTION 'engine_halted' USING ERRCODE = 'HX409';
    END IF;
    RETURN NEW;
  END;
  $f$;
  CREATE TRIGGER engine_halt_start_guard BEFORE INSERT ON public.machine_jobs FOR EACH ROW WHEN (NEW.kind = 'engine_session_start') EXECUTE FUNCTION public.engine_halt_start_guard();
  REVOKE ALL ON FUNCTION public.engine_halt_start_guard() FROM PUBLIC;
  ALTER FUNCTION public.engine_halt_start_guard() OWNER TO engine_start_definer;
  GRANT EXECUTE ON FUNCTION public.engine_halt_start_guard() TO app_user;

  -- engine_system_starts_due: 1100's body, plus the one line that skips a halted repo.
  CREATE OR REPLACE FUNCTION public.engine_system_starts_due(p_account uuid, p_repo uuid, p_limit integer)
  RETURNS TABLE (o_account uuid, o_repo uuid, o_runner uuid, o_repo_gh_id bigint, o_owner text, o_name text, o_epoch integer, o_resume boolean)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
  AS $f$
  BEGIN
    IF session_user <> 'platform_ops' OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL OR NULLIF(current_setting('app.user_id', true), '') IS NOT NULL THEN
      RAISE EXCEPTION 'engine_system_starts_due: refused' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 OR (p_repo IS NOT NULL AND p_account IS NULL) THEN
      RAISE EXCEPTION 'engine_system_starts_due: invalid argument' USING ERRCODE = 'invalid_parameter_value';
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
       AND EXISTS (SELECT 1 FROM public.project_setups ps WHERE ps.account_id = pl.account_id AND ps.repo_id = pl.repo_id AND ps.phase = 'done' AND ps.start_pending)
       AND public.engine_repo_operated(pl.account_id, pl.repo_id) AND st.operate_epoch >= 1 AND public.engine_start_covered(pl.account_id, pl.repo_id)
       AND NOT public.engine_start_halted(pl.account_id, pl.repo_id)  -- 1220: a halted repo is not listed
       AND NOT EXISTS (SELECT 1 FROM public.machine_jobs j WHERE j.account_id = pl.account_id AND j.repo_id = pl.repo_id AND j.kind IN ('engine_session_start', 'engine_session_stop') AND j.state IN ('issued', 'delivered'))
     ORDER BY pl.account_id, pl.repo_id
     LIMIT p_limit;
  END;
  $f$;

  -- engine_update_starts_due: 1109's body, plus the one line that skips a halted repo.
  CREATE OR REPLACE FUNCTION public.engine_update_starts_due(p_account uuid, p_repo uuid, p_limit integer)
  RETURNS TABLE (o_account uuid, o_repo uuid, o_runner uuid, o_repo_gh_id bigint, o_owner text, o_name text, o_epoch integer, o_resume boolean)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
  AS $f$
  BEGIN
    IF session_user <> 'platform_ops' OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL OR NULLIF(current_setting('app.user_id', true), '') IS NOT NULL THEN
      RAISE EXCEPTION 'engine_update_starts_due: refused' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 OR (p_repo IS NOT NULL AND p_account IS NULL) THEN
      RAISE EXCEPTION 'engine_update_starts_due: invalid argument' USING ERRCODE = 'invalid_parameter_value';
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
       AND EXISTS (SELECT 1 FROM public.engine_updates u WHERE u.account_id = pl.account_id AND u.repo_id = pl.repo_id AND u.phase = 'restart' AND u.restarted_at IS NULL)
       AND public.engine_repo_operated(pl.account_id, pl.repo_id) AND st.operate_epoch >= 1
       AND NOT public.engine_start_halted(pl.account_id, pl.repo_id)  -- 1220: a halted repo is not listed
     ORDER BY pl.account_id, pl.repo_id
     LIMIT p_limit;
  END;
  $f$;

  -- engine_identity_switch_starts_due: 1137's body, plus the one line that skips a halted repo.
  CREATE OR REPLACE FUNCTION public.engine_identity_switch_starts_due(p_account uuid, p_repo uuid, p_limit integer)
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
       AND NOT public.engine_start_halted(pl.account_id, pl.repo_id)  -- 1220: a halted repo is not listed
     ORDER BY pl.account_id, pl.repo_id
     LIMIT p_limit;
  END;
  $f$;

  -- engine_start_reissues_due: 1202's body, plus the one line that skips a halted repo.
  CREATE OR REPLACE FUNCTION public.engine_start_reissues_due(p_account uuid, p_repo uuid, p_cause text, p_limit integer)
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
       AND NOT public.engine_start_halted(pl.account_id, pl.repo_id)  -- 1220: a halted repo is not listed
     ORDER BY pl.account_id, pl.repo_id
     LIMIT p_limit;
  END;
  $f$;

  -- state_carry_starts_due: 1202's body, plus the one line that skips a halted repo.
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
       AND NOT public.engine_start_halted(c.account_id, c.repo_id)  -- 1220: a halted repo is not listed
       AND NOT EXISTS (SELECT 1 FROM public.machine_jobs j WHERE j.account_id = c.account_id AND j.repo_id = c.repo_id AND j.kind IN ('engine_session_start', 'engine_session_stop') AND j.state IN ('issued', 'delivered'))
       AND NOT EXISTS (SELECT 1 FROM public.machine_jobs j WHERE j.account_id = c.account_id AND j.repo_id = c.repo_id AND j.runner_id = c.to_runner_id AND j.kind = 'engine_session_start' AND j.state = 'done' AND j.issued_at >= c.sealed_at)
       AND NOT EXISTS (SELECT 1 FROM public.engine_start_expired_run(c.account_id, c.repo_id) er WHERE er.o_runner = c.to_runner_id AND er.o_issued_at >= c.sealed_at AND NOT er.o_open)
     ORDER BY c.account_id, c.repo_id
     LIMIT p_limit;
  END;
  $f$;

  -- engine_system_start_issue: 1202's body, plus the halt check right after its locks.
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
    -- 1220 (D#587 bug 102): a halted repo is not started. A plain read under the repo's session lock above, never FOR SHARE: the halt route holds the marker FOR UPDATE while it waits for that
    -- lock, so a share lock here would deadlock. The halt route takes the lock right after setting the marker, so this read sees either no halt (this start commits first and the halt's stop follows it)
    -- or the committed halt. Checked before any cause is consumed, so the cause is still there after a person clears the halt.
    IF public.engine_start_halted(p_account, p_repo) THEN RETURN 'halted'; END IF;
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

  -- state_carry_start_issue: 1202's body, plus the halt check right after its locks.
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
    -- 1220 (D#587 bug 102): a halted repo is not started. A plain read under the repo's session lock above, never FOR SHARE: the halt route holds the marker FOR UPDATE while it waits for that
    -- lock, so a share lock here would deadlock. The halt route takes the lock right after setting the marker, so this read sees either no halt (this start commits first and the halt's stop follows it)
    -- or the committed halt. Checked before any cause is consumed, so the cause is still there after a person clears the halt.
    IF public.engine_start_halted(p_account, p_repo) THEN RETURN 'halted'; END IF;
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
