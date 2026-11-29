-- D#845 ON-14a2: the engine version on a start the cloud issues itself. A person's start reads the version from the newest installed setup of the repository (ON-14a); the system issuers sign through platform_ops, which cannot read
-- project_setups, so their starts carried none and the runner refused them. This adds one reader and restates nothing:
--   engine_start_version(account, repo)  platform_ops only, owned by engine_start_definer (1100): the newest setup of THAT account's THAT repo that has a version (created_at, then id), or NULL when none has.
--   engine_start_definer gains SELECT (engine_version, created_at) on project_setups, through the policy 1100 already gave it for that table.
--   state_carry_start_issue (1124) is restated to accept the same optional engine_version in its args.
-- Numbered 1130 by the Team Lead. Re-check against main right before merging and renumber to stay above its highest.

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'engine_start_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on engine_start_definer; cannot ALTER FUNCTION ... OWNER TO engine_start_definer';
    END IF;
    GRANT engine_start_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
  GRANT CREATE ON SCHEMA public TO engine_start_definer;
END
$$;

GRANT SELECT (engine_version, created_at) ON project_setups TO engine_start_definer;

CREATE FUNCTION public.engine_start_version(p_account uuid, p_repo uuid)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $f$
BEGIN
  IF session_user <> 'platform_ops' OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL OR NULLIF(current_setting('app.user_id', true), '') IS NOT NULL THEN
    RAISE EXCEPTION 'engine_start_version: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_account IS NULL OR p_repo IS NULL THEN
    RAISE EXCEPTION 'engine_start_version: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN (SELECT ps.engine_version FROM public.project_setups ps
           WHERE ps.account_id = p_account AND ps.repo_id = p_repo AND ps.engine_version IS NOT NULL
           ORDER BY ps.created_at DESC, ps.id DESC LIMIT 1);
END;
$f$;

REVOKE ALL ON FUNCTION public.engine_start_version(uuid, uuid) FROM PUBLIC;
ALTER FUNCTION public.engine_start_version(uuid, uuid) OWNER TO engine_start_definer;
GRANT EXECUTE ON FUNCTION public.engine_start_version(uuid, uuid) TO platform_ops;

-- state_carry_start_issue, restated from 1124 (the newest and only definition): the carry start's args may also hold `engine_version`, shaped like ENGINE_VERSION_PATTERN, as a plain start's do.
-- The key stays optional, as on a plain start: a carry start without one is signed without one and the runner refuses it closed. The body is 1124's otherwise; owner, grants and search_path are restated as 1124 gave them.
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
  INSERT INTO public.machine_jobs (id, account_id, runner_id, repo_id, setup_id, kind, job, attempt, issued_at, expires_at)
  VALUES (p_id, p_account, c.to_runner_id, p_repo, NULL, 'engine_session_start', p_job, 1, p_issued_at, p_expires_at);
  INSERT INTO public.audit_log (account_id, actor, action, payload)
  VALUES (p_account, session_user, 'engine_session.started', jsonb_build_object('repo_id', p_repo, 'job_id', p_id, 'cause', 'move_carry', 'resume', false, 'at_sha', p_job #>> '{job,args,at_sha}', 'operate_epoch', v_epoch));
  RETURN 'issued';
END;
$f$;

REVOKE ALL ON FUNCTION public.state_carry_start_issue(uuid, uuid, uuid, uuid, jsonb, timestamptz, timestamptz) FROM PUBLIC;
ALTER FUNCTION public.state_carry_start_issue(uuid, uuid, uuid, uuid, jsonb, timestamptz, timestamptz) OWNER TO engine_start_definer;
GRANT EXECUTE ON FUNCTION public.state_carry_start_issue(uuid, uuid, uuid, uuid, jsonb, timestamptz, timestamptz) TO platform_ops;

REVOKE CREATE ON SCHEMA public FROM engine_start_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE engine_start_definer FROM CURRENT_USER;
  END IF;
END
$$;
