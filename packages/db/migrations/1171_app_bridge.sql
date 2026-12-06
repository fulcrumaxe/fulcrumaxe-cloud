-- Forge workspace apps FA-05a: what the apps bridge reads and records, one call at a time. Nothing reads these functions until the bridge route ships with this
-- migration, and no existing table changes.
--
--   app_bridge_calls          one row per bridge call outcome: a `dispatched` row before a write op runs, a `final` row after every call, and one `aggregate` row
--                             per install and minute for calls refused by the rate limits (its count says how many). No row holds an argument, a result or a body: only
--                             the op name, an outcome, a closed error code and, for a write op, the target id. Kept 90 days.
--   app_bridge_resolve(i, cap)    the install's app, name, approved bundle hash and approved scopes, for the SESSION'S account only. Another account's install and a missing
--                             one answer the same (no row). It also counts the install's calls in the last 24 hours (capped), for the daily window.
--   app_bridge_audit(...)     insert only. The app and its name are read from the install here, never taken from the caller, and only when the install is the
--                             session's own; otherwise the row is written with no app and no install.
--   app_bridge_audit_list(n)  the account's newest rows (the route layer shows it to owners and admins only).
--   app_bridge_calls_prune(n) deletes rows older than 90 days, a batch at a time, in a session with no tenant set (the reconciler's platform_ops login).
--
-- A new definer role, app_bridge_definer, not app_catalog_definer: the per-call writes stay away from the catalogue's DELETE grants. It reads the four catalogue tables
-- and writes app_bridge_calls only. The account is always app.account_id, set by the caller's transaction; it is never an argument and an unset one is refused.
--
-- Expand-only. Rollback: DROP the four functions, DROP TABLE app_bridge_calls, DROP ROLE app_bridge_definer (after its policies on apps, app_versions, app_installs and
-- app_install_scopes go with DROP OWNED BY). Nothing in 1164 changes; app_audit stays owner-actions-only and permanent.

DO $$
DECLARE
  n text := 'app_bridge_definer';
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

CREATE TABLE app_bridge_calls (
  id            bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id    uuid        NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  user_id       uuid        NOT NULL,
  app_id        uuid,
  install_id    uuid,
  app_name      text        CHECK (char_length(app_name) BETWEEN 1 AND 80),
  bundle_sha256 text        CHECK (bundle_sha256 ~ '^[0-9a-f]{64}$'),
  -- A format check, not an enum, so a later op needs no ALTER.
  op            text        NOT NULL CHECK (char_length(op) BETWEEN 3 AND 64 AND op ~ '^[a-z][a-z_]*(\.[A-Za-z][A-Za-z_]*)+$'),
  phase         text        NOT NULL CHECK (phase IN ('dispatched', 'final', 'aggregate')),
  outcome       text        NOT NULL CHECK (outcome IN ('started', 'ok', 'refused', 'error', 'rate_limited')),
  error_code    text        CHECK (char_length(error_code) <= 80),
  target_id     text        CHECK (char_length(target_id) <= 64),
  count         integer     NOT NULL DEFAULT 1 CHECK (count >= 1),
  at            timestamptz NOT NULL DEFAULT now(),
  -- The app and the install are both set or both null: a row never names half of an install.
  CONSTRAINT app_bridge_calls_install_together CHECK ((app_id IS NULL) = (install_id IS NULL))
);
CREATE INDEX app_bridge_calls_account_idx ON app_bridge_calls (account_id, id DESC);
CREATE INDEX app_bridge_calls_at_idx ON app_bridge_calls (at);
CREATE INDEX app_bridge_calls_day_idx ON app_bridge_calls (install_id, at) WHERE phase = 'final';

ALTER TABLE app_bridge_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_bridge_calls FORCE ROW LEVEL SECURITY;
REVOKE ALL ON app_bridge_calls FROM PUBLIC;

GRANT USAGE ON SCHEMA public TO app_bridge_definer;
GRANT SELECT ON apps, app_versions, app_installs, app_install_scopes TO app_bridge_definer;
GRANT SELECT, INSERT, UPDATE, DELETE ON app_bridge_calls TO app_bridge_definer;

CREATE POLICY app_bridge_definer_select ON apps FOR SELECT TO app_bridge_definer USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY app_bridge_definer_select ON app_versions FOR SELECT TO app_bridge_definer USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY app_bridge_definer_select ON app_installs FOR SELECT TO app_bridge_definer USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY app_bridge_definer_select ON app_install_scopes FOR SELECT TO app_bridge_definer
  USING (EXISTS (SELECT 1 FROM app_installs i WHERE i.id = install_id AND i.account_id = NULLIF(current_setting('app.account_id', true), '')::uuid));
CREATE POLICY app_bridge_definer_select ON app_bridge_calls FOR SELECT TO app_bridge_definer USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY app_bridge_definer_insert ON app_bridge_calls FOR INSERT TO app_bridge_definer WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY app_bridge_definer_update ON app_bridge_calls FOR UPDATE TO app_bridge_definer
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid) WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
-- The prune reaches every account's rows older than 90 days and nothing newer, and only in a session with no tenant set.
CREATE POLICY app_bridge_definer_prune_select ON app_bridge_calls FOR SELECT TO app_bridge_definer
  USING (at < now() - interval '90 days' AND NULLIF(current_setting('app.account_id', true), '') IS NULL);
CREATE POLICY app_bridge_definer_prune_delete ON app_bridge_calls FOR DELETE TO app_bridge_definer
  USING (at < now() - interval '90 days' AND NULLIF(current_setting('app.account_id', true), '') IS NULL);

