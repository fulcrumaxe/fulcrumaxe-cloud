-- D#845 ON-19b1: the GitHub account signed in on a machine, as the machine's runner says it (cloud side of the runner identity). Stored per runner beside the other facts of 1122, so the check
-- that lets a project act as a person on GitHub can compare it with the person who clicks. The token never reaches the cloud: the runner reports the numeric id, the login and the token's scope names.
--
--   1. runner_facts gains github_state ('ok' | 'invalid'), github_user_id, github_login, github_scopes and github_reported_at. All NULL: nothing reported (or the machine signed out). 'invalid': the token was
--      refused by GitHub, nothing else is kept. 'ok': id, login and scopes are all set. The scope names are shape-checked here (lowercase words, optionally one colon part, at most 40); the closed list of the names
--      GitHub documents is the report schema's.
--   2. runner_github_identity_record(state, id, login, scopes) writes them for the runner the session names (app.runner_id, set only by the signature-verifying runner middleware), in the shape of 1122's
--      definer: owned by runner_facts_definer, which gains UPDATE on exactly these columns. It answers false (writes nothing) for a runner with no facts row. A NULL state clears the five columns.
--
--   3. repo_github_identity records who consented (the GitHub id) and the machine the project was placed on at that moment, and repo_github_identity_set takes them (2 optional arguments;
--      `app` clears both). The token gate and the start gate compare them with the placed machine's report; a move resets the setting (see the end of this file).
--
-- Numbered 1134 by the Team Lead. Re-check against main right before merging and renumber to stay above its highest.

ALTER TABLE runner_facts
  ADD COLUMN github_state       text CONSTRAINT runner_facts_github_state_check CHECK (github_state IN ('ok', 'invalid')),
  ADD COLUMN github_user_id     bigint CONSTRAINT runner_facts_github_user_id_check CHECK (github_user_id > 0),
  ADD COLUMN github_login       text CONSTRAINT runner_facts_github_login_check CHECK (github_login ~ '^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$'),
  ADD COLUMN github_scopes      text[] CONSTRAINT runner_facts_github_scopes_check CHECK (array_ndims(github_scopes) IS NOT DISTINCT FROM 1 OR github_scopes = '{}'),
  ADD COLUMN github_reported_at timestamptz,
  ADD CONSTRAINT runner_facts_github_shape CHECK (
    (github_state IS NULL AND github_user_id IS NULL AND github_login IS NULL AND github_scopes IS NULL AND github_reported_at IS NULL)
    OR (github_state = 'invalid' AND github_user_id IS NULL AND github_login IS NULL AND github_scopes IS NULL AND github_reported_at IS NOT NULL)
    OR (github_state = 'ok' AND github_user_id IS NOT NULL AND github_login IS NOT NULL AND github_scopes IS NOT NULL AND github_reported_at IS NOT NULL));

GRANT UPDATE (github_state, github_user_id, github_login, github_scopes, github_reported_at) ON runner_facts TO runner_facts_definer;
GRANT SELECT (github_state, github_user_id, github_login, github_scopes, github_reported_at) ON runner_facts TO app_user;

