-- D#893 PH-4.5-F3 + FU-391 + FU-393: the person's "Retry finishing" click is limited in the database, and a setup that went stale runs its pass in the same click. Numbered 1148 by the Team Lead.
--   Before: the route called setup_finish_make_due (1145/1146) BEFORE its ten second spacing check, and that check was a per-instance memory map. A refused click still reset the backoff and the 96-pass cap, and clicks
--   spread over instances were not spaced at all. A finish that could never succeed (Discussions off) therefore never stopped, and each pass spends the installation's GitHub rate limit.
--   1. project_setups gains manual_retry_at (when the last accepted click came), manual_retry_window_at and manual_retry_count (clicks that made a failed or stale finish due again in the current 24 hour window).
--   2. setup_finish_make_due(setup) is made again and now returns one row (o_result, o_wait), not a boolean:
--        `too_soon`  an accepted click was less than 10 seconds ago: nothing is changed (o_wait is the seconds to wait);
--        `capped`    12 clicks already made it due in the window (24 hours from the first): nothing is changed. 12 is one every two hours for a day: enough for a person who fixes the cause (turns Discussions on, reinstalls
--                    the app) and tries after each step; it keeps the passes it can start to a dozen a day per setup, each a few GitHub calls, where before there was no bound;
--        `due`       a failed finish (seed_failed, token_unavailable, retries_exhausted) is moved past its backoff and capped at 95 tries, as before, and the click is counted;
--        `none`      nothing to make due (the setup is not failed with one of those codes, or is another account's): the click is still spaced and recorded, so it cannot be used to spin passes either.
--      A setup that sat at finish, unfailed and unleased, for more than 24 hours (the bound setup_finish_claim of 1146 applies on the next tick) is recorded as failed `retries_exhausted` by this click and made due in the
--      same statement, so the pass the route starts takes it (FU-393); it counts as a due click too.
--      The spacing and the cap are checked first, under the row lock, so two clicks from two instances cannot both pass. A refused click writes nothing.
--   3. setup_install_definer gains SELECT of finish_claim_at, SELECT and UPDATE of the three new columns, and a policy that lets it move an unfailed finish row to failed (the stale case).
-- Same owner and grants as 1145 (setup_install_definer, EXECUTE for app_user alone).
-- Rollback: restore 1146's setup_finish_make_due (DROP FUNCTION setup_finish_make_due(uuid) first); DROP POLICY setup_install_definer_finish_stale_update ON project_setups;
--   REVOKE SELECT (finish_claim_at, manual_retry_at, manual_retry_window_at, manual_retry_count), UPDATE (manual_retry_at, manual_retry_window_at, manual_retry_count) ON project_setups FROM setup_install_definer;
--   ALTER TABLE project_setups DROP COLUMN manual_retry_at, DROP COLUMN manual_retry_window_at, DROP COLUMN manual_retry_count.

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'setup_install_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on setup_install_definer; cannot ALTER FUNCTION ... OWNER TO setup_install_definer';
    END IF;
    GRANT setup_install_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO setup_install_definer;

ALTER TABLE project_setups
  ADD COLUMN manual_retry_at timestamptz,
  ADD COLUMN manual_retry_window_at timestamptz,
  ADD COLUMN manual_retry_count smallint NOT NULL DEFAULT 0 CONSTRAINT project_setups_manual_retry_count_check CHECK (manual_retry_count BETWEEN 0 AND 12);

GRANT SELECT (finish_claim_at, manual_retry_at, manual_retry_window_at, manual_retry_count) ON project_setups TO setup_install_definer;
GRANT UPDATE (manual_retry_at, manual_retry_window_at, manual_retry_count) ON project_setups TO setup_install_definer;
-- 1145's policy covers a row that is already failed. This one lets the definer take an unfailed finish row to failed (the stale case) and nowhere else: the check holds phase and state.
CREATE POLICY setup_install_definer_finish_stale_update ON project_setups FOR UPDATE TO setup_install_definer USING (phase = 'finish' AND state <> 'failed') WITH CHECK (phase = 'finish' AND state = 'failed');

DROP FUNCTION setup_finish_make_due(uuid);
CREATE FUNCTION setup_finish_make_due(p_setup uuid)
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
  v_stale := s_state <> 'failed' AND s_updated < v_now - interval '24 hours' AND (s_claim IS NULL OR s_claim < v_now - interval '10 minutes');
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
    UPDATE public.project_setups x SET sub_step = 'seed', state = 'failed', failure_code = 'retries_exhausted', failure_reason = NULL, failure_at = v_now - interval '7 hours', finish_tries = LEAST(x.finish_tries, 95),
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

REVOKE ALL ON FUNCTION setup_finish_make_due(uuid) FROM PUBLIC;
ALTER FUNCTION setup_finish_make_due(uuid) OWNER TO setup_install_definer;
GRANT EXECUTE ON FUNCTION setup_finish_make_due(uuid) TO app_user;

REVOKE CREATE ON SCHEMA public FROM setup_install_definer;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE setup_install_definer FROM CURRENT_USER;
  END IF;
END
$$;
