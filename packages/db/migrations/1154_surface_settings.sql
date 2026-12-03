-- D#893 engine workspace separation, PR-2: where the product surfaces' state is stored. Nothing reads these tables yet (the readers, the route gates and the
-- shell come in later changes), so this file changes no behaviour.
--
-- A surface is a part of the product (engine, pipeline, memory, ...) that the platform turns on or off. This is a launch gate the platform owns, NOT the
-- customer opt-in of account_features (0611): a tenant can never write it, and an account in onboarding can read it (no account_is_active() in the read policy).
--
--   surface_settings(surface_key PK, state, changed_by_staff, reason, changed_at)
--       The environment level. Each environment has its own database, so "per environment" is simply the rows of this database. An absent row means the
--       catalogue default for the deploy environment (packages/features/src/surfaces.ts). One row per key: the primary key is the uniqueness the resolver relies on
--       (it takes the last row for a key, so a duplicate would make the answer depend on row order).
--   account_surfaces(account_id, surface_key, state, changed_by_staff, reason, changed_at), PRIMARY KEY (account_id, surface_key)
--       Per-account overrides (a beta customer on production, an engine-only test account on staging). One row per (account, key). Deleted with the account.
--
--   surface_key is checked against the same ten keys as SURFACE_KEYS in packages/features/src/surfaces.ts (the check is a list, because the database cannot import
--   code; packages/db/test/surface-settings.pg.test.ts compares the two and fails when they drift). `engine` is always on, so a row can never turn it off.
--
-- Reads: the one read path is surface_states() (below); the column grants are kept as well. app_user may SELECT only (surface_key, state) of the environment table and (account_id, surface_key, state) of its OWN account's overrides; platform_ops
-- may SELECT the same columns of every row (cron and webhook paths work across accounts and the unauthenticated paths check the environment level). Who changed
-- a setting and why stay out of both. No tenant role holds a write privilege.
--
--   surface_states()  SECURITY DEFINER, STABLE, owned by surface_definer (a NOLOGIN role of its own that reads only these columns). It returns raw rows
--       (surface_key, env_state, account_state) for every key that has an environment row or an override for the session's own account (app.account_id; the
--       account is never an argument, so no caller can ask for another account's rows). With no account set it returns the environment rows only. The layering
--       (account over environment over catalogue default) stays in packages/features. EXECUTE: app_user and platform_ops only.
--
-- Writes: four SECURITY DEFINER functions owned by ops_owner, EXECUTE for ops_console only (0941's capacity_settings_write is the pattern). Each takes the acting
-- staff member from ops_current_staff() (never from an argument), requires a reason, takes an advisory lock per key so a replay reads the right "previous" state,
-- writes a staff_audit_log row for every change, and the account functions also write the tenant-visible audit_log row through audit_write_staff (which
-- needs no allowlist entry: it takes any lowercase action name and stamps the staff actor). A no-change request (clearing a setting that is not there) writes
-- nothing and answers false. Turning a setting off or clearing it stops new starts only; it deletes no data.
--   ops_set_surface(key, state, reason) / ops_clear_surface(key, reason)                       environment level
--   ops_set_account_surface(account, key, state, reason) / ops_clear_account_surface(account, key, reason)   one account
--
-- Expand-only: two new tables, one role and five new functions. Numbered above 1153 and sorting after 1152 and 1153; re-check against main right before merging.
-- Rollback: DROP FUNCTION the five functions, DROP TABLE account_surfaces, surface_settings (nothing else references them).

CREATE TABLE surface_settings (
  surface_key      text        NOT NULL,
  state            text        NOT NULL,
  changed_by_staff uuid        NOT NULL REFERENCES platform_staff (id),
  reason           text        NOT NULL,
  changed_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT surface_settings_pkey PRIMARY KEY (surface_key),
  CONSTRAINT surface_settings_key_check CHECK (surface_key IN ('engine', 'pipeline', 'assistant', 'memory', 'sitekit', 'partners', 'vercel', 'developer_api', 'hosted_plans', 'compute')),
  CONSTRAINT surface_settings_state_check CHECK (state IN ('on', 'off')),
  CONSTRAINT surface_settings_engine_always_on CHECK (surface_key <> 'engine' OR state = 'on'),
  CONSTRAINT surface_settings_reason_check CHECK (btrim(reason) <> '' AND char_length(reason) <= 1000)
);

CREATE TABLE account_surfaces (
  account_id       uuid        NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  surface_key      text        NOT NULL,
  state            text        NOT NULL,
  changed_by_staff uuid        NOT NULL REFERENCES platform_staff (id),
  reason           text        NOT NULL,
  changed_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT account_surfaces_pkey PRIMARY KEY (account_id, surface_key),
  CONSTRAINT account_surfaces_key_check CHECK (surface_key IN ('engine', 'pipeline', 'assistant', 'memory', 'sitekit', 'partners', 'vercel', 'developer_api', 'hosted_plans', 'compute')),
  CONSTRAINT account_surfaces_state_check CHECK (state IN ('on', 'off')),
  CONSTRAINT account_surfaces_engine_always_on CHECK (surface_key <> 'engine' OR state = 'on'),
  CONSTRAINT account_surfaces_reason_check CHECK (btrim(reason) <> '' AND char_length(reason) <= 1000)
);

ALTER TABLE surface_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE surface_settings FORCE ROW LEVEL SECURITY;
ALTER TABLE account_surfaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_surfaces FORCE ROW LEVEL SECURITY;
REVOKE ALL ON surface_settings, account_surfaces FROM PUBLIC;

-- Reads. The environment rows are the same for everyone, so the policy is true; an account's overrides are visible to that account's session only.
GRANT SELECT (surface_key, state) ON surface_settings TO app_user, platform_ops;
GRANT SELECT (account_id, surface_key, state) ON account_surfaces TO app_user, platform_ops;
CREATE POLICY app_user_read ON surface_settings FOR SELECT TO app_user USING (true);
CREATE POLICY platform_ops_read ON surface_settings FOR SELECT TO platform_ops USING (true);
CREATE POLICY app_user_read ON account_surfaces FOR SELECT TO app_user
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY platform_ops_read ON account_surfaces FOR SELECT TO platform_ops USING (true);

-- The writer's whole reach: these columns, and nothing on any other table beyond what 0801 already gave it (staff_audit_log and audit_log inserts).
GRANT SELECT (surface_key, state), INSERT (surface_key, state, changed_by_staff, reason), UPDATE (state, changed_by_staff, reason, changed_at), DELETE ON surface_settings TO ops_owner;
GRANT SELECT (account_id, surface_key, state), INSERT (account_id, surface_key, state, changed_by_staff, reason), UPDATE (state, changed_by_staff, reason, changed_at), DELETE ON account_surfaces TO ops_owner;
CREATE POLICY ops_owner_read ON surface_settings FOR SELECT TO ops_owner USING (true);
CREATE POLICY ops_owner_insert ON surface_settings FOR INSERT TO ops_owner WITH CHECK (true);
CREATE POLICY ops_owner_update ON surface_settings FOR UPDATE TO ops_owner USING (true) WITH CHECK (true);
CREATE POLICY ops_owner_delete ON surface_settings FOR DELETE TO ops_owner USING (true);
CREATE POLICY ops_owner_read ON account_surfaces FOR SELECT TO ops_owner USING (true);
CREATE POLICY ops_owner_insert ON account_surfaces FOR INSERT TO ops_owner WITH CHECK (true);
CREATE POLICY ops_owner_update ON account_surfaces FOR UPDATE TO ops_owner USING (true) WITH CHECK (true);
CREATE POLICY ops_owner_delete ON account_surfaces FOR DELETE TO ops_owner USING (true);

-- ---------------------------------------------------------------------
-- The read definer: NOLOGIN, no members (0941's capacity_queue_definer shape), column grants for exactly what surface_states() reads.
-- ---------------------------------------------------------------------
DO $$
DECLARE
  n text := 'surface_definer';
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
GRANT USAGE ON SCHEMA public TO surface_definer;
GRANT SELECT (surface_key, state) ON surface_settings TO surface_definer;
GRANT SELECT (account_id, surface_key, state) ON account_surfaces TO surface_definer;
CREATE POLICY surface_definer_read ON surface_settings FOR SELECT TO surface_definer USING (true);
CREATE POLICY surface_definer_read ON account_surfaces FOR SELECT TO surface_definer
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

CREATE FUNCTION surface_states()
RETURNS TABLE (surface_key text, env_state text, account_state text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT k.surface_key, e.state, a.state
    FROM (
      SELECT s.surface_key FROM public.surface_settings s
      UNION
      SELECT o.surface_key FROM public.account_surfaces o WHERE o.account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
    ) k
    LEFT JOIN public.surface_settings e ON e.surface_key = k.surface_key
    LEFT JOIN public.account_surfaces a ON a.surface_key = k.surface_key AND a.account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
   ORDER BY k.surface_key;
$$;
REVOKE ALL ON FUNCTION surface_states() FROM PUBLIC;

-- ---------------------------------------------------------------------
-- Functions. Ownership bracket as in 0941: a non-superuser migrator needs SET on ops_owner for ALTER FUNCTION ... OWNER TO, and ops_owner holds CREATE on public
-- only for that transfer. Both are reset at the end.
-- ---------------------------------------------------------------------
CREATE FUNCTION ops_set_surface(p_surface_key text, p_state text, p_reason text)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  who  uuid := public.ops_current_staff();
  prev text;
BEGIN
  IF p_state IS NULL OR p_state NOT IN ('on', 'off') THEN
    RAISE EXCEPTION 'ops_set_surface: state must be on or off' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' OR char_length(p_reason) > 1000 THEN
    RAISE EXCEPTION 'ops_set_surface: a reason of 1 to 1000 characters is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('surface_settings:' || coalesce(p_surface_key, ''), 0));
  SELECT state INTO prev FROM public.surface_settings WHERE surface_key = p_surface_key;
  IF prev IS NULL THEN
    INSERT INTO public.surface_settings (surface_key, state, changed_by_staff, reason) VALUES (p_surface_key, p_state, who, btrim(p_reason));
  ELSE
    UPDATE public.surface_settings SET state = p_state, changed_by_staff = who, reason = btrim(p_reason), changed_at = now() WHERE surface_key = p_surface_key;
  END IF;
  INSERT INTO public.staff_audit_log (staff_id, account_id, action, reason, payload)
  VALUES (who, NULL, 'surface.environment_set', btrim(p_reason), jsonb_build_object('surface_key', p_surface_key, 'state', p_state, 'previous', prev));
  RETURN p_state;
END $$;

CREATE FUNCTION ops_clear_surface(p_surface_key text, p_reason text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  who  uuid := public.ops_current_staff();
  prev text;
BEGIN
  IF p_reason IS NULL OR btrim(p_reason) = '' OR char_length(p_reason) > 1000 THEN
    RAISE EXCEPTION 'ops_clear_surface: a reason of 1 to 1000 characters is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('surface_settings:' || coalesce(p_surface_key, ''), 0));
  DELETE FROM public.surface_settings WHERE surface_key = p_surface_key RETURNING state INTO prev;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  INSERT INTO public.staff_audit_log (staff_id, account_id, action, reason, payload)
  VALUES (who, NULL, 'surface.environment_cleared', btrim(p_reason), jsonb_build_object('surface_key', p_surface_key, 'previous', prev));
  RETURN true;
END $$;

CREATE FUNCTION ops_set_account_surface(p_account_id uuid, p_surface_key text, p_state text, p_reason text)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  who  uuid := public.ops_current_staff();
  prev text;
BEGIN
  IF p_account_id IS NULL THEN
    RAISE EXCEPTION 'ops_set_account_surface: an account id is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_state IS NULL OR p_state NOT IN ('on', 'off') THEN
    RAISE EXCEPTION 'ops_set_account_surface: state must be on or off' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' OR char_length(p_reason) > 1000 THEN
    RAISE EXCEPTION 'ops_set_account_surface: a reason of 1 to 1000 characters is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('account_surfaces:' || p_account_id::text || ':' || coalesce(p_surface_key, ''), 0));
  SELECT state INTO prev FROM public.account_surfaces WHERE account_id = p_account_id AND surface_key = p_surface_key;
  IF prev IS NULL THEN
    BEGIN
      INSERT INTO public.account_surfaces (account_id, surface_key, state, changed_by_staff, reason) VALUES (p_account_id, p_surface_key, p_state, who, btrim(p_reason));
    EXCEPTION WHEN foreign_key_violation THEN
      RAISE EXCEPTION 'ops_set_account_surface: no such account' USING ERRCODE = 'invalid_parameter_value';
    END;
  ELSE
    UPDATE public.account_surfaces SET state = p_state, changed_by_staff = who, reason = btrim(p_reason), changed_at = now() WHERE account_id = p_account_id AND surface_key = p_surface_key;
  END IF;
  INSERT INTO public.staff_audit_log (staff_id, account_id, action, reason, payload)
  VALUES (who, p_account_id, 'surface.account_set', btrim(p_reason), jsonb_build_object('surface_key', p_surface_key, 'state', p_state, 'previous', prev));
  -- The account's own audit trail shows that a platform change was made, and what; the staff member's reason stays in staff_audit_log.
  PERFORM public.audit_write_staff(p_account_id, who, 'surface.account_set', jsonb_build_object('surface_key', p_surface_key, 'state', p_state, 'previous', prev));
  RETURN p_state;
END $$;

CREATE FUNCTION ops_clear_account_surface(p_account_id uuid, p_surface_key text, p_reason text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  who  uuid := public.ops_current_staff();
  prev text;
BEGIN
  IF p_account_id IS NULL THEN
    RAISE EXCEPTION 'ops_clear_account_surface: an account id is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' OR char_length(p_reason) > 1000 THEN
    RAISE EXCEPTION 'ops_clear_account_surface: a reason of 1 to 1000 characters is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('account_surfaces:' || p_account_id::text || ':' || coalesce(p_surface_key, ''), 0));
  DELETE FROM public.account_surfaces WHERE account_id = p_account_id AND surface_key = p_surface_key RETURNING state INTO prev;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  INSERT INTO public.staff_audit_log (staff_id, account_id, action, reason, payload)
  VALUES (who, p_account_id, 'surface.account_cleared', btrim(p_reason), jsonb_build_object('surface_key', p_surface_key, 'previous', prev));
  PERFORM public.audit_write_staff(p_account_id, who, 'surface.account_cleared', jsonb_build_object('surface_key', p_surface_key, 'previous', prev));
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION ops_set_surface(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION ops_clear_surface(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION ops_set_account_surface(uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION ops_clear_account_surface(uuid, text, text) FROM PUBLIC;

DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['surface_definer', 'ops_owner'] LOOP
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = r::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
        RAISE EXCEPTION 'current_user has no ADMIN option on %; cannot ALTER FUNCTION ... OWNER TO it', r;
      END IF;
      EXECUTE format('GRANT %I TO CURRENT_USER WITH INHERIT TRUE, SET TRUE', r);
    END IF;
    EXECUTE format('GRANT CREATE ON SCHEMA public TO %I', r);
  END LOOP;
END
$$;
ALTER FUNCTION surface_states() OWNER TO surface_definer;
GRANT EXECUTE ON FUNCTION surface_states() TO app_user, platform_ops;
ALTER FUNCTION ops_set_surface(text, text, text) OWNER TO ops_owner;
ALTER FUNCTION ops_clear_surface(text, text) OWNER TO ops_owner;
ALTER FUNCTION ops_set_account_surface(uuid, text, text, text) OWNER TO ops_owner;
ALTER FUNCTION ops_clear_account_surface(uuid, text, text) OWNER TO ops_owner;
GRANT EXECUTE ON FUNCTION ops_set_surface(text, text, text) TO ops_console;
GRANT EXECUTE ON FUNCTION ops_clear_surface(text, text) TO ops_console;
GRANT EXECUTE ON FUNCTION ops_set_account_surface(uuid, text, text, text) TO ops_console;
GRANT EXECUTE ON FUNCTION ops_clear_account_surface(uuid, text, text) TO ops_console;
REVOKE CREATE ON SCHEMA public FROM surface_definer, ops_owner;
DO $$
DECLARE
  r text;
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    FOREACH r IN ARRAY ARRAY['surface_definer', 'ops_owner'] LOOP
      EXECUTE format('REVOKE %I FROM CURRENT_USER', r);
    END LOOP;
  END IF;
END
$$;
