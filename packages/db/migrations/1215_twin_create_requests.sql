-- D#845 (private twin, made on the person's machine): the cloud half of the `twin_create` machine job.
--
--   1. machine_jobs_kind_check takes 'twin_create' (1213's list, nothing dropped). The job is homed on the PUBLIC repository (the private one does not exist yet), has no setup, and rides 1053's claim (machine_job_pending
--      and machine_job_deliver are generic). Its report does not go through machine_job_progress_record (1066, session kinds only) but through twin_create_progress_record below.
--   2. twin_create_requests: one row per ask, `id` the job's twin_request_id. It records who asked, which machine, which GitHub account (login and numeric id) the machine was signed in as when it was asked, the owner and
--      name wanted, the step and failure code the runner reported, the new repository's id and full name, the pushed commit, and what the cloud's own twin_record answered. App users read it under row security (a person's
--      session, never a runner's) and write nothing: the four functions below write it. The state of a request that is still issued or working is NOT kept up to date by a clock: a job that expired or was replaced is
--      shown as failed by the reader (twin_create_lapse runs 1053's expiry rule first, as machine_job_lapse does for a setup), so nothing here needs a cron.
--   3. Five functions owned by machine_jobs_owner, SECURITY DEFINER, EXECUTE for app_user alone: twin_create_issue (a person: owner or admin, on a machine that is their own; the signed bytes are held to the rows),
--      twin_create_lapse (a person), twin_create_progress_record (the runner's session: the fence and the write of one report), twin_create_recorded (the runner's session: the outcome of twin_record, once, on a finished request;
--      it writes nothing to the twin) and twin_create_ready (the cloud's check: the twin of a finished request becomes ready only when the App's read of the new repository's default
--      branch equals that commit; the seed path is never used for such a twin).
--      twin_connect_seen (1099) is restated: a not_connected twin that a twin create made connects only to the repository row whose owner and name are the ones that were asked for, not to whatever row carries the GitHub id
--      the machine reported.
--   4. account_purge_tables() is 1213's list with the new table added (it holds an account's rows); account_purger gets what it needs on it.
--
-- Numbered 1215 by the Team Lead. Re-check against main right before merging and renumber to stay above its highest.
-- Expand-only. Rollback: DROP the five functions and the table, restore 1099's twin_connect_seen, restore 1213's kind check (after deleting twin_create jobs) and 1213's account_purge_tables().

-- ---- 1. the kind ------------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE machine_jobs DROP CONSTRAINT machine_jobs_kind_check;
ALTER TABLE machine_jobs ADD CONSTRAINT machine_jobs_kind_check CHECK (kind IN ('project_setup', 'engine_update', 'engine_session_start', 'engine_session_stop', 'engine_session_delete', 'project_remove', 'twin_seed', 'twin_publish', 'twin_sync',
  'app_backend_start', 'app_backend_stop', 'app_backend_delete', 'memory_restore', 'twin_create'));

-- ---- 2. the request record --------------------------------------------------------------------------------------------------------------------------
CREATE TABLE twin_create_requests (
  id              uuid PRIMARY KEY,
  account_id      uuid NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  public_repo_id  uuid NOT NULL,
  runner_id       uuid NOT NULL,
  job_id          uuid NOT NULL,
  requested_by    uuid NOT NULL,
  gh_login        text NOT NULL CONSTRAINT twin_create_requests_login_check CHECK (gh_login ~ '^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$'),
  gh_user_id      bigint NOT NULL CONSTRAINT twin_create_requests_user_id_check CHECK (gh_user_id > 0),
  target_owner    text NOT NULL CONSTRAINT twin_create_requests_owner_check CHECK (target_owner ~ '^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$'),
  target_name     text NOT NULL CONSTRAINT twin_create_requests_name_check CHECK (target_name ~ '^[A-Za-z0-9._-]{1,100}$' AND target_name NOT IN ('.', '..')),
  state           text NOT NULL DEFAULT 'issued' CONSTRAINT twin_create_requests_state_check CHECK (state IN ('issued', 'working', 'failed', 'created')),
  step            text CONSTRAINT twin_create_requests_step_check CHECK (step IN ('gh_check', 'clone', 'create', 'push', 'done')),
  failure_code    text CONSTRAINT twin_create_requests_code_check CHECK (failure_code IN ('gh_missing', 'gh_untrusted', 'gh_failed', 'not_signed_in', 'owner_mismatch', 'no_org_permission', 'name_taken', 'create_failed',
    'clone_failed', 'head_moved', 'too_large', 'push_failed', 'kind_unsupported')),
  repo_created    boolean NOT NULL DEFAULT false,
  private_gh_id   bigint CONSTRAINT twin_create_requests_private_id_check CHECK (private_gh_id > 0),
  private_full_name text,
  head_sha        text CONSTRAINT twin_create_requests_head_check CHECK (head_sha ~ '^[0-9a-f]{40}$'),
  record_result   text CONSTRAINT twin_create_requests_record_check CHECK (record_result IN ('ok', 'not_found', 'pairing_exists', 'twin_exists', 'refused')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  FOREIGN KEY (account_id, public_repo_id) REFERENCES repos (account_id, id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, runner_id) REFERENCES runners (account_id, id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, job_id) REFERENCES machine_jobs (account_id, id) ON DELETE CASCADE,
  CONSTRAINT twin_create_requests_job_unique UNIQUE (job_id),
  CONSTRAINT twin_create_requests_failed CHECK ((state = 'failed') = (failure_code IS NOT NULL)),
  -- a finished request has the repository's id, its name and the commit pushed; the outcome of twin_record is only ever set on one (below)
  CONSTRAINT twin_create_requests_created CHECK ((private_gh_id IS NOT NULL) = (private_full_name IS NOT NULL) AND (state <> 'created' OR (head_sha IS NOT NULL AND private_gh_id IS NOT NULL))),
  CONSTRAINT twin_create_requests_recorded CHECK (record_result IS NULL OR state = 'created')
);
CREATE INDEX twin_create_requests_repo ON twin_create_requests (account_id, public_repo_id, created_at DESC);

ALTER TABLE twin_create_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE twin_create_requests FORCE ROW LEVEL SECURITY;
REVOKE ALL ON twin_create_requests FROM PUBLIC;
-- who asked (requested_by) stays in the table; a person's read does not need it
GRANT SELECT (id, account_id, public_repo_id, runner_id, job_id, gh_login, gh_user_id, target_owner, target_name, state, step, failure_code, repo_created, private_gh_id, private_full_name, head_sha, record_result, created_at, updated_at)
  ON twin_create_requests TO app_user;
CREATE POLICY tenant_isolation_select ON twin_create_requests FOR SELECT TO app_user
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid))
         AND NULLIF(current_setting('app.runner_id', true), '') IS NULL);