-- The install, for the session's account only. calls_today counts final rows in the last 24 hours, counted up to the cap the caller passes (the daily cap is the caller's constant).
CREATE FUNCTION app_bridge_resolve(p_install uuid, p_cap integer)
RETURNS TABLE (app_id uuid, app_name text, bundle_sha256 text, scopes text[], calls_today integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
BEGIN
  IF acct IS NULL THEN RAISE EXCEPTION 'app_bridge_resolve: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  RETURN QUERY SELECT a.id, a.name, v.bundle_sha256,
    ARRAY(SELECT s.scope FROM public.app_install_scopes s WHERE s.install_id = i.id ORDER BY s.scope),
    (SELECT count(*)::integer FROM (SELECT 1 FROM public.app_bridge_calls c
       WHERE c.install_id = i.id AND c.phase = 'final' AND c.at > now() - interval '24 hours' LIMIT GREATEST(COALESCE(p_cap, 1), 1)) d)
    FROM public.app_installs i
    JOIN public.apps a ON a.id = i.app_id AND a.account_id = acct
    JOIN public.app_versions v ON v.id = i.version_id AND v.status = 'approved'
    WHERE i.id = p_install AND i.account_id = acct;
END $$;

-- One row. The app and its name come from the install when it is this account's own; an install that is not (or none) writes a row with no app and no install.
-- An `aggregate` row adds to the one this install already has for the current minute, under a lock, so a burst of refusals is one row with a count.
CREATE FUNCTION app_bridge_audit(p_user uuid, p_install uuid, p_bundle text, p_op text, p_phase text, p_outcome text, p_code text, p_target text, p_count integer)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  aid uuid;
  nm text;
  iid uuid;
  rid bigint;
BEGIN
  IF acct IS NULL THEN RAISE EXCEPTION 'app_bridge_audit: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  IF p_user IS NULL THEN RAISE EXCEPTION 'app_bridge_audit: no user' USING ERRCODE = 'invalid_parameter_value'; END IF;
  SELECT i.id, a.id, a.name INTO iid, aid, nm FROM public.app_installs i JOIN public.apps a ON a.id = i.app_id AND a.account_id = acct
    WHERE i.id = p_install AND i.account_id = acct;
  IF p_phase = 'aggregate' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('app_bridge_agg:' || acct::text || ':' || COALESCE(iid::text, '-'), 0));
    UPDATE public.app_bridge_calls c SET count = c.count + GREATEST(COALESCE(p_count, 1), 1)
      WHERE c.id = (SELECT m.id FROM public.app_bridge_calls m WHERE m.account_id = acct AND m.phase = 'aggregate' AND m.install_id IS NOT DISTINCT FROM iid
                      AND m.at >= date_trunc('minute', now()) ORDER BY m.id DESC LIMIT 1)
      RETURNING c.id INTO rid;
    IF rid IS NOT NULL THEN RETURN rid; END IF;
  END IF;
  INSERT INTO public.app_bridge_calls (account_id, user_id, app_id, install_id, app_name, bundle_sha256, op, phase, outcome, error_code, target_id, count)
  VALUES (acct, p_user, aid, iid, nm, p_bundle, p_op, p_phase, p_outcome, p_code, p_target, GREATEST(COALESCE(p_count, 1), 1))
  RETURNING id INTO rid;
  RETURN rid;
END $$;

CREATE FUNCTION app_bridge_audit_list(p_limit integer)
RETURNS TABLE (id bigint, user_id uuid, app_id uuid, install_id uuid, app_name text, bundle_sha256 text, op text, phase text, outcome text, error_code text, target_id text, count integer, at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
BEGIN
  IF acct IS NULL THEN RAISE EXCEPTION 'app_bridge_audit_list: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  RETURN QUERY SELECT c.id, c.user_id, c.app_id, c.install_id, c.app_name, c.bundle_sha256, c.op, c.phase, c.outcome, c.error_code, c.target_id, c.count, c.at
    FROM public.app_bridge_calls c WHERE c.account_id = acct ORDER BY c.id DESC LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200);
END $$;

-- Retention: rows older than 90 days, a batch at a time. The input is a batch size and nothing else.
CREATE FUNCTION app_bridge_calls_prune(p_limit integer)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  n integer;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 10000 THEN
    RAISE EXCEPTION 'app_bridge_calls_prune: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  DELETE FROM public.app_bridge_calls c WHERE c.id IN (SELECT o.id FROM public.app_bridge_calls o WHERE o.at < now() - interval '90 days' LIMIT p_limit);
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

REVOKE ALL ON FUNCTION app_bridge_resolve(uuid, integer), app_bridge_audit(uuid, uuid, text, text, text, text, text, text, integer), app_bridge_audit_list(integer),
  app_bridge_calls_prune(integer) FROM PUBLIC;

-- Ownership bracket as in 1164.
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
ALTER FUNCTION app_bridge_resolve(uuid, integer) OWNER TO app_bridge_definer;
ALTER FUNCTION app_bridge_audit(uuid, uuid, text, text, text, text, text, text, integer) OWNER TO app_bridge_definer;
ALTER FUNCTION app_bridge_audit_list(integer) OWNER TO app_bridge_definer;
ALTER FUNCTION app_bridge_calls_prune(integer) OWNER TO app_bridge_definer;
GRANT EXECUTE ON FUNCTION app_bridge_resolve(uuid, integer), app_bridge_audit(uuid, uuid, text, text, text, text, text, text, integer), app_bridge_audit_list(integer) TO app_user, platform_ops;
GRANT EXECUTE ON FUNCTION app_bridge_calls_prune(integer) TO platform_ops;
REVOKE CREATE ON SCHEMA public FROM app_bridge_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE app_bridge_definer FROM CURRENT_USER;
  END IF;
END
$$;
