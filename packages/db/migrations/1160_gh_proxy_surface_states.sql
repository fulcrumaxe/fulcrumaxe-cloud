-- D#893 engine workspace separation, PR-5c (FU-487): the gh-proxy can ask whether the pipeline surface is on for the account that owns a sandbox's run.
--
-- Why: the proxy's database login (run_binding_resolver) holds no table or column grant, so it cannot read surface_settings / account_surfaces (1154), and the run
-- resolve_sandbox_run answers carries no account id. In a production environment an engine-only account's sandbox could therefore still use the proxy. Granting the
-- group SELECT on the surface tables would break its "reads nothing" guarantee (pinned by two tests), and changing resolve_sandbox_run's return type would restate a
-- function earlier tests pin, so this is a new definer, the shape 0834 and 0908 use for the same reason.
--
-- What: resolve_sandbox_surface_states(p_sandbox_name) answers the raw layers of the run's own account, in the shape of surface_states() plus the account id:
--   (account_id, surface_key, env_state, account_state)
-- One row per surface key that has an environment row or an override for that account. When there are none, one row with only account_id set (so the caller can tell
-- "a run exists and every surface is at its catalogue default" from "no run"). No row at all when the name does not resolve. The layering (account over environment over
-- catalogue default) stays in packages/features; this file does not repeat it.
--
-- The account comes from the run alone: exactly one LIVE agent_runs row (pending, running, paused; the rule 0707 uses) carries the name. Nothing is an argument but the
-- opaque sandbox name taken from the verified OIDC claim, so no caller can ask about another account. The function sets app.account_id for its own transaction to that
-- account (as 0908 does) and puts the previous value back, so the account_surfaces row policy of its owner shows that account's overrides and no other account's.
--
-- Privileges: a NEW role, sandbox_surface_definer (NOLOGIN, no members), owns the function. Column SELECT on exactly what the body reads:
--   agent_runs        account_id, status, sandbox_name
--   surface_settings  surface_key, state
--   account_surfaces  account_id, surface_key, state
-- plus a row policy of its own on each (agent_runs and surface_settings: all rows; account_surfaces: only the session's app.account_id). EXECUTE: run_binding_resolver and
-- nobody else. It writes nothing, and refuses a platform_ops login like its siblings. platform_ops and app_user gain nothing.
--
-- Expand-only: a role, a function, column grants and three policies. Numbered above 1159 (in flight); re-check against main right before merging.
-- Rollback: DROP FUNCTION resolve_sandbox_surface_states(text); DROP the three policies; REVOKE the column grants; DROP ROLE sandbox_surface_definer. If this deploy is
-- reverted the proxy stops calling it.

DO $$
DECLARE
  n text := 'sandbox_surface_definer';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = n) THEN
    EXECUTE format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', n);
  END IF;
  IF (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('ALTER ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', n);
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = n AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) THEN
    RAISE EXCEPTION 'role % still has a privileged attribute', n;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO sandbox_surface_definer;
GRANT SELECT (account_id, status, sandbox_name) ON agent_runs TO sandbox_surface_definer;
GRANT SELECT (surface_key, state) ON surface_settings TO sandbox_surface_definer;
GRANT SELECT (account_id, surface_key, state) ON account_surfaces TO sandbox_surface_definer;

CREATE POLICY sandbox_surface_definer_select ON agent_runs FOR SELECT TO sandbox_surface_definer USING (true);
CREATE POLICY sandbox_surface_definer_select ON surface_settings FOR SELECT TO sandbox_surface_definer USING (true);
CREATE POLICY sandbox_surface_definer_select ON account_surfaces FOR SELECT TO sandbox_surface_definer
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

CREATE FUNCTION resolve_sandbox_surface_states(p_sandbox_name text)
RETURNS TABLE (account_id uuid, surface_key text, env_state text, account_state text)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_account uuid;
  v_prev    text;
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'resolve_sandbox_surface_states: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_sandbox_name IS NULL OR p_sandbox_name = '' THEN
    RETURN;
  END IF;

  -- The account comes from the run alone: exactly one live run carries the name.
  SELECT a.account_id INTO v_account
    FROM public.agent_runs a
   WHERE a.sandbox_name = p_sandbox_name
     AND a.status IN ('pending', 'running', 'paused')
     AND (SELECT count(*) FROM public.agent_runs b WHERE b.sandbox_name = p_sandbox_name AND b.status IN ('pending', 'running', 'paused')) = 1;
  IF v_account IS NULL THEN
    RETURN;
  END IF;

  v_prev := current_setting('app.account_id', true);
  PERFORM set_config('app.account_id', v_account::text, true);

  RETURN QUERY
  WITH s AS (
    SELECT k.surface_key AS s_key, e.state AS s_env, o.state AS s_acct
      FROM (
        SELECT e1.surface_key FROM public.surface_settings e1
        UNION
        SELECT o1.surface_key FROM public.account_surfaces o1 WHERE o1.account_id = v_account
      ) k
      LEFT JOIN public.surface_settings e ON e.surface_key = k.surface_key
      LEFT JOIN public.account_surfaces o ON o.surface_key = k.surface_key AND o.account_id = v_account
  )
  SELECT v_account, s.s_key, s.s_env, s.s_acct FROM s
  UNION ALL
  SELECT v_account, NULL::text, NULL::text, NULL::text WHERE NOT EXISTS (SELECT 1 FROM s)
  ORDER BY 2;

  PERFORM set_config('app.account_id', COALESCE(v_prev, ''), true);
END;
$$;

-- ---- ownership bracket (the shape 0908 used) ------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_auth_members m
      WHERE m.roleid = 'sandbox_surface_definer'::regrole AND m.member = current_user::regrole AND m.admin_option
    ) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on sandbox_surface_definer; cannot ALTER FUNCTION ... OWNER TO sandbox_surface_definer';
    END IF;
    GRANT sandbox_surface_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO sandbox_surface_definer;

REVOKE ALL ON FUNCTION resolve_sandbox_surface_states(text) FROM PUBLIC;
ALTER FUNCTION resolve_sandbox_surface_states(text) OWNER TO sandbox_surface_definer;
-- EXECUTE is granted after the transfer: changing an owner rewrites the ACL entries that named the old one.
GRANT EXECUTE ON FUNCTION resolve_sandbox_surface_states(text) TO run_binding_resolver;

REVOKE CREATE ON SCHEMA public FROM sandbox_surface_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE sandbox_surface_definer FROM CURRENT_USER;
  END IF;
END
$$;