-- ---- 3. the functions: what machine_jobs_owner reads and writes, then the four (1108's bracket) ------------------------------------------------------------
DO $$
DECLARE
  owner_name text := (SELECT pg_get_userbyid(p.proowner) FROM pg_proc p WHERE p.oid = 'public.setup_progress_record(uuid, uuid, integer, text, text, text, text)'::regprocedure);
  super boolean := (SELECT rolsuper FROM pg_roles WHERE rolname = current_user);
BEGIN
  IF owner_name IS DISTINCT FROM 'machine_jobs_owner' THEN
    RAISE EXCEPTION 'setup_progress_record is owned by %, not machine_jobs_owner', owner_name;
  END IF;
  IF NOT super THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = owner_name::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on %; cannot create the twin create functions', owner_name;
    END IF;
    EXECUTE format('GRANT %I TO CURRENT_USER WITH INHERIT TRUE, SET TRUE', owner_name);
  END IF;
  EXECUTE format('GRANT CREATE ON SCHEMA public TO %I', owner_name);
  EXECUTE format('GRANT SELECT, INSERT ON twin_create_requests TO %I', owner_name);
  EXECUTE format('GRANT UPDATE (state, step, failure_code, repo_created, private_gh_id, private_full_name, head_sha, record_result, updated_at) ON twin_create_requests TO %I', owner_name);
  EXECUTE format('CREATE POLICY machine_jobs_owner_use ON twin_create_requests FOR ALL TO %I USING (account_id = NULLIF(current_setting(''app.account_id'', true), '''')::uuid) WITH CHECK (account_id = NULLIF(current_setting(''app.account_id'', true), '''')::uuid)', owner_name);
  -- the machine's GitHub sign-in as it reported it (1134), and the one fact of a pairing the issue refuses on
  EXECUTE format('GRANT SELECT (account_id, runner_id, github_state, github_user_id, github_login) ON runner_facts TO %I', owner_name);
  EXECUTE format('CREATE POLICY machine_jobs_owner_use ON runner_facts FOR SELECT TO %I USING (account_id = NULLIF(current_setting(''app.account_id'', true), '''')::uuid)', owner_name);
  EXECUTE format('GRANT SELECT (account_id, repo_id) ON repo_pairing TO %I', owner_name);
  EXECUTE format('CREATE POLICY machine_jobs_owner_use ON repo_pairing FOR SELECT TO %I USING (account_id = NULLIF(current_setting(''app.account_id'', true), '''')::uuid)', owner_name);
  -- whose machine it is (the person who registered it) and the requester's own linked GitHub id: the issue only lets a person use their own machine. The policy shows the session's user their own row and no other, and only while that user is a member of the session's account (the membership read is 1057's grant and policy), so a user setting alone never opens a row.
  EXECUTE format('GRANT SELECT (registered_by) ON runners TO %I', owner_name);
  EXECUTE format('GRANT SELECT (id, github_user_id) ON users TO %I', owner_name);
  EXECUTE format('CREATE POLICY machine_jobs_owner_use ON users FOR SELECT TO %I USING (id = NULLIF(current_setting(''app.user_id'', true), '''')::uuid AND EXISTS (SELECT 1 FROM public.account_members m WHERE m.user_id = users.id AND m.account_id = NULLIF(current_setting(''app.account_id'', true), '''')::uuid))', owner_name);
  -- the twin a create made: found by the repository's GitHub id, moved to ready by the check
  EXECUTE format('GRANT SELECT (private_gh_repo_id) ON repo_twins TO %I', owner_name);

  -- The person's issue: an owner or admin of the session's active account, never a runner's or platform_ops's session. The signed bytes are held to the rows: the public repository is the account's own and the job's home,
  -- the machine is a live one of the account that the requester registered (or whose reported GitHub id is the requester's own linked one) and whose recorded GitHub sign-in is the account the job names, and the repository has no live twin, no pairing and no twin create still waiting or running.
  -- o_result: ok | not_found | runner_gone | not_yours | account_mismatch | pairing_exists | twin_exists | job_live.
  CREATE FUNCTION public.twin_create_issue(p_request uuid, p_job uuid, p_repo uuid, p_env jsonb, p_issued_at timestamptz, p_expires_at timestamptz) RETURNS TABLE (o_result text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $f$
  DECLARE
    acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
    usr  uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
    j    jsonb := p_env -> 'job';
    pub  record;
    v_runner uuid;
  BEGIN
    IF session_user = 'platform_ops' OR acct IS NULL OR usr IS NULL OR NOT public.account_is_active(acct) OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL
       OR NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = usr AND m.role IN ('owner', 'admin')) THEN
      RAISE EXCEPTION 'twin_create_issue: refused' USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT r.gh_repo_id::text AS gid, r.gh_owner AS o, r.gh_name AS n INTO pub FROM public.repos r WHERE r.account_id = acct AND r.id = p_repo;
    IF NOT FOUND THEN RETURN QUERY SELECT 'not_found'; RETURN; END IF;
    v_runner := (j #>> '{runner_id}')::uuid;
    IF j #>> '{kind}' IS DISTINCT FROM 'twin_create' OR j #>> '{job_id}' IS DISTINCT FROM p_job::text OR j #>> '{setup_id}' IS NOT NULL OR j #>> '{requires_engine}' IS DISTINCT FROM 'any'
       OR j #>> '{repo_gh_id}' IS DISTINCT FROM pub.gid OR j #>> '{args,twin_request_id}' IS DISTINCT FROM p_request::text OR j #>> '{args,public,gh_id}' IS DISTINCT FROM pub.gid
       OR pub.o IS NULL OR pub.n IS NULL OR j #>> '{args,public,owner}' IS DISTINCT FROM pub.o OR j #>> '{args,public,name}' IS DISTINCT FROM pub.n OR j #>> '{args,public,head_sha}' !~ '^[0-9a-f]{40}$'
       OR j #>> '{args,private,owner}' IS NULL OR j #>> '{args,private,name}' IS NULL OR j #>> '{args,account,login}' IS NULL OR j #>> '{args,account,github_user_id}' IS NULL THEN
      RAISE EXCEPTION 'twin_create_issue: not a twin_create job of this repository' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.runners r WHERE r.id = v_runner AND r.account_id = acct AND r.revoked_at IS NULL) THEN RETURN QUERY SELECT 'runner_gone'; RETURN; END IF;
    -- The machine acts with its host's own gh sign-in, outside the sandbox: it is the requester's own machine, or one signed in to GitHub as the requester's own linked account. Never another member's.
    IF NOT EXISTS (SELECT 1 FROM public.runners r WHERE r.id = v_runner AND r.account_id = acct AND r.registered_by = usr)
       AND NOT EXISTS (SELECT 1 FROM public.runner_facts f JOIN public.users u ON u.id = usr
                        WHERE f.account_id = acct AND f.runner_id = v_runner AND f.github_state = 'ok' AND u.github_user_id IS NOT NULL AND f.github_user_id = u.github_user_id) THEN
      RETURN QUERY SELECT 'not_yours'; RETURN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.runner_facts f WHERE f.account_id = acct AND f.runner_id = v_runner AND f.github_state = 'ok'
                    AND f.github_user_id::text = j #>> '{args,account,github_user_id}' AND lower(f.github_login) = lower(j #>> '{args,account,login}')) THEN
      RETURN QUERY SELECT 'account_mismatch'; RETURN;
    END IF;
    IF EXISTS (SELECT 1 FROM public.repo_pairing p WHERE p.account_id = acct AND p.repo_id = p_repo) THEN RETURN QUERY SELECT 'pairing_exists'; RETURN; END IF;
    IF EXISTS (SELECT 1 FROM public.repo_twins t WHERE t.account_id = acct AND t.state <> 'removed' AND p_repo IN (t.public_repo_id, t.private_repo_id)) THEN RETURN QUERY SELECT 'twin_exists'; RETURN; END IF;
    -- one at a time per repository: issued and still valid, or delivered and not yet ended
    IF EXISTS (SELECT 1 FROM public.machine_jobs x WHERE x.account_id = acct AND x.repo_id = p_repo AND x.kind = 'twin_create' AND (x.state = 'delivered' OR (x.state = 'issued' AND x.expires_at > now()))) THEN
      RETURN QUERY SELECT 'job_live'; RETURN;
    END IF;
    INSERT INTO public.machine_jobs (id, account_id, runner_id, repo_id, setup_id, kind, job, attempt, issued_at, expires_at) VALUES (p_job, acct, v_runner, p_repo, NULL, 'twin_create', p_env, 1, p_issued_at, p_expires_at);
    INSERT INTO public.twin_create_requests (id, account_id, public_repo_id, runner_id, job_id, requested_by, gh_login, gh_user_id, target_owner, target_name)
    VALUES (p_request, acct, p_repo, v_runner, p_job, usr, j #>> '{args,account,login}', (j #>> '{args,account,github_user_id}')::bigint, j #>> '{args,private,owner}', j #>> '{args,private,name}');
    RETURN QUERY SELECT 'ok';
  END;
  $f$;

  -- The reader's first step: 1053's expiry rule for the machine holding this repository's twin create, so a job that went quiet or ran out of time reads as failed and not as still going. A person only.
  CREATE FUNCTION public.twin_create_lapse(p_repo uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $f$
  DECLARE
    acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
    usr  uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
    rid  uuid;
  BEGIN
    IF session_user = 'platform_ops' OR acct IS NULL OR usr IS NULL OR NOT public.account_is_active(acct) OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL
       OR NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = usr AND m.role IN ('owner', 'admin')) THEN
      RAISE EXCEPTION 'twin_create_lapse: refused' USING ERRCODE = 'insufficient_privilege';
    END IF;
    FOR rid IN SELECT DISTINCT x.runner_id FROM public.machine_jobs x WHERE x.account_id = acct AND x.repo_id = p_repo AND x.kind = 'twin_create' AND x.state IN ('issued', 'delivered') LOOP
      PERFORM public.machine_job_expire(rid);
    END LOOP;
  END;
  $f$;

  -- One report of one twin create, keyed by the signed job id. o_result: ok | not_found (not this runner's, a job with a setup, any other kind) | not_active (not delivered, ended or expired) | seq (not above the last).
  -- A step outside the list, one that goes back, a code on a step that is not failed (or none on one that is), the new repository's id anywhere but create ok (and missing there), the commit anywhere but push ok (and missing there),
  -- and a done ok before both are known, raise invalid_parameter_value. A failed report ends the job failed; done ok ends it done. o_done is true only on the report that finished the request.
  CREATE FUNCTION public.twin_create_progress_record(p_job uuid, p_seq integer, p_step text, p_state text, p_code text, p_repo_created boolean, p_private_gh_id bigint, p_head text)
  RETURNS TABLE (o_result text, o_request uuid, o_public_repo uuid, o_requested_by uuid, o_private_gh_id bigint, o_target_owner text, o_target_name text, o_done boolean)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $f$
  DECLARE
    rid  uuid := public.machine_job_runner();
    acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
    steps text[] := ARRAY['gh_check', 'clone', 'create', 'push', 'done'];
    j    public.machine_jobs%ROWTYPE;
    q    public.twin_create_requests%ROWTYPE;
    v_done boolean;
  BEGIN
    IF p_job IS NULL OR p_seq IS NULL OR p_seq < 0 OR p_step IS NULL OR p_step <> ALL (steps) OR p_state IS NULL OR p_state NOT IN ('started', 'ok', 'failed')
       OR (p_state = 'failed') <> (p_code IS NOT NULL)
       OR (p_code IS NOT NULL AND p_code <> ALL (ARRAY['gh_missing', 'gh_untrusted', 'gh_failed', 'not_signed_in', 'owner_mismatch', 'no_org_permission', 'name_taken', 'create_failed',
            'clone_failed', 'head_moved', 'too_large', 'push_failed', 'kind_unsupported']))
       OR (p_private_gh_id IS NOT NULL) <> (p_step = 'create' AND p_state = 'ok') OR (p_private_gh_id IS NOT NULL AND p_private_gh_id < 1)
       OR (p_head IS NOT NULL) <> (p_step = 'push' AND p_state = 'ok') OR (p_head IS NOT NULL AND p_head !~ '^[0-9a-f]{40}$') THEN
      RAISE EXCEPTION 'twin_create_progress_record: invalid argument' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    PERFORM public.machine_job_expire(rid);
    SELECT * INTO j FROM public.machine_jobs x WHERE x.id = p_job AND x.account_id = acct AND x.runner_id = rid AND x.setup_id IS NULL AND x.kind = 'twin_create' FOR UPDATE;
    IF NOT FOUND THEN RETURN QUERY SELECT 'not_found', NULL::uuid, NULL::uuid, NULL::uuid, NULL::bigint, NULL::text, NULL::text, false; RETURN; END IF;
    IF j.state <> 'delivered' THEN RETURN QUERY SELECT 'not_active', NULL::uuid, NULL::uuid, NULL::uuid, NULL::bigint, NULL::text, NULL::text, false; RETURN; END IF;
    IF p_seq <= COALESCE(j.last_seq, -1) THEN RETURN QUERY SELECT 'seq', NULL::uuid, NULL::uuid, NULL::uuid, NULL::bigint, NULL::text, NULL::text, false; RETURN; END IF;
    SELECT * INTO q FROM public.twin_create_requests x WHERE x.job_id = p_job AND x.account_id = acct FOR UPDATE;
    IF NOT FOUND THEN RETURN QUERY SELECT 'not_found', NULL::uuid, NULL::uuid, NULL::uuid, NULL::bigint, NULL::text, NULL::text, false; RETURN; END IF;
    v_done := p_step = 'done' AND p_state = 'ok';
    IF (q.step IS NOT NULL AND array_position(steps, p_step) < array_position(steps, q.step))
       OR (v_done AND (q.head_sha IS NULL OR q.private_gh_id IS NULL)) THEN
      RAISE EXCEPTION 'twin_create_progress_record: invalid argument' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    UPDATE public.machine_jobs SET last_seq = p_seq, last_progress_at = now(),
        state = CASE WHEN p_state = 'failed' THEN 'failed' WHEN v_done THEN 'done' ELSE state END,
        ended_at = CASE WHEN p_state = 'failed' OR v_done THEN now() END
      WHERE id = j.id AND account_id = acct;
    UPDATE public.twin_create_requests SET step = p_step,
        state = CASE WHEN p_state = 'failed' THEN 'failed' WHEN v_done THEN 'created' ELSE 'working' END,
        failure_code = p_code,
        repo_created = repo_created OR COALESCE(p_repo_created, false) OR (p_step = 'create' AND p_state = 'ok'),
        private_gh_id = COALESCE(p_private_gh_id, private_gh_id),
        private_full_name = CASE WHEN p_private_gh_id IS NOT NULL THEN target_owner || '/' || target_name ELSE private_full_name END,
        head_sha = COALESCE(p_head, head_sha), updated_at = now()
      WHERE id = q.id AND account_id = acct;
    RETURN QUERY SELECT 'ok', q.id, q.public_repo_id, q.requested_by, COALESCE(p_private_gh_id, q.private_gh_id), q.target_owner, q.target_name, v_done;
  END;
  $f$;

  -- What the cloud's twin_record answered for a finished request, once. The runner's session, for the job's own request, only while it is `created` and has no answer. It writes nothing to the twin: the anchors (published_private_sha, synced_public_sha) stay NULL until
  -- twin_create_ready has seen the repository's tip through the App, so a pause and resume (twin_change, 1097: ready only when published_private_sha is set) cannot make an unverified twin ready.
  CREATE FUNCTION public.twin_create_recorded(p_job uuid, p_result text) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $f$
  DECLARE
    rid  uuid := public.machine_job_runner();
    acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
    q    record;
  BEGIN
    IF p_job IS NULL OR p_result IS NULL OR p_result NOT IN ('ok', 'not_found', 'pairing_exists', 'twin_exists', 'refused') THEN
      RAISE EXCEPTION 'twin_create_recorded: invalid argument' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    UPDATE public.twin_create_requests SET record_result = p_result, updated_at = now()
     WHERE job_id = p_job AND account_id = acct AND runner_id = rid AND state = 'created' AND record_result IS NULL
    RETURNING id INTO q;
    IF NOT FOUND THEN RETURN false; END IF;
    RETURN true;
  END;
  $f$;

  -- The cloud's check of a twin a create made (the seed path is never used for it: the machine pushed the commit itself). The caller read the default-branch tip of the twin's private repository through the App and passes it
  -- (NULL when the branch has none). A twin that is seeding, whose repository row is connected, and which a created and recorded request made (same public repository, same GitHub id), becomes ready with both anchors at the
  -- commit the machine reported when the tip equals it, and fails otherwise (the repository is not trusted). Like twin_seed_check: a caller with a person must be an owner or admin; the sweep's session has none.
  -- o_result: ready | failed | not_found | not_ready (the twin is not seeding or not connected, or no created request made it).
  CREATE FUNCTION public.twin_create_ready(p_twin uuid, p_tip text) RETURNS TABLE (o_result text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $f$
  DECLARE
    acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
    usr  uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
    t    record;
    v_head text;
  BEGIN
    IF session_user = 'platform_ops' OR acct IS NULL OR NOT public.account_is_active(acct) OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL
       OR (usr IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = usr AND m.role IN ('owner', 'admin'))) THEN
      RAISE EXCEPTION 'twin_create_ready: refused' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_tip IS NOT NULL AND p_tip !~ '^[0-9a-f]{40}$' THEN RAISE EXCEPTION 'twin_create_ready: invalid argument' USING ERRCODE = 'invalid_parameter_value'; END IF;
    SELECT x.id, x.public_repo_id, x.private_repo_id, x.private_gh_repo_id, x.state INTO t FROM public.repo_twins x WHERE x.id = p_twin AND x.account_id = acct FOR UPDATE;
    IF NOT FOUND THEN RETURN QUERY SELECT 'not_found'; RETURN; END IF;
    IF t.state <> 'seeding' OR t.private_repo_id IS NULL THEN RETURN QUERY SELECT 'not_ready'; RETURN; END IF;
    SELECT q.head_sha INTO v_head FROM public.twin_create_requests q
     WHERE q.account_id = acct AND q.public_repo_id = t.public_repo_id AND q.private_gh_id = t.private_gh_repo_id AND q.state = 'created' AND q.record_result = 'ok' ORDER BY q.created_at DESC LIMIT 1;
    IF v_head IS NULL THEN RETURN QUERY SELECT 'not_ready'; RETURN; END IF;
    IF p_tip = v_head THEN
      UPDATE public.repo_twins SET state = 'ready', published_private_sha = v_head, synced_public_sha = v_head, failure_code = NULL, failure_reason = NULL, failure_at = NULL, updated_at = now() WHERE id = t.id AND account_id = acct;
      RETURN QUERY SELECT 'ready'; RETURN;
    END IF;
    UPDATE public.repo_twins SET state = 'failed', failure_code = CASE WHEN p_tip IS NULL THEN 'push_failed' ELSE 'twin_head_moved' END, failure_at = now(), updated_at = now() WHERE id = t.id AND account_id = acct;
    RETURN QUERY SELECT 'failed';
  END;
  $f$;

  REVOKE ALL ON FUNCTION public.twin_create_issue(uuid, uuid, uuid, jsonb, timestamptz, timestamptz) FROM PUBLIC;
  REVOKE ALL ON FUNCTION public.twin_create_lapse(uuid) FROM PUBLIC;
  REVOKE ALL ON FUNCTION public.twin_create_progress_record(uuid, integer, text, text, text, boolean, bigint, text) FROM PUBLIC;
  REVOKE ALL ON FUNCTION public.twin_create_recorded(uuid, text) FROM PUBLIC;
  REVOKE ALL ON FUNCTION public.twin_create_ready(uuid, text) FROM PUBLIC;
  EXECUTE format('ALTER FUNCTION public.twin_create_issue(uuid, uuid, uuid, jsonb, timestamptz, timestamptz) OWNER TO %I', owner_name);
  EXECUTE format('ALTER FUNCTION public.twin_create_lapse(uuid) OWNER TO %I', owner_name);
  EXECUTE format('ALTER FUNCTION public.twin_create_progress_record(uuid, integer, text, text, text, boolean, bigint, text) OWNER TO %I', owner_name);
  EXECUTE format('ALTER FUNCTION public.twin_create_recorded(uuid, text) OWNER TO %I', owner_name);
  EXECUTE format('ALTER FUNCTION public.twin_create_ready(uuid, text) OWNER TO %I', owner_name);
  GRANT EXECUTE ON FUNCTION public.twin_create_issue(uuid, uuid, uuid, jsonb, timestamptz, timestamptz) TO app_user;
  GRANT EXECUTE ON FUNCTION public.twin_create_lapse(uuid) TO app_user;
  GRANT EXECUTE ON FUNCTION public.twin_create_progress_record(uuid, integer, text, text, text, boolean, bigint, text) TO app_user;
  GRANT EXECUTE ON FUNCTION public.twin_create_recorded(uuid, text) TO app_user;
  GRANT EXECUTE ON FUNCTION public.twin_create_ready(uuid, text) TO app_user;

  EXECUTE format('REVOKE CREATE ON SCHEMA public FROM %I', owner_name);
  IF NOT super THEN
    EXECUTE format('REVOKE %I FROM CURRENT_USER', owner_name);
  END IF;
END
$$;

-- ---- 4. the purge (1213's list with the new table added before machine_jobs; same attributes) --------------------------------------------------------------

CREATE OR REPLACE FUNCTION account_purge_tables()
RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$ SELECT ARRAY[
    'aap_provisioner_tokens', 'account_features', 'account_wallpaper_attempts', 'account_wallpapers', 'account_interview_settings', 'account_notices', 'account_runner_concurrency', 'account_surfaces',
    'action_approvals', 'aap_instances', 'action_rules', 'agent_run_idempotency_keys', 'api_tokens', 'app_audit', 'app_backends', 'app_blob_refs',
    'app_bridge_calls', 'app_relay_calls', 'app_install_secrets', 'app_installs', 'app_model_limits', 'app_versions', 'approval_envelopes', 'apps', 'ask_routes', 'assistant_conversation_holds',
    'assistant_conversations', 'assistant_link_codes', 'attestations', 'billing_tax_notice_episodes', 'board_listings', 'board_repo_settings', 'branch_cleanups',
    'build_concurrency_settings', 'capacity_queue', 'claims', 'context_budget_overrides', 'context_rules', 'decision_ask_settings', 'decision_settings',
    'discovery_analyses', 'discovery_runs', 'discovery_settings', 'discussion_comments', 'discussion_counters', 'discussion_revisions', 'domain_events',
    'engine_agent_usage', 'engine_agents', 'engine_asks', 'engine_bridge_repos', 'engine_bridge_settings', 'engine_commands', 'engine_decision_answers',
    'engine_decisions', 'engine_events', 'engine_gate_receipts', 'engine_lanes', 'engine_notify_prefs', 'engine_operate_queue', 'engine_plan_chunks',
    'engine_plan_snapshots', 'engine_repo_controls', 'engine_repo_quota', 'engine_runner_bridges', 'engine_session_gaps', 'engine_session_leases',
    'engine_sessions', 'engine_update_auto_apply', 'engine_updates', 'engine_watch_leases', 'env_builds', 'env_secret_access', 'env_secret_refs', 'env_versions', 'envelope_margin_settings',
    'envelope_pause_asks', 'envelope_run_charges', 'follow_up_settings', 'head_refreshes', 'idempotency_keys', 'installation_pending_claims', 'interview_turns',
    'interview_session_holds', 'interview_sessions', 'invitations', 'machine_commands', 'twin_create_requests', 'machine_jobs', 'machine_login_requests', 'machine_orphan_snapshots',
    'machine_park_jobs', 'machine_snapshots', 'machine_usage_daily', 'managed_servers', 'machine_provider_credentials', 'memory_entry_local_deletes', 'memory_sync_notices', 'memory_entry_evidence',
    'memory_entry_opens', 'memory_entries', 'merge_conflict_rounds', 'merge_queue_entries', 'model_connections', 'notify_deliveries', 'onboarding_previews',
    'onboarding_tracks', 'parked_work_items', 'partner_escalations', 'plan_notice_acks', 'plan_writeback_merges', 'plan_writeback_receipts',
    'plan_writeback_settings', 'plan_writebacks', 'plane_merge_orders', 'plane_parity_checks', 'plane_push_attempts', 'plane_pushes', 'platform_invariant_alerts', 'platform_ref_pushes', 'pr_slot_reconciles', 'project_drafts', 'project_placements', 'project_seeded_rows', 'project_setups',
    'proposal_claims', 'proposal_evidence', 'proposal_intake_events', 'proposals', 'plan_tasks', 'plan_milestones', 'plan_imports', 'repo_context_maps',
    'repo_context_settings', 'repo_github_identity', 'repo_instruction_files', 'repo_local_review_optins', 'repo_merge_leases', 'repo_pairing',
    'repo_runner_sandbox_allowances', 'reversal_compensations', 'decision_receipts', 'role_settings', 'run_action_requests', 'run_checks', 'run_context_figure',
    'run_context_inputs', 'run_context_item_sources', 'run_context_ledger', 'run_events', 'run_handoffs', 'run_limits', 'run_log_readers', 'run_receipt_counts',
    'runner_capabilities', 'runner_capacity', 'runner_claim_stamps', 'runner_device_attempts', 'runner_device_codes', 'runner_facts', 'runner_git_first_clones',
    'runner_git_full_clones', 'runner_git_upload_pack_bytes', 'runner_link_facts', 'runner_plan_asks', 'decision_asks', 'runner_plan_consents',
    'runner_provisioning_tokens', 'runner_registration_codes', 'runner_request_nonces', 'runner_run_usage', 'runner_sandbox_reports', 'runner_sandbox_status',
    'runner_sandboxes', 'runner_settings', 'sandbox_commands', 'sandbox_inventory', 'sandbox_reaps', 'setup_requests', 'site_versions',
    'sitekit_checkout_sessions', 'sitekit_entitlements', 'sitekit_previews', 'spec_corrections', 'spend_reservations', 'start_gate',
    'state_carry_chunks', 'state_carries', 'machine_cleanups', 'stream_leases', 'sync_passes', 'sites',
    'twin_issue_imports', 'twin_parity_checks', 'twin_leak_findings', 'twin_two_repo_checks', 'repo_twins', 'vercel_connections', 'vercel_oauth_states', 'verify_deploy_orders', 'verify_rows',
    'verify_batches', 'verify_settings', 'webhook_deliveries', 'webhook_endpoints', 'work_item_approvals', 'work_item_corrections',
    'work_item_criteria_verifications', 'work_item_deps', 'work_item_driver_event_details', 'work_item_driver_events', 'work_item_follow_ups',
    'work_item_supersedes', 'work_item_transitions', 'agent_runs', 'runners', 'work_items', 'discussions', 'repos', 'installations', 'spec_versions',
    'account_members'
] $$;

DO $$
DECLARE
  own text := $q$account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid$q$;
BEGIN
  EXECUTE 'GRANT SELECT (account_id) ON public.twin_create_requests TO account_purger';
  EXECUTE 'GRANT DELETE ON public.twin_create_requests TO account_purger';
  EXECUTE format('CREATE POLICY account_purge_select ON public.twin_create_requests FOR SELECT TO account_purger USING (%s)', own);
  EXECUTE format('CREATE POLICY account_purge_delete ON public.twin_create_requests FOR DELETE TO account_purger USING (%s)', own);
END
$$;

-- ---- 5. twin_connect_seen (1099's, restated): a twin a create made connects only to the repository that was asked for -------------------------------------------------------------------------
-- The repo sync connects a not_connected twin to the repos row that carries the GitHub id the twin recorded. For a twin a create made, that id came from the machine's report, so the row is also held to the owner and name of the
-- request (compared without case, as GitHub does): a row that carries the id under another name is never connected, and the twin stays not_connected (a person removes it). Every other twin is connected exactly as 1099 did.
-- Whether the repository is private is not known here (the repos row does not say); the check that makes a twin ready reads it through the App and refuses a public one (twin_visibility_record).
GRANT SELECT (account_id, public_repo_id, private_gh_id, target_owner, target_name, state) ON twin_create_requests TO repo_twins_owner;
CREATE POLICY repo_twins_owner_select ON twin_create_requests FOR SELECT TO repo_twins_owner USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'repo_twins_owner'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on repo_twins_owner; cannot replace twin_connect_seen';
    END IF;
    GRANT repo_twins_owner TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO repo_twins_owner;

CREATE OR REPLACE FUNCTION twin_connect_seen() RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  t    record;
  n    integer := 0;
BEGIN
  IF acct IS NULL OR NOT public.account_is_active(acct) THEN
    RETURN 0;
  END IF;
  FOR t IN
    SELECT w.id, w.public_repo_id, r.id AS rid
      FROM public.repo_twins w
      JOIN public.repos r ON r.account_id = w.account_id AND r.gh_repo_id = w.private_gh_repo_id AND r.product = 'team' AND r.installation_id IS NOT NULL AND r.id <> w.public_repo_id
     WHERE w.account_id = acct AND w.state = 'not_connected' AND w.private_repo_id IS NULL
       AND (NOT EXISTS (SELECT 1 FROM public.twin_create_requests q WHERE q.account_id = w.account_id AND q.public_repo_id = w.public_repo_id AND q.private_gh_id = w.private_gh_repo_id AND q.state = 'created')
            OR EXISTS (SELECT 1 FROM public.twin_create_requests q WHERE q.account_id = w.account_id AND q.public_repo_id = w.public_repo_id AND q.private_gh_id = w.private_gh_repo_id AND q.state = 'created'
                          AND lower(q.target_owner) = lower(r.gh_owner) AND lower(q.target_name) = lower(r.gh_name)))
     ORDER BY w.id
  LOOP
    BEGIN
      PERFORM 1 FROM public.repos r WHERE r.account_id = acct AND r.id IN (t.public_repo_id, t.rid) ORDER BY r.id FOR UPDATE;
      IF EXISTS (SELECT 1 FROM public.repo_pairing p WHERE p.account_id = acct AND p.repo_id = t.rid)
         OR EXISTS (SELECT 1 FROM public.repo_pairing p JOIN public.repos r ON r.account_id = p.account_id AND r.id IN (t.public_repo_id, t.rid)
                     WHERE p.account_id = acct AND lower(p.code_repo) = lower(r.gh_owner || '/' || r.gh_name))
         OR EXISTS (SELECT 1 FROM public.repo_twins o WHERE o.account_id = acct AND o.state <> 'removed' AND o.id <> t.id AND (o.public_repo_id = t.rid OR o.private_repo_id = t.rid)) THEN
        CONTINUE;
      END IF;
      UPDATE public.repo_twins SET private_repo_id = t.rid, state = 'seeding', updated_at = now()
       WHERE id = t.id AND account_id = acct AND state = 'not_connected' AND private_repo_id IS NULL;
      IF FOUND THEN
        INSERT INTO public.audit_log (account_id, actor, action, payload, created_at)
        VALUES (acct, 'system', 'twin.connected', jsonb_build_object('twin_id', t.id, 'public_repo_id', t.public_repo_id, 'private_repo_id', t.rid, 'from', 'not_connected', 'to', 'seeding'), clock_timestamp());
        n := n + 1;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      -- Any error on one twin (another live twin took the repository between the check and the write, a constraint, a lock) leaves this one not_connected and the loop going.
      NULL;
    END;
  END LOOP;
  RETURN n;
END;
$$;

REVOKE CREATE ON SCHEMA public FROM repo_twins_owner;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE repo_twins_owner FROM CURRENT_USER;
  END IF;
END
$$;
