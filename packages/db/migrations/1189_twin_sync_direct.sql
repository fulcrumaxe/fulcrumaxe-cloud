-- D#845 TR-8a: a twin in two_repo mode syncs DIRECTLY: one non-force commit on the twin's default branch, with no sync branch and no pull request. This is the cloud's half; the job variant and the runner come after it.
--
--   1. repo_twins.sync_warning        the one non-fatal word a direct sync can leave on the card, `public_file_at_private_path` (the public repository has a file where the twin keeps a private one; the file is skipped, never written).
--   2. twin_sync_issue                restated (1111's) with a `direct` variant. A job whose signed args carry `mode: direct` is only issued for a twin in two_repo mode and a PR-branch job only for any other mode (`wrong_mode`).
--                                     A direct job names the twin's default branch as `args.branch` (any plain branch name), the public sha the twin was last synced to as `args.synced` (it must be the row's own) and carries no `paths`.
--   3. twin_sync_head_record          restated: the push of a direct job completes the sync (the public tip becomes the anchor, `sync_head` stays empty, so the twin is never `job_live` waiting for a check that does not exist).
--   4. twin_sync_progress_record      restated with one more closed, transient failure code, `conflict` (a non-private path of the twin's default branch differs from what was last synced: nothing is pushed, the twin stays ready).
--   5. twin_sync_warning_record       the runner's report of the warning above, through the job lock, for a direct job only.
--   6. twin_sync_issue, back-off      the tick's session is not given a direct job (`backoff`) for six hours after a `conflict`: a twin-side edit that stays does not make the sweep fetch the public repository on the person's machine every
--                                     work lease. A person's own session is never held back (they may have just fixed the edit), and a later conflict starts the six hours again (it stamps `failure_at`).
--   7. twin_publish_issue             restated (1110's) with one gate: a twin in two_repo mode is not published (`wrong_mode`), whatever the caller checked a moment before. The cloud's own check is in TypeScript; this is the database's.
-- All of them stay owned by machine_jobs_owner. Numbered 1189 by the Team Lead. Re-check against main right before merging.
-- Rollback: restore 1111's three functions and 1110's twin_publish_issue, DROP FUNCTION twin_sync_warning_record(uuid, uuid, text), DROP COLUMN sync_warning.

ALTER TABLE repo_twins ADD COLUMN sync_warning text CONSTRAINT repo_twins_sync_warning_check CHECK (sync_warning IS NULL OR sync_warning = 'public_file_at_private_path');

DO $$
DECLARE
  owner_name text := (SELECT pg_get_userbyid(p.proowner) FROM pg_proc p WHERE p.oid = 'public.twin_sync_issue(uuid, uuid, jsonb, timestamptz, timestamptz)'::regprocedure);
  super boolean := (SELECT rolsuper FROM pg_roles WHERE rolname = current_user);
BEGIN
  IF owner_name IS DISTINCT FROM 'machine_jobs_owner' THEN
    RAISE EXCEPTION 'twin_sync_issue is owned by %, not machine_jobs_owner', owner_name;
  END IF;
  IF NOT super THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = owner_name::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on %; cannot restate the twin sync functions', owner_name;
    END IF;
    EXECUTE format('GRANT %I TO CURRENT_USER WITH INHERIT TRUE, SET TRUE', owner_name);
  END IF;
  EXECUTE format('GRANT CREATE ON SCHEMA public TO %I', owner_name);
  EXECUTE format('GRANT SELECT (mode, failure_code, failure_at) ON repo_twins TO %I', owner_name);
  EXECUTE format('GRANT UPDATE (sync_warning) ON repo_twins TO %I', owner_name);

  -- 1111's twin_sync_issue, with the direct variant. o_result adds `wrong_mode` (a direct job for a twin that is not in two_repo mode, or the reverse) and `backoff` (the tick's session, a direct job, within six hours of a `conflict`).
  CREATE OR REPLACE FUNCTION public.twin_sync_issue(p_twin uuid, p_job uuid, p_env jsonb, p_issued_at timestamptz, p_expires_at timestamptz) RETURNS TABLE (o_result text, o_attempt integer)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $f$
  DECLARE
    acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
    usr  uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
    j    jsonb := p_env -> 'job';
    t    record;
    pub  record;
    prv  record;
    v_setup uuid;
    v_runner uuid;
    v_attempt integer;
    v_direct boolean := COALESCE(j #>> '{args,mode}', '') = 'direct';
  BEGIN
    IF session_user = 'platform_ops' OR acct IS NULL OR NOT public.account_is_active(acct) OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL
       OR (usr IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = usr AND m.role IN ('owner', 'admin'))) THEN
      RAISE EXCEPTION 'twin_sync_issue: refused' USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT x.id, x.public_repo_id, x.private_repo_id, x.state, x.synced_public_sha, x.sync_pr, x.sync_head, x.mode, x.failure_code, x.failure_at, x.overlay_globs, x.install_paths, x.binary_globs, x.identifier_rules_path, x.plan_data_rules_path
      INTO t FROM public.repo_twins x WHERE x.id = p_twin AND x.account_id = acct FOR UPDATE;
    IF NOT FOUND THEN RETURN QUERY SELECT 'not_found', NULL::integer; RETURN; END IF;
    IF t.state <> 'ready' OR t.private_repo_id IS NULL OR t.synced_public_sha IS NULL THEN RETURN QUERY SELECT 'bad_state', NULL::integer; RETURN; END IF;
    IF (t.mode = 'two_repo') IS DISTINCT FROM v_direct THEN RETURN QUERY SELECT 'wrong_mode', NULL::integer; RETURN; END IF;
    IF t.sync_pr IS NOT NULL THEN RETURN QUERY SELECT 'sync_open', NULL::integer; RETURN; END IF;
    -- Back-off: a conflict is a lasting condition (a twin-side edit), so the tick's own session waits six hours from the last one before a direct job is issued again; a person's session is never held back.
    IF v_direct AND usr IS NULL AND t.failure_code = 'conflict' AND t.failure_at > now() - interval '6 hours' THEN RETURN QUERY SELECT 'backoff', NULL::integer; RETURN; END IF;
    SELECT r.gh_repo_id::text AS gid, r.gh_owner AS o, r.gh_name AS n INTO pub FROM public.repos r WHERE r.account_id = acct AND r.id = t.public_repo_id;
    SELECT r.gh_repo_id::text AS gid, r.gh_owner AS o, r.gh_name AS n INTO prv FROM public.repos r WHERE r.account_id = acct AND r.id = t.private_repo_id;
    IF pub.o IS NULL OR pub.n IS NULL OR prv.o IS NULL OR prv.n IS NULL THEN RETURN QUERY SELECT 'repo_unnamed', NULL::integer; RETURN; END IF;
    SELECT s.id INTO v_setup FROM public.project_setups s WHERE s.account_id = acct AND s.repo_id = t.private_repo_id ORDER BY s.created_at DESC, s.id LIMIT 1;
    IF v_setup IS NULL THEN RETURN QUERY SELECT 'no_setup', NULL::integer; RETURN; END IF;
    SELECT pl.runner_id INTO v_runner FROM public.project_placements pl JOIN public.runners rn ON rn.account_id = pl.account_id AND rn.id = pl.runner_id AND rn.revoked_at IS NULL WHERE pl.account_id = acct AND pl.repo_id = t.private_repo_id;
    IF v_runner IS NULL THEN RETURN QUERY SELECT 'not_placed', NULL::integer; RETURN; END IF;
    -- Live: any job of the twin's repository still issued or running, or a finished sync whose pushed head has not been checked or turned into a pull request yet.
    IF EXISTS (SELECT 1 FROM public.machine_jobs x WHERE x.account_id = acct AND x.repo_id = t.private_repo_id AND x.state IN ('issued', 'delivered'))
       OR (t.sync_head IS NOT NULL AND EXISTS (SELECT 1 FROM public.machine_jobs x WHERE x.account_id = acct AND x.repo_id = t.private_repo_id AND x.kind = 'twin_sync' AND x.state = 'done')) THEN
      RETURN QUERY SELECT 'job_live', NULL::integer; RETURN;
    END IF;
    IF j #>> '{kind}' IS DISTINCT FROM 'twin_sync' OR j #>> '{job_id}' IS DISTINCT FROM p_job::text OR j #>> '{runner_id}' IS DISTINCT FROM v_runner::text OR j #>> '{setup_id}' IS DISTINCT FROM v_setup::text
       OR j #>> '{requires_engine}' IS DISTINCT FROM 'any' OR j #>> '{repo_gh_id}' IS DISTINCT FROM prv.gid OR j #>> '{args,twin_id}' IS DISTINCT FROM p_twin::text
       OR j #>> '{args,private,gh_id}' IS DISTINCT FROM prv.gid OR j #>> '{args,private,owner}' IS DISTINCT FROM prv.o OR j #>> '{args,private,name}' IS DISTINCT FROM prv.n
       OR j #>> '{args,public,gh_id}' IS DISTINCT FROM pub.gid OR j #>> '{args,public,owner}' IS DISTINCT FROM pub.o OR j #>> '{args,public,name}' IS DISTINCT FROM pub.n
       OR j #>> '{args,public,tip}' !~ '^[0-9a-f]{40}$' OR j #>> '{args,private,base}' !~ '^[0-9a-f]{40}$' OR prv.gid = pub.gid
       OR ((j #> '{args,mode}') IS NOT NULL AND NOT v_direct)
       OR (NOT v_direct AND j #>> '{args,branch}' IS DISTINCT FROM 'fx/twin-sync-' || substr(j #>> '{args,public,tip}', 1, 12))
       -- a direct job names the twin's default branch (any plain branch name), the public sha the twin was last synced to (the row's own), and no paths
       OR (v_direct AND (jsonb_typeof(j #> '{args,branch}') IS DISTINCT FROM 'string' OR length(j #>> '{args,branch}') NOT BETWEEN 1 AND 255 OR (j #>> '{args,branch}') ~ '[\x00-\x20\x7f~^:?*\[\\]'
                         OR j #>> '{args,synced}' IS DISTINCT FROM t.synced_public_sha OR (j #> '{args,paths}') IS NOT NULL))
       OR j #> '{args,private_set}' IS DISTINCT FROM jsonb_build_object('overlay_globs', t.overlay_globs, 'install_paths', t.install_paths, 'blob_globs', t.binary_globs, 'identifier_rules_path', t.identifier_rules_path, 'plan_data_rules_path', t.plan_data_rules_path)
       -- the paths: 1 to 200, each a string and a plain relative path (no empty, `.`, `..` or `.git` segment, no control character or backslash, at most 1024 characters), none twice
       OR (NOT v_direct AND (jsonb_typeof(j #> '{args,paths}') IS DISTINCT FROM 'array' OR jsonb_array_length(j #> '{args,paths}') NOT BETWEEN 1 AND 200
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(j #> '{args,paths}') e
                   WHERE jsonb_typeof(e) <> 'string' OR length(e #>> '{}') > 1024 OR (e #>> '{}') !~ '^[^/\\[:cntrl:]]+(/[^/\\[:cntrl:]]+)*$'
                      OR EXISTS (SELECT 1 FROM unnest(string_to_array(e #>> '{}', '/')) s WHERE s IN ('.', '..') OR lower(s) = '.git'))
       OR (SELECT count(DISTINCT e) FROM jsonb_array_elements_text(j #> '{args,paths}') e) <> jsonb_array_length(j #> '{args,paths}')))
       THEN
      RAISE EXCEPTION 'twin_sync_issue: not a twin_sync job of this twin' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF j #>> '{args,public,tip}' = t.synced_public_sha THEN RETURN QUERY SELECT 'in_sync', NULL::integer; RETURN; END IF;
    SELECT COALESCE(max(x.attempt), 0) + 1 INTO v_attempt FROM public.machine_jobs x WHERE x.account_id = acct AND x.setup_id = v_setup;
    INSERT INTO public.machine_jobs (id, account_id, runner_id, repo_id, setup_id, kind, job, attempt, issued_at, expires_at) VALUES (p_job, acct, v_runner, t.private_repo_id, v_setup, 'twin_sync', p_env, v_attempt, p_issued_at, p_expires_at);
    UPDATE public.repo_twins SET sync_head = NULL, sync_verified_at = NULL, sync_warning = NULL, updated_at = now() WHERE id = t.id AND account_id = acct;
    RETURN QUERY SELECT 'ok', v_attempt;
  END;
  $f$;


  CREATE OR REPLACE FUNCTION public.twin_sync_head_record(p_setup uuid, p_job uuid, p_head text) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $f$
  DECLARE
    acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
    l record;
  BEGIN
    IF p_head IS NULL OR p_head !~ '^[0-9a-f]{40}$' THEN RETURN false; END IF;
    SELECT * INTO l FROM public.twin_sync_job_lock(p_setup, p_job);
    IF l.o_result <> 'ok' OR NOT l.o_pushed THEN RETURN false; END IF;
    IF EXISTS (SELECT 1 FROM public.machine_jobs x WHERE x.id = p_job AND x.account_id = acct AND x.job #>> '{job,args,mode}' = 'direct') THEN
      -- a direct sync is complete at the push: the twin's default branch is the commit and the public tip is the new anchor, so there is no head to verify and no pull request to open
      UPDATE public.repo_twins t SET synced_public_sha = x.job #>> '{job,args,public,tip}', sync_head = NULL, sync_verified_at = NULL, failure_code = NULL, failure_reason = NULL, failure_at = NULL, updated_at = now()
        FROM public.machine_jobs x WHERE t.id = l.o_twin AND t.account_id = acct AND x.id = p_job AND x.account_id = acct;
    ELSE
      UPDATE public.repo_twins SET sync_head = p_head, sync_verified_at = NULL, updated_at = now() WHERE id = l.o_twin AND account_id = acct;
    END IF;
    UPDATE public.machine_jobs SET state = 'done', ended_at = now() WHERE id = p_job AND account_id = acct AND state = 'delivered';
    RETURN FOUND;
  END;
  $f$;


  CREATE OR REPLACE FUNCTION public.twin_sync_progress_record(p_setup uuid, p_job uuid, p_seq integer, p_sub_step text, p_state text, p_code text, p_reason text) RETURNS TABLE (o_result text, o_repo_id uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $f$
  DECLARE
    acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
    v_code text := CASE WHEN p_state = 'failed' THEN NULLIF(split_part(p_code, ':', 1), '') END;
    v_transient boolean;
    l record;
  BEGIN
    IF p_seq IS NULL OR p_seq < 0 OR p_sub_step IS NULL OR p_sub_step NOT IN ('twin_fetch', 'push') OR p_state IS NULL OR p_state NOT IN ('started', 'ok', 'failed', 'skipped')
       OR (p_state = 'failed') IS DISTINCT FROM (v_code IS NOT NULL)
       OR (v_code IS NOT NULL AND v_code NOT IN ('bad_input', 'private_path_change', 'no_changes', 'sync_unsafe_path', 'public_unavailable', 'public_tip_moved', 'private_tip_moved', 'pairing_changed', 'twin_fetch_failed',
            'twin_too_large', 'branch_exists', 'push_failed', 'conflict', 'kind_unsupported', 'engine_unsupported'))
       OR (p_reason IS NOT NULL AND (v_code IS NULL OR p_reason !~ '^[a-z][a-z0-9_]{0,31}$')) THEN
      RAISE EXCEPTION 'twin_sync_progress_record: invalid argument' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_transient := v_code IN ('public_unavailable', 'public_tip_moved', 'private_tip_moved', 'pairing_changed', 'twin_fetch_failed', 'push_failed', 'conflict', 'kind_unsupported', 'engine_unsupported');
    SELECT * INTO l FROM public.twin_sync_job_lock(p_setup, p_job);
    IF l.o_result <> 'ok' THEN RETURN QUERY SELECT l.o_result, NULL::uuid; RETURN; END IF;
    IF p_seq <= COALESCE(l.o_last_seq, -1) THEN RETURN QUERY SELECT 'seq', NULL::uuid; RETURN; END IF;
    UPDATE public.machine_jobs SET last_seq = p_seq, last_progress_at = now(),
           state = CASE WHEN v_code = 'no_changes' THEN 'done' WHEN p_state = 'failed' THEN 'failed' ELSE state END,
           ended_at = CASE WHEN p_state = 'failed' THEN now() END
     WHERE id = p_job AND account_id = acct;
    IF v_code = 'no_changes' THEN
      UPDATE public.repo_twins t SET synced_public_sha = x.job #>> '{job,args,public,tip}', sync_head = NULL, sync_verified_at = NULL, failure_code = NULL, failure_reason = NULL, failure_at = NULL, updated_at = now()
        FROM public.machine_jobs x WHERE t.id = l.o_twin AND t.account_id = acct AND x.id = p_job AND x.account_id = acct;
    ELSIF v_code IS NOT NULL THEN
      UPDATE public.repo_twins SET state = CASE WHEN v_transient THEN state ELSE 'refused' END, failure_code = v_code, failure_reason = p_reason, failure_at = now(), updated_at = now() WHERE id = l.o_twin AND account_id = acct;
    END IF;
    RETURN QUERY SELECT 'ok', l.o_private_repo;
  END;
  $f$;

  -- 1110's twin_publish_issue, with one more answer: `wrong_mode` for a twin in two_repo mode (D#845 TR-8: it is not published).
  CREATE OR REPLACE FUNCTION public.twin_publish_issue(p_twin uuid, p_job uuid, p_env jsonb, p_issued_at timestamptz, p_expires_at timestamptz) RETURNS TABLE (o_result text, o_attempt integer)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $f$
  DECLARE
    acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
    usr  uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
    j    jsonb := p_env -> 'job';
    t    record;
    pub  record;
    prv  record;
    v_setup uuid;
    v_runner uuid;
    v_attempt integer;
  BEGIN
    IF session_user = 'platform_ops' OR acct IS NULL OR NOT public.account_is_active(acct) OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL
       OR (usr IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = usr AND m.role IN ('owner', 'admin'))) THEN
      RAISE EXCEPTION 'twin_publish_issue: refused' USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT x.id, x.public_repo_id, x.private_repo_id, x.state, x.mode, x.published_private_sha, x.publish_pr, x.publish_head, x.overlay_globs, x.install_paths, x.binary_globs, x.identifier_rules_path, x.plan_data_rules_path
      INTO t FROM public.repo_twins x WHERE x.id = p_twin AND x.account_id = acct FOR UPDATE;
    IF NOT FOUND THEN RETURN QUERY SELECT 'not_found', NULL::integer; RETURN; END IF;
    -- A twin in two_repo mode is not published (its sync is direct and its changes stay on its own repository), whatever the caller read a moment ago.
    IF t.mode = 'two_repo' THEN RETURN QUERY SELECT 'wrong_mode', NULL::integer; RETURN; END IF;
    IF t.state <> 'ready' OR t.private_repo_id IS NULL OR t.published_private_sha IS NULL THEN RETURN QUERY SELECT 'bad_state', NULL::integer; RETURN; END IF;
    IF t.publish_pr IS NOT NULL THEN RETURN QUERY SELECT 'publish_open', NULL::integer; RETURN; END IF;
    SELECT r.gh_repo_id::text AS gid, r.gh_owner AS o, r.gh_name AS n INTO pub FROM public.repos r WHERE r.account_id = acct AND r.id = t.public_repo_id;
    SELECT r.gh_repo_id::text AS gid, r.gh_owner AS o, r.gh_name AS n INTO prv FROM public.repos r WHERE r.account_id = acct AND r.id = t.private_repo_id;
    IF pub.o IS NULL OR pub.n IS NULL OR prv.o IS NULL OR prv.n IS NULL THEN RETURN QUERY SELECT 'repo_unnamed', NULL::integer; RETURN; END IF;
    -- The twin's setup (the newest; the phase does not matter to a publish) and the live machine it is placed on.
    SELECT s.id INTO v_setup FROM public.project_setups s WHERE s.account_id = acct AND s.repo_id = t.private_repo_id ORDER BY s.created_at DESC, s.id LIMIT 1;
    IF v_setup IS NULL THEN RETURN QUERY SELECT 'no_setup', NULL::integer; RETURN; END IF;
    SELECT pl.runner_id INTO v_runner FROM public.project_placements pl JOIN public.runners rn ON rn.account_id = pl.account_id AND rn.id = pl.runner_id AND rn.revoked_at IS NULL WHERE pl.account_id = acct AND pl.repo_id = t.private_repo_id;
    IF v_runner IS NULL THEN RETURN QUERY SELECT 'not_placed', NULL::integer; RETURN; END IF;
    -- Live: any job of the twin's repository still issued or running, or a finished publish whose pull request has not been checked yet.
    IF EXISTS (SELECT 1 FROM public.machine_jobs x WHERE x.account_id = acct AND x.repo_id = t.private_repo_id AND x.state IN ('issued', 'delivered'))
       OR (t.publish_head IS NOT NULL AND EXISTS (SELECT 1 FROM public.machine_jobs x WHERE x.account_id = acct AND x.repo_id = t.private_repo_id AND x.kind = 'twin_publish' AND x.state = 'done')) THEN
      RETURN QUERY SELECT 'job_live', NULL::integer; RETURN;
    END IF;
    IF j #>> '{kind}' IS DISTINCT FROM 'twin_publish' OR j #>> '{job_id}' IS DISTINCT FROM p_job::text OR j #>> '{runner_id}' IS DISTINCT FROM v_runner::text OR j #>> '{setup_id}' IS DISTINCT FROM v_setup::text
       OR j #>> '{requires_engine}' IS DISTINCT FROM 'any' OR j #>> '{repo_gh_id}' IS DISTINCT FROM prv.gid OR j #>> '{args,twin_id}' IS DISTINCT FROM p_twin::text
       OR j #>> '{args,private,gh_id}' IS DISTINCT FROM prv.gid OR j #>> '{args,private,owner}' IS DISTINCT FROM prv.o OR j #>> '{args,private,name}' IS DISTINCT FROM prv.n
       OR j #>> '{args,public,gh_id}' IS DISTINCT FROM pub.gid OR j #>> '{args,public,owner}' IS DISTINCT FROM pub.o OR j #>> '{args,public,name}' IS DISTINCT FROM pub.n
       OR j #>> '{args,public,tip}' !~ '^[0-9a-f]{40}$' OR j #>> '{args,private,base}' IS DISTINCT FROM t.published_private_sha
       OR j #>> '{args,private,head}' !~ '^[0-9a-f]{40}$' OR j #>> '{args,private,head}' = t.published_private_sha OR prv.gid = pub.gid
       OR j #>> '{args,branch}' IS DISTINCT FROM 'fx/publish-' || substr(j #>> '{args,private,head}', 1, 12)
       OR j #> '{args,private_set}' IS DISTINCT FROM jsonb_build_object('overlay_globs', t.overlay_globs, 'install_paths', t.install_paths, 'blob_globs', t.binary_globs, 'identifier_rules_path', t.identifier_rules_path, 'plan_data_rules_path', t.plan_data_rules_path) THEN
      RAISE EXCEPTION 'twin_publish_issue: not a twin_publish job of this twin' USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT COALESCE(max(x.attempt), 0) + 1 INTO v_attempt FROM public.machine_jobs x WHERE x.account_id = acct AND x.setup_id = v_setup;
    INSERT INTO public.machine_jobs (id, account_id, runner_id, repo_id, setup_id, kind, job, attempt, issued_at, expires_at) VALUES (p_job, acct, v_runner, t.private_repo_id, v_setup, 'twin_publish', p_env, v_attempt, p_issued_at, p_expires_at);
    UPDATE public.repo_twins SET publish_head = NULL, updated_at = now() WHERE id = t.id AND account_id = acct;
    RETURN QUERY SELECT 'ok', v_attempt;
  END;
  $f$;

  -- The runner's report of the warning, in the transaction of the report that carries it and before the push is reported done. A direct job only (the job lock's: this runner's own delivered, current job). Answers ok | invalid | not_found | superseded | not_active.
  CREATE FUNCTION public.twin_sync_warning_record(p_setup uuid, p_job uuid, p_code text) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $f$
  DECLARE
    acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
    l record;
  BEGIN
    IF p_code IS DISTINCT FROM 'public_file_at_private_path' THEN RETURN 'invalid'; END IF;
    SELECT * INTO l FROM public.twin_sync_job_lock(p_setup, p_job);
    IF l.o_result <> 'ok' THEN RETURN l.o_result; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.machine_jobs x WHERE x.id = p_job AND x.account_id = acct AND x.job #>> '{job,args,mode}' = 'direct') THEN RETURN 'invalid'; END IF;
    UPDATE public.repo_twins SET sync_warning = p_code, updated_at = now() WHERE id = l.o_twin AND account_id = acct;
    RETURN 'ok';
  END;
  $f$;

  REVOKE ALL ON FUNCTION public.twin_sync_warning_record(uuid, uuid, text) FROM PUBLIC;
  EXECUTE format('ALTER FUNCTION public.twin_sync_warning_record(uuid, uuid, text) OWNER TO %I', owner_name);
  GRANT EXECUTE ON FUNCTION public.twin_sync_warning_record(uuid, uuid, text) TO app_user;
  -- A transfer rewrites the ACL entries that named the old owner, so the restated functions' EXECUTE is stated again (the same grants as 1111's).
  GRANT EXECUTE ON FUNCTION public.twin_sync_issue(uuid, uuid, jsonb, timestamptz, timestamptz) TO app_user;
  GRANT EXECUTE ON FUNCTION public.twin_publish_issue(uuid, uuid, jsonb, timestamptz, timestamptz) TO app_user;
  GRANT EXECUTE ON FUNCTION public.twin_sync_head_record(uuid, uuid, text) TO app_user;
  GRANT EXECUTE ON FUNCTION public.twin_sync_progress_record(uuid, uuid, integer, text, text, text, text) TO app_user;

  EXECUTE format('REVOKE CREATE ON SCHEMA public FROM %I', owner_name);
  IF NOT super THEN
    EXECUTE format('REVOKE %I FROM CURRENT_USER', owner_name);
  END IF;
END
$$;
