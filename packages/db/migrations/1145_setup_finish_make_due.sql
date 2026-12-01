-- D#845 FU-390: "Retry finishing". setup_finish_claim (1085/1120) takes a failed finish only fifteen minutes after failure_at and only while finish_tries < 96, so a person's retry right after a
--   failure (or after the 96th) started a pass that found nothing. setup_finish_make_due(p_setup) makes ONE setup of the caller's account due now: for a setup at phase finish whose state is failed with
--   failure_code seed_failed, it moves failure_at back past the fifteen minute backoff and caps finish_tries at 95, so the claim takes it on the next pass. It touches nothing else (no phase, no claim lease:
--   a pass in flight keeps its lease and the retry then finds nothing to do). A setup of another account, at another phase, or not failed is untouched and answers false.
-- Called from the session's own transaction (app.account_id and app.user_id set), like setup_install_merged (1120): owner or admin only, owned by setup_install_definer, EXECUTE for app_user alone.
--   The role gains SELECT and UPDATE on project_setups.finish_tries (it already reads phase, state, failure_code, failure_at and updates failure_at).
-- Rollback: DROP FUNCTION setup_finish_make_due(uuid); DROP POLICY setup_install_definer_finish_update ON project_setups; REVOKE SELECT (finish_tries), UPDATE (finish_tries) ON project_setups FROM setup_install_definer.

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

GRANT SELECT (finish_tries) ON project_setups TO setup_install_definer;
GRANT UPDATE (finish_tries) ON project_setups TO setup_install_definer;
-- The role's existing UPDATE policies cover the install and await_merge phases only; this one lets it touch a FAILED finish row and keeps it there (the check holds phase and state as they are).
CREATE POLICY setup_install_definer_finish_update ON project_setups FOR UPDATE TO setup_install_definer USING (phase = 'finish' AND state = 'failed') WITH CHECK (phase = 'finish' AND state = 'failed');

CREATE FUNCTION setup_finish_make_due(p_setup uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  usr uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
  v_id uuid;
BEGIN
  IF acct IS NULL OR p_setup IS NULL THEN
    RETURN false;
  END IF;
  IF usr IS NULL OR NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = usr AND m.role IN ('owner', 'admin')) THEN
    RAISE EXCEPTION 'setup_finish_make_due: owner or admin only' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT x.id INTO v_id FROM public.project_setups x
   WHERE x.account_id = acct AND x.id = p_setup AND x.phase = 'finish' AND x.state = 'failed' AND x.failure_code = 'seed_failed' FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  UPDATE public.project_setups x SET failure_at = LEAST(x.failure_at, now() - interval '16 minutes'), finish_tries = LEAST(x.finish_tries, 95) WHERE x.account_id = acct AND x.id = v_id;
  RETURN true;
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
