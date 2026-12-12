-- Forge workspace apps FA-16a: the person's side of an app backend install. 1170 made the installer's sealed secret store and said "FA-16 writes"; this is the write, the read of which names are set, and the machine
-- list with the isolation verdict for each machine. Nothing here reads a secret value back: no function returns the sealed column, and the plaintext never reaches the database (the route seals it first, under the machine KEK,
-- bound to the account, the install and the name).
--
--   app_install_secret_set(app, install, name, sealed)   the install id is the one the value was sealed for; a different current install is app_not_installed. An owner or admin stores or replaces one secret of the app's installed version. The name must be one the installed version declares and must pass the name rules the start
--                                              applies. Writes one audit row that carries the name and never the value. A replace is the same call; uninstall already removes the rows (the install's delete cascades).
--   app_install_secret_status(app)              the secret names the installed version declares and whether each has a value: names and a boolean, nothing else.
--   app_backend_status(app)                     where the app's backend runs and what the runner last reported (closed state and code), the wanted state and generation, whether the machine is gone (revoked) and
--                                              the isolation verdict now, and the newest job's kind and state: the health tile and the deploy progress. No secret, no free text.
--   app_backend_machines(app)                   the account's live machines with the isolation verdict for this app, from 1170's table, derived now from our own rows (no argument carries a fact). Creates nothing.
-- app_audit gains the action 'secret_set'. The four functions are owned by 1170's app_backend_definer, which gains INSERT and UPDATE on app_install_secrets (still no SELECT on the sealed column), the account_id column
-- SELECT on it, the name column of apps (for the audit row), and INSERT on app_audit; each is limited to the session's account by row policy.
--
-- Numbered 1216 by the Team Lead. Expand-only. Rollback: DROP the three functions, DROP the three policies, REVOKE the grants, restore the app_audit action check without 'secret_set' (after deleting those rows).

ALTER TABLE app_audit DROP CONSTRAINT app_audit_action_check;
ALTER TABLE app_audit ADD CONSTRAINT app_audit_action_check CHECK (action IN ('app_created', 'version_uploaded', 'installed', 'version_approved', 'version_rejected', 'scope_revoked', 'uninstalled', 'app_deleted', 'secret_set'));

GRANT SELECT (account_id) ON app_install_secrets TO app_backend_definer;
GRANT SELECT (name) ON apps TO app_backend_definer;
GRANT INSERT, UPDATE ON app_install_secrets TO app_backend_definer;
GRANT INSERT ON app_audit TO app_backend_definer;
CREATE POLICY app_backend_definer_write ON app_install_secrets FOR INSERT TO app_backend_definer WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY app_backend_definer_update ON app_install_secrets FOR UPDATE TO app_backend_definer USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid) WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY app_backend_definer_audit ON app_audit FOR INSERT TO app_backend_definer WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'app_backend_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on app_backend_definer; cannot ALTER FUNCTION ... OWNER TO it';
    END IF;
    GRANT app_backend_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO app_backend_definer;

CREATE FUNCTION app_install_secret_set(p_app uuid, p_install uuid, p_name text, p_sealed bytea)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  usr  uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
  inst uuid; nm text;
BEGIN
  IF session_user = 'platform_ops' OR acct IS NULL OR usr IS NULL OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL OR NOT public.account_is_active(acct)
     OR NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = usr AND m.role IN ('owner', 'admin')) THEN
    RAISE EXCEPTION 'app_install_secret_set: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_name IS NULL OR p_sealed IS NULL OR octet_length(p_sealed) = 0 OR octet_length(p_sealed) > 16384 THEN RAISE EXCEPTION 'app_install_secret_set: invalid argument' USING ERRCODE = 'invalid_parameter_value'; END IF;
  IF p_name !~ '^[A-Z][A-Z0-9_]{0,63}$' OR p_name ~* '^(PATH|HOME|USER|SHELL|TMPDIR|HTTP_PROXY|HTTPS_PROXY|NO_PROXY|ALL_PROXY)$' OR p_name ~* '^(NODE_|LD_|DYLD_|FX_|SSL_|NPM_)' THEN RAISE EXCEPTION 'secret_name_refused'; END IF;
  SELECT i.id, a.name INTO inst, nm FROM public.apps a JOIN public.app_installs i ON i.app_id = a.id AND i.account_id = a.account_id WHERE a.id = p_app AND a.account_id = acct;
  IF inst IS NULL OR inst IS DISTINCT FROM p_install THEN RAISE EXCEPTION 'app_not_installed'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('app_backend:' || inst::text, 0));
  IF NOT EXISTS (SELECT 1 FROM public.app_installs i JOIN public.app_versions v ON v.id = i.version_id AND v.account_id = i.account_id, jsonb_array_elements(COALESCE(v.manifest -> 'backend' -> 'secrets', '[]')) s
                  WHERE i.id = inst AND s ->> 'name' = p_name) THEN
    RAISE EXCEPTION 'secret_not_declared';
  END IF;
  UPDATE public.app_install_secrets x SET sealed = p_sealed WHERE x.install_id = inst AND x.name = p_name AND x.account_id = acct;
  IF NOT FOUND THEN
    INSERT INTO public.app_install_secrets (install_id, account_id, name, sealed) VALUES (inst, acct, p_name, p_sealed);
  END IF;
  INSERT INTO public.app_audit (account_id, app_id, app_name, action, actor, detail) VALUES (acct, p_app, nm, 'secret_set', usr, jsonb_build_object('name', p_name));
