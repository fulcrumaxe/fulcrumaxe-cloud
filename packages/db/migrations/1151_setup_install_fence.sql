-- D#893 PH-4.4 F2 (FU-397), F4, F5: the setup install role is fenced to its account and to legal phase moves; the identity consent and the PR-closed record trust the session, not arguments. Numbered 1151 by the Team Lead.
--   Independent of 1149 and 1150 (1150 owns the column grants of project_setups and project_drafts; nothing here touches them).
--   F2. setup_install_definer's four permissive UPDATE policies (1072, 1073, 1145, 1148) OR together, so the role could move ANY account's install, await_merge or finish row to any of those phases and states.
--       1148's comment ("... and nowhere else") held only for its own policy, not for the four together. Two controls are added:
--         a. a RESTRICTIVE UPDATE policy: the row must belong to the session's account (app.account_id), unless the login is platform_ops (the reconcile functions are platform_ops-only and cross-account by design).
--            The policy applies to SELECT ... FOR UPDATE too, so a definer function that locks another account's row finds nothing.
--         b. a BEFORE UPDATE trigger, live only while current_user is setup_install_definer (every one of its functions is a SECURITY DEFINER, so that is exactly "inside them"). The phase moves it allows are the ones the functions make:
--              install      -> install | await_merge | finish   (setup_install_pr_record, setup_install_pr_fail, setup_install_pr_claim, setup_install_pr_closed case b)
--              await_merge  -> await_merge | finish             (setup_install_pr_closed, setup_install_merged)
--              finish       -> finish                           (setup_finish_make_due), and inside finish a failed row never becomes unfailed (make_due only pushes a failed row's clock or fails a stale one).
--            Everything else is refused with check_violation. A row policy cannot tie OLD to NEW; a trigger can.
--       setup_finish_make_due (1148's body carried forward): its stale branch now requires account_is_active(acct), like setup_finish_claim (1146), and resets finish_retries to 0 as the claim's own stale failure does.
--       The role gains SELECT and UPDATE of finish_retries (it needs both for that reset).
--   F4. repo_github_identity_set (1137's body carried forward, same signature): for `personal` the consenting GitHub id is the session user's own users.github_user_id and the machine is the repo's live placement; the arguments are kept
--       for the old signature and, when given, must equal those or the call fails 42501. When either cannot be found the record is stored empty, which the binding check treats as no consent (as before). repo_identity_definer gains
--       a read of users.github_user_id (own row only), of project_placements and of runners.revoked_at (the session's account only), each behind a policy.
--   F5. setup_install_pr_closed (1073's body carried forward, same signature and grants): refused with 42501 for a session that carries app.user_id or app.runner_id. Only the webhook's tenant session (no person) may call it. Whether a
--       pull request merged is GitHub's word, carried by the signed webhook; nothing stored cloud-side can confirm it (the install PR is opened by a runner and its merge is only ever learned from that delivery), so the caller's kind is the check.
-- Rollback: restore 1148's setup_finish_make_due, 1073's setup_install_pr_closed and 1137's repo_github_identity_set; DROP TRIGGER setup_install_definer_phase_moves ON project_setups; DROP FUNCTION setup_install_definer_phase_moves();
--   DROP POLICY setup_install_definer_account_fence ON project_setups; DROP POLICY repo_identity_definer_select ON users, project_placements, runners; REVOKE the SELECT grants below and finish_retries from the roles.

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'setup_install_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on setup_install_definer; cannot replace its functions';
    END IF;
    GRANT setup_install_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO setup_install_definer;

-- ---- F2 -------------------------------------------------------------------------------------------------------------------------------------------------
GRANT SELECT (finish_retries), UPDATE (finish_retries) ON project_setups TO setup_install_definer;
CREATE POLICY setup_install_definer_account_fence ON project_setups AS RESTRICTIVE FOR UPDATE TO setup_install_definer
  USING (session_user = 'platform_ops' OR account_id = NULLIF(current_setting('app.account_id', true), '')::uuid)
  WITH CHECK (session_user = 'platform_ops' OR account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

CREATE FUNCTION setup_install_definer_phase_moves() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF current_user <> 'setup_install_definer' THEN
    RETURN NEW;
  END IF;
  IF NEW.account_id IS DISTINCT FROM OLD.account_id OR NEW.repo_id IS DISTINCT FROM OLD.repo_id THEN
    RAISE EXCEPTION 'project_setups: the setup install role cannot move a setup to another account or repo' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT ((OLD.phase = 'install' AND NEW.phase IN ('install', 'await_merge', 'finish'))
          OR (OLD.phase = 'await_merge' AND NEW.phase IN ('await_merge', 'finish'))
          OR (OLD.phase = 'finish' AND NEW.phase = 'finish')) THEN
    RAISE EXCEPTION 'project_setups: the setup install role cannot move a setup from % to %', OLD.phase, NEW.phase USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.phase = 'finish' AND OLD.state = 'failed' AND NEW.state <> 'failed' THEN
    RAISE EXCEPTION 'project_setups: the setup install role cannot clear a failed finish' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION setup_install_definer_phase_moves() FROM PUBLIC;
CREATE TRIGGER setup_install_definer_phase_moves BEFORE UPDATE ON project_setups
  FOR EACH ROW EXECUTE FUNCTION setup_install_definer_phase_moves();

-- setup_finish_make_due: 1148's body with the stale branch fixed (see the head of this file).
CREATE OR REPLACE FUNCTION setup_finish_make_due(p_setup uuid)
RETURNS TABLE (o_result text, o_wait integer)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  usr uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
  s_id uuid; s_state text; s_code text; s_updated timestamptz; s_claim timestamptz; s_at timestamptz; s_win timestamptz; s_cnt integer;
  v_now timestamptz := clock_timestamp();
  v_stale boolean;
  v_failed boolean;
  v_window timestamptz;
  v_count integer;
BEGIN
  IF acct IS NULL OR p_setup IS NULL THEN
    RETURN QUERY SELECT 'none'::text, 0;
    RETURN;
  END IF;
  IF usr IS NULL OR NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = usr AND m.role IN ('owner', 'admin')) THEN
    RAISE EXCEPTION 'setup_finish_make_due: owner or admin only' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT x.id, x.state, x.failure_code, x.updated_at, x.finish_claim_at, x.manual_retry_at, x.manual_retry_window_at, x.manual_retry_count INTO s_id, s_state, s_code, s_updated, s_claim, s_at, s_win, s_cnt
    FROM public.project_setups x WHERE x.account_id = acct AND x.id = p_setup AND x.phase = 'finish' FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'none'::text, 0;
    RETURN;
  END IF;
  -- spacing first: a refused click changes nothing
  IF s_at IS NOT NULL AND v_now - s_at < interval '10 seconds' THEN
    RETURN QUERY SELECT 'too_soon'::text, GREATEST(1, CEIL(EXTRACT(EPOCH FROM (interval '10 seconds' - (v_now - s_at))))::integer);
    RETURN;
  END IF;
  v_failed := s_state = 'failed' AND COALESCE(s_code IN ('seed_failed', 'token_unavailable', 'retries_exhausted'), false);
  v_stale := s_state <> 'failed' AND s_updated < v_now - interval '24 hours' AND (s_claim IS NULL OR s_claim < v_now - interval '10 minutes') AND public.account_is_active(acct);
  IF NOT (v_failed OR v_stale) THEN
    UPDATE public.project_setups x SET manual_retry_at = v_now WHERE x.account_id = acct AND x.id = s_id;
    RETURN QUERY SELECT 'none'::text, 0;
    RETURN;
  END IF;
  -- the cap: 12 clicks that made the finish due again in a 24 hour window
  IF s_win IS NULL OR v_now - s_win >= interval '24 hours' THEN
    v_window := v_now;
    v_count := 0;
  ELSE
    v_window := s_win;
    v_count := s_cnt;
  END IF;
  IF v_count >= 12 THEN
    RETURN QUERY SELECT 'capped'::text, 0;
    RETURN;
  END IF;
  IF v_stale THEN
    UPDATE public.project_setups x SET sub_step = 'seed', state = 'failed', failure_code = 'retries_exhausted', failure_reason = NULL, failure_at = v_now - interval '7 hours', finish_tries = LEAST(x.finish_tries, 95), finish_retries = 0,
           manual_retry_at = v_now, manual_retry_window_at = v_window, manual_retry_count = v_count + 1
     WHERE x.account_id = acct AND x.id = s_id;
  ELSE
    UPDATE public.project_setups x SET failure_at = LEAST(x.failure_at, v_now - interval '7 hours'), finish_tries = LEAST(x.finish_tries, 95),
           manual_retry_at = v_now, manual_retry_window_at = v_window, manual_retry_count = v_count + 1
     WHERE x.account_id = acct AND x.id = s_id;
  END IF;
  RETURN QUERY SELECT 'due'::text, 0;
END;
$$;


-- F5: setup_install_pr_closed, 1073's body with the session check.
CREATE OR REPLACE FUNCTION setup_install_pr_closed(p_repo uuid, p_pr integer, p_merged boolean, p_head_ref text)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  s_id uuid;
BEGIN
  -- F5: only the signed webhook's system session may say a pull request was merged. A person's session (app.user_id set) or a runner's (app.runner_id set) is refused, so a member cannot move a setup to finish by claiming the merge.
  IF NULLIF(current_setting('app.user_id', true), '') IS NOT NULL OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL THEN
    RAISE EXCEPTION 'setup_install_pr_closed: the webhook session only' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF acct IS NULL OR p_repo IS NULL OR p_pr IS NULL OR p_pr < 1 OR p_merged IS NULL OR p_head_ref IS NULL OR p_head_ref !~ '^fx/engine-install-[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$' THEN
    RETURN 'none';
  END IF;
  -- (a) the pull request the step recorded
  SELECT x.id INTO s_id FROM public.project_setups x
   WHERE x.account_id = acct AND x.repo_id = p_repo AND x.phase = 'await_merge' AND x.install_pr = p_pr
     AND EXISTS (SELECT 1 FROM public.machine_jobs j WHERE j.account_id = acct AND j.setup_id = x.id AND j.attempt = x.attempt AND j.kind = 'project_setup' AND j.job #>> '{job,args,branch}' = p_head_ref)
   FOR UPDATE;
  IF FOUND THEN
    IF p_merged THEN
      UPDATE public.project_setups x SET phase = 'finish', sub_step = 'pr_merged', state = 'ok', failure_code = NULL, failure_reason = NULL, failure_at = NULL, updated_at = now() WHERE x.account_id = acct AND x.id = s_id;
      RETURN 'finished';
    END IF;
    UPDATE public.project_setups x SET state = 'failed', failure_code = 'pr_closed', failure_reason = NULL, failure_at = COALESCE(x.failure_at, now()), updated_at = now()
     WHERE x.account_id = acct AND x.id = s_id AND (x.state <> 'failed' OR x.failure_code IS DISTINCT FROM 'pr_closed');
    RETURN 'failed';
  END IF;
  -- (b) closed or merged before the step recorded the number
  SELECT x.id INTO s_id FROM public.project_setups x
   WHERE x.account_id = acct AND x.repo_id = p_repo AND x.phase = 'install' AND x.sub_step = 'push' AND x.state = 'ok' AND x.install_head_sha IS NOT NULL AND x.install_pr IS NULL
     AND EXISTS (SELECT 1 FROM public.machine_jobs j WHERE j.account_id = acct AND j.setup_id = x.id AND j.attempt = x.attempt AND j.kind = 'project_setup' AND j.state = 'delivered' AND j.job #>> '{job,args,branch}' = p_head_ref)
   FOR UPDATE;
  IF FOUND THEN
    UPDATE public.project_setups x SET install_pr_closed_number = p_pr, install_pr_closed_merged = p_merged WHERE x.account_id = acct AND x.id = s_id;
    RETURN 'recorded';
  END IF;
  RETURN 'none';
END;
$$;


REVOKE CREATE ON SCHEMA public FROM setup_install_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE setup_install_definer FROM CURRENT_USER;
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'repo_identity_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on repo_identity_definer; cannot replace its functions';
    END IF;
    GRANT repo_identity_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO repo_identity_definer;
-- ---- F4 -------------------------------------------------------------------------------------------------------------------------------------------------
GRANT SELECT (id, github_user_id) ON users TO repo_identity_definer;
GRANT SELECT (account_id, repo_id, runner_id) ON project_placements TO repo_identity_definer;
GRANT SELECT (id, account_id, revoked_at) ON runners TO repo_identity_definer;
CREATE POLICY repo_identity_definer_select ON users FOR SELECT TO repo_identity_definer
  USING (id = NULLIF(current_setting('app.user_id', true), '')::uuid AND EXISTS (SELECT 1 FROM public.account_members m WHERE m.user_id = users.id AND m.account_id = NULLIF(current_setting('app.account_id', true), '')::uuid));
CREATE POLICY repo_identity_definer_select ON project_placements FOR SELECT TO repo_identity_definer USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY repo_identity_definer_select ON runners FOR SELECT TO repo_identity_definer USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

-- F4: repo_github_identity_set, 1137's body with the consent taken from the session.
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
  new_uid  bigint;
  new_run  uuid;
  usr      uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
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
  -- F4: the consent record is the session's, not the caller's: the GitHub id is the session user's own and the machine is the repo's live placement. A passed argument stays only for the old signature: when given it must match, else 42501.
  IF p_identity = 'personal' THEN
    SELECT u.github_user_id INTO new_uid FROM public.users u WHERE u.id = usr;
    SELECT pl.runner_id INTO new_run FROM public.project_placements pl JOIN public.runners rn ON rn.account_id = pl.account_id AND rn.id = pl.runner_id AND rn.revoked_at IS NULL WHERE pl.account_id = acct AND pl.repo_id = p_repo_id;
    IF new_uid IS NULL OR new_run IS NULL THEN
      new_uid := NULL;
      new_run := NULL;
    END IF;
    IF (p_consent_user_id IS NOT NULL AND p_consent_user_id IS DISTINCT FROM new_uid) OR (p_consent_runner_id IS NOT NULL AND p_consent_runner_id IS DISTINCT FROM new_run) THEN
      RAISE EXCEPTION 'repo_github_identity_set: the consent does not match the session user and the placed machine' USING ERRCODE = 'insufficient_privilege';
    END IF;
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
REVOKE CREATE ON SCHEMA public FROM repo_identity_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE repo_identity_definer FROM CURRENT_USER;
  END IF;
END
$$;