-- ---- ownership bracket (1045's shape) ---------------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'runner_facts_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on runner_facts_definer; cannot ALTER FUNCTION ... OWNER';
    END IF;
    GRANT runner_facts_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO runner_facts_definer;

CREATE FUNCTION runner_github_identity_record(p_state text, p_user_id bigint, p_login text, p_scopes text[])
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  raw  text := COALESCE(current_setting('app.runner_id', true), '');
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'runner_github_identity_record: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- A live runner of an active account, named by the session (as in 1122's platform definer).
  IF acct IS NULL OR NOT account_is_active(acct) OR raw !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR NOT EXISTS (SELECT 1 FROM public.runners r WHERE r.id = raw::uuid AND r.account_id = acct AND r.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'runner_github_identity_record: the session is not a live runner of an active account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_state IS NOT NULL AND p_state NOT IN ('ok', 'invalid') THEN
    RAISE EXCEPTION 'runner_github_identity_record: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_state IS DISTINCT FROM 'ok' AND (p_user_id IS NOT NULL OR p_login IS NOT NULL OR p_scopes IS NOT NULL) THEN
    RAISE EXCEPTION 'runner_github_identity_record: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_state = 'ok' AND (p_user_id IS NULL OR p_login IS NULL OR p_scopes IS NULL OR cardinality(p_scopes) > 40
     OR EXISTS (SELECT 1 FROM unnest(p_scopes) s WHERE s IS NULL OR s !~ '^[a-z_]+(:[a-z_]+)?$')) THEN
    RAISE EXCEPTION 'runner_github_identity_record: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  UPDATE public.runner_facts f
     SET github_state = p_state, github_user_id = p_user_id, github_login = p_login, github_scopes = p_scopes,
         github_reported_at = CASE WHEN p_state IS NULL THEN NULL ELSE clock_timestamp() END
   WHERE f.runner_id = raw::uuid AND f.account_id = acct;
  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION runner_github_identity_record(text, bigint, text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runner_github_identity_record(text, bigint, text, text[]) TO app_user;
ALTER FUNCTION runner_github_identity_record(text, bigint, text, text[]) OWNER TO runner_facts_definer;
REVOKE CREATE ON SCHEMA public FROM runner_facts_definer;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE runner_facts_definer FROM CURRENT_USER;
  END IF;
END
$$;

-- ---- who consented, and for which machine (ON-19b1 fix round) -------------------------------------------------------------
-- The switch to `personal` records the GitHub id of the person who made it and the machine the project was placed on at that moment. Whoever is signed in on a machine is never taken to have agreed:
-- the token gate (engine repo token, engine start) compares the placed machine's reported id with these two columns, and a move to another machine resets the setting to `app` (placement.ts).
-- Both columns are NULL or both set; they are set only while the identity is `personal`. An older 2-argument call leaves them NULL, which the gate treats as no consent.
ALTER TABLE repo_github_identity
  ADD COLUMN consent_github_user_id bigint CONSTRAINT repo_github_identity_consent_uid_check CHECK (consent_github_user_id > 0),
  ADD COLUMN consent_runner_id uuid,
  ADD CONSTRAINT repo_github_identity_consent_shape CHECK ((consent_github_user_id IS NULL) = (consent_runner_id IS NULL) AND (identity = 'personal' OR consent_runner_id IS NULL));
GRANT UPDATE (consent_github_user_id, consent_runner_id) ON repo_github_identity TO repo_identity_definer;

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

DROP FUNCTION repo_github_identity_set(uuid, text);
CREATE FUNCTION repo_github_identity_set(p_repo_id uuid, p_identity text, p_consent_user_id bigint DEFAULT NULL, p_consent_runner_id uuid DEFAULT NULL)
RETURNS TABLE (previous text, changed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct     uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  v_role   text;
  prev     text;
  prev_uid bigint;
  prev_run uuid;
  new_uid  bigint := CASE WHEN p_identity = 'personal' AND p_consent_user_id IS NOT NULL AND p_consent_runner_id IS NOT NULL THEN p_consent_user_id END;
  new_run  uuid   := CASE WHEN p_identity = 'personal' AND p_consent_user_id IS NOT NULL AND p_consent_runner_id IS NOT NULL THEN p_consent_runner_id END;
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
  SELECT i.identity, i.consent_github_user_id, i.consent_runner_id INTO prev, prev_uid, prev_run FROM public.repo_github_identity i WHERE i.account_id = acct AND i.repo_id = p_repo_id FOR UPDATE;
  IF prev IS DISTINCT FROM p_identity OR prev_uid IS DISTINCT FROM new_uid OR prev_run IS DISTINCT FROM new_run THEN
    UPDATE public.repo_github_identity i SET identity = p_identity, consent_github_user_id = new_uid, consent_runner_id = new_run, updated_at = clock_timestamp() WHERE i.account_id = acct AND i.repo_id = p_repo_id;
  END IF;
  RETURN QUERY SELECT prev, prev IS DISTINCT FROM p_identity;
END
$$;
REVOKE ALL ON FUNCTION repo_github_identity_set(uuid, text, bigint, uuid) FROM PUBLIC;
ALTER FUNCTION repo_github_identity_set(uuid, text, bigint, uuid) OWNER TO repo_identity_definer;
GRANT EXECUTE ON FUNCTION repo_github_identity_set(uuid, text, bigint, uuid) TO app_user;

REVOKE CREATE ON SCHEMA public FROM repo_identity_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE repo_identity_definer FROM CURRENT_USER;
  END IF;
END
$$;