END $$;

CREATE FUNCTION app_install_secret_status(p_app uuid)
RETURNS TABLE (o_name text, o_set boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  usr  uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
  inst uuid;
BEGIN
  IF session_user = 'platform_ops' OR acct IS NULL OR usr IS NULL OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL OR NOT public.account_is_active(acct)
     OR NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = usr AND m.role IN ('owner', 'admin')) THEN
    RAISE EXCEPTION 'app_install_secret_status: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT i.id INTO inst FROM public.apps a JOIN public.app_installs i ON i.app_id = a.id AND i.account_id = a.account_id WHERE a.id = p_app AND a.account_id = acct;
  IF inst IS NULL THEN RAISE EXCEPTION 'app_not_installed'; END IF;
  RETURN QUERY
    SELECT d.n, EXISTS (SELECT 1 FROM public.app_install_secrets x WHERE x.install_id = inst AND x.name = d.n)
      FROM (SELECT DISTINCT s ->> 'name' AS n FROM public.app_installs i JOIN public.app_versions v ON v.id = i.version_id AND v.account_id = i.account_id, jsonb_array_elements(COALESCE(v.manifest -> 'backend' -> 'secrets', '[]')) s WHERE i.id = inst) d
     ORDER BY d.n;
END $$;

CREATE FUNCTION app_backend_machines(p_app uuid)
RETURNS TABLE (o_runner uuid, o_isolation text, o_microvm boolean, o_projects integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  usr  uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
  inst uuid;
BEGIN
  IF session_user = 'platform_ops' OR acct IS NULL OR usr IS NULL OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL OR NOT public.account_is_active(acct)
     OR NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = usr AND m.role IN ('owner', 'admin')) THEN
    RAISE EXCEPTION 'app_backend_machines: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT i.id INTO inst FROM public.apps a JOIN public.app_installs i ON i.app_id = a.id AND i.account_id = a.account_id WHERE a.id = p_app AND a.account_id = acct;
  IF inst IS NULL THEN RAISE EXCEPTION 'app_not_installed'; END IF;
  RETURN QUERY
    SELECT r.id, public.app_backend_isolation(inst, r.id),
           EXISTS (SELECT 1 FROM public.runner_facts f WHERE f.account_id = acct AND f.runner_id = r.id AND f.sandbox_engine = 'microvm'),
           (SELECT count(*)::integer FROM public.project_placements pl WHERE pl.account_id = acct AND pl.runner_id = r.id)
      FROM public.runners r WHERE r.account_id = acct AND r.revoked_at IS NULL ORDER BY r.id;
END $$;

CREATE FUNCTION app_backend_status(p_app uuid)
RETURNS TABLE (o_runner uuid, o_desired text, o_generation integer, o_state text, o_code text, o_reported_at timestamptz, o_machine_gone boolean, o_isolation text, o_job_kind text, o_job_state text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  usr  uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
  inst uuid;
BEGIN
  IF session_user = 'platform_ops' OR acct IS NULL OR usr IS NULL OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL OR NOT public.account_is_active(acct)
     OR NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = usr AND m.role IN ('owner', 'admin')) THEN
    RAISE EXCEPTION 'app_backend_status: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT i.id INTO inst FROM public.apps a JOIN public.app_installs i ON i.app_id = a.id AND i.account_id = a.account_id WHERE a.id = p_app AND a.account_id = acct;
  IF inst IS NULL THEN RAISE EXCEPTION 'app_not_installed'; END IF;
  RETURN QUERY
    SELECT b.runner_id, b.desired, b.generation, b.reported_state, b.reported_code, b.reported_at,
           NOT EXISTS (SELECT 1 FROM public.runners r WHERE r.id = b.runner_id AND r.account_id = acct AND r.revoked_at IS NULL),
           public.app_backend_isolation(inst, b.runner_id),
           j.kind, j.state
      FROM public.app_backends b
      LEFT JOIN LATERAL (SELECT x.kind, x.state FROM public.machine_jobs x WHERE x.install_id = inst AND x.account_id = acct ORDER BY x.issued_at DESC, x.id DESC LIMIT 1) j ON true
     WHERE b.install_id = inst AND b.account_id = acct;
END $$;

REVOKE ALL ON FUNCTION app_install_secret_set(uuid, uuid, text, bytea), app_install_secret_status(uuid), app_backend_machines(uuid), app_backend_status(uuid) FROM PUBLIC;
ALTER FUNCTION app_install_secret_set(uuid, uuid, text, bytea) OWNER TO app_backend_definer;
ALTER FUNCTION app_install_secret_status(uuid) OWNER TO app_backend_definer;
ALTER FUNCTION app_backend_machines(uuid) OWNER TO app_backend_definer;
ALTER FUNCTION app_backend_status(uuid) OWNER TO app_backend_definer;
GRANT EXECUTE ON FUNCTION app_install_secret_set(uuid, uuid, text, bytea), app_install_secret_status(uuid), app_backend_machines(uuid), app_backend_status(uuid) TO app_user;
REVOKE CREATE ON SCHEMA public FROM app_backend_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE 'REVOKE app_backend_definer FROM CURRENT_USER';
  END IF;
END
$$;
