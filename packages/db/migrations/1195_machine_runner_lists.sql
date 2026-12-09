-- D#587 bug 16 (system starts): machine_runner_lists(account, runner, capability), the one fact the system start issuer needs to know whether a start would ever be offered to its machine.
-- The issuer runs as platform_ops, which has no grant on runner_capabilities (row security forced, no policy for it) and none on a runner's stored protocol, so the look it made before signing a start failed with 42501 and
-- the start went out anyway, to expire unseen. This definer is the narrow read: platform_ops only, owned by engine_start_definer (1100). It returns one row for a runner of that account, or none: the protocol the runner stored (0 when it
-- has none yet) and whether the capabilities of its latest hello list the capability asked about. No other column, and no capability list, ever leaves it.
-- engine_start_definer gains a column-only read of runner_capabilities (runner_id, account_id, capabilities) behind a policy that names the role, and of runners.protocol_version (1100 gave it id, account_id, revoked_at behind a policy of its own).
-- Numbered 1195 by the Team Lead; re-check against main right before merging and renumber to stay above its highest. Expand-only: a grant, a policy and a function; nothing is dropped, renamed or narrowed.

GRANT SELECT (runner_id, account_id, capabilities) ON runner_capabilities TO engine_start_definer;
GRANT SELECT (protocol_version) ON runners TO engine_start_definer;
CREATE POLICY engine_start_definer_read ON runner_capabilities FOR SELECT TO engine_start_definer USING (true);

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'engine_start_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on engine_start_definer; cannot create machine_runner_lists';
    END IF;
    GRANT engine_start_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
  GRANT CREATE ON SCHEMA public TO engine_start_definer;
END
$$;

CREATE FUNCTION public.machine_runner_lists(p_account uuid, p_runner uuid, p_capability text)
RETURNS TABLE (protocol integer, listed boolean)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $f$
BEGIN
  IF session_user <> 'platform_ops' OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL OR NULLIF(current_setting('app.user_id', true), '') IS NOT NULL THEN
    RAISE EXCEPTION 'machine_runner_lists: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_account IS NULL OR p_runner IS NULL OR p_capability IS NULL OR length(p_capability) > 64 THEN
    RAISE EXCEPTION 'machine_runner_lists: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
    SELECT COALESCE(r.protocol_version, 0), COALESCE(p_capability = ANY (c.capabilities), false)
      FROM public.runners r
      LEFT JOIN public.runner_capabilities c ON c.account_id = r.account_id AND c.runner_id = r.id
     WHERE r.account_id = p_account AND r.id = p_runner;
END;
$f$;

REVOKE ALL ON FUNCTION public.machine_runner_lists(uuid, uuid, text) FROM PUBLIC;
ALTER FUNCTION public.machine_runner_lists(uuid, uuid, text) OWNER TO engine_start_definer;
GRANT EXECUTE ON FUNCTION public.machine_runner_lists(uuid, uuid, text) TO platform_ops;

DO $$
BEGIN
  EXECUTE 'REVOKE CREATE ON SCHEMA public FROM engine_start_definer';
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE 'REVOKE engine_start_definer FROM CURRENT_USER';
  END IF;
END
$$;
