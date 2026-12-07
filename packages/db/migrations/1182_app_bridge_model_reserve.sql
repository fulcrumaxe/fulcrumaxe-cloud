-- Forge artifact model call (D#934 AR-04): an atomic reservation for each `model.call`, so the daily cap holds under concurrent calls.
--
--   app_bridge_reserve_model_call(user, install, bundle, op, cap)
--       Under an advisory transaction lock keyed on the account and the APP (not the install, so a reinstall does not reset the count), counts the app's reservation rows
--       for that op in the last 24 hours and, only when the count is under `cap`, inserts one reservation row (phase `dispatched`, outcome `started`, the same row a write op
--       leaves before it runs) and returns its id. At the cap, or for an install that is not the session account's own, it returns NULL and writes nothing. A reservation
--       counts whatever the call does next (sent, failed, or refused before sending), so the count only ever errs toward fewer calls. The caller commits the transaction before
--       it makes the request, which releases the lock with the row visible to the next caller.
--
-- The existing phase and outcome CHECKs already allow `dispatched` / `started`; nothing is widened. Same owner, grants and search_path as 1171's functions (app_bridge_definer,
-- EXECUTE to app_user and platform_ops; it already holds SELECT and INSERT on app_bridge_calls and SELECT on the catalogue tables through the account's own policies).
-- The user is the caller's own, as for app_bridge_audit.
--
-- Expand-only. Rollback: DROP FUNCTION app_bridge_reserve_model_call(uuid, uuid, text, text, integer).

CREATE FUNCTION app_bridge_reserve_model_call(p_user uuid, p_install uuid, p_bundle text, p_op text, p_cap integer)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  aid uuid;
  nm text;
  n integer;
  rid bigint;
BEGIN
  IF acct IS NULL THEN RAISE EXCEPTION 'app_bridge_reserve_model_call: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  IF p_user IS NULL THEN RAISE EXCEPTION 'app_bridge_reserve_model_call: no user' USING ERRCODE = 'invalid_parameter_value'; END IF;
  IF p_op IS NULL OR char_length(p_op) NOT BETWEEN 3 AND 64 OR p_op !~ '^[a-z][a-z_]*(\.[A-Za-z][A-Za-z_]*)+$' THEN
    RAISE EXCEPTION 'app_bridge_reserve_model_call: invalid op' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_cap IS NULL OR p_cap < 1 THEN RAISE EXCEPTION 'app_bridge_reserve_model_call: invalid cap' USING ERRCODE = 'invalid_parameter_value'; END IF;
  SELECT a.id, a.name INTO aid, nm FROM public.app_installs i JOIN public.apps a ON a.id = i.app_id AND a.account_id = acct WHERE i.id = p_install AND i.account_id = acct;
  IF aid IS NULL THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('app_bridge_reserve:' || acct::text || ':' || aid::text || ':' || p_op, 0));
  SELECT count(*)::integer INTO n FROM public.app_bridge_calls c
    WHERE c.account_id = acct AND c.app_id = aid AND c.op = p_op AND c.phase = 'dispatched' AND c.at > now() - interval '24 hours';
  IF n >= p_cap THEN RETURN NULL; END IF;
  INSERT INTO public.app_bridge_calls (account_id, user_id, app_id, install_id, app_name, bundle_sha256, op, phase, outcome)
  VALUES (acct, p_user, aid, p_install, nm, p_bundle, p_op, 'dispatched', 'started') RETURNING id INTO rid;
  RETURN rid;
END $$;

REVOKE ALL ON FUNCTION app_bridge_reserve_model_call(uuid, uuid, text, text, integer) FROM PUBLIC;

-- Ownership bracket as in 1171.
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'app_bridge_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on app_bridge_definer; cannot ALTER FUNCTION ... OWNER TO it';
    END IF;
    GRANT app_bridge_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
  GRANT CREATE ON SCHEMA public TO app_bridge_definer;
END
$$;
ALTER FUNCTION app_bridge_reserve_model_call(uuid, uuid, text, text, integer) OWNER TO app_bridge_definer;
GRANT EXECUTE ON FUNCTION app_bridge_reserve_model_call(uuid, uuid, text, text, integer) TO app_user, platform_ops;
REVOKE CREATE ON SCHEMA public FROM app_bridge_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE app_bridge_definer FROM CURRENT_USER;
  END IF;
END
$$;
