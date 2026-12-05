-- Forge workspace apps FA-03: the catalogue behind the owner API. Nothing reads these tables yet, so this file changes no behaviour.
--
--   apps(id, account_id, name, created_by, created_at)             one row per uploaded app. Deleting it frees a slot under the plan cap.
--   app_versions(id, ..., status pending|approved, files, source_*) a version is the HOLDER of its bundle's files (app_blob_refs.holder = app_versions.id).
--   app_installs(app_id UNIQUE, version_id) / app_install_scopes     one install per app, pinned to one approved version, with the scopes the owner approved.
--   app_audit(app_name snapshot, action, actor, ...)                 owner actions; rows outlive the app, so a deleted app still has a name in the list.
--
-- Nobody but app_catalog_definer reaches the five tables (forced row security, one policy). Every call goes through a SECURITY DEFINER function that works on the
-- session's account (app.account_id; the account is never an argument and an unset one is refused), as 1162 does:
--   app_create(name, user, limit)       the plan cap is counted under a lock; over it: app_limit_reached.
--   app_version_create(...)             makes the version row with a SERVER-generated id and lists its files under that id in the same call: one transaction, so a
--                                       version never exists without its files. An empty bundle is refused (empty_bundle). The caller never names a holder.
--   app_install / app_version_approve   the owner's click: names the exact bundle hash and the scopes approved (version_mismatch, scope_not_requested).
--   app_version_reject, app_scope_revoke, app_uninstall, app_delete, app_catalog_list, app_audit_list.
-- A version's files are unlinked only inside app_version_drop, in the same statement that deletes its row. 1162's app_blob_link and app_blob_unlink are taken away
-- from app_user and platform_ops and given to this definer alone, so no caller can list or unlist a holder by hand. app_blob_has and app_blob_put's `created` stay
-- out of any API (a cross-account existence test).
--
-- Expand-only. Rollback: DROP the nine functions, DROP TABLE app_audit, app_install_scopes, app_installs, app_versions, apps, GRANT app_blob_link and
-- app_blob_unlink back to app_user and platform_ops, DROP ROLE app_catalog_definer.

DO $$
DECLARE
  n text := 'app_catalog_definer';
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

CREATE TABLE apps (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid        NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  name       text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX apps_account_idx ON apps (account_id);

CREATE TABLE app_versions (
  id             uuid        PRIMARY KEY,
  account_id     uuid        NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  app_id         uuid        NOT NULL REFERENCES apps (id) ON DELETE CASCADE,
  version        text        NOT NULL CHECK (char_length(version) BETWEEN 1 AND 40),
  manifest       jsonb       NOT NULL,
  bundle_sha256  text        NOT NULL CHECK (bundle_sha256 ~ '^[0-9a-f]{64}$'),
  files          jsonb       NOT NULL CHECK (jsonb_typeof(files) = 'array' AND jsonb_array_length(files) BETWEEN 1 AND 200),
  status         text        NOT NULL CHECK (status IN ('pending', 'approved')),
  source_repo_id uuid,
  source_commit  text        CHECK (source_commit ~ '^[0-9a-f]{40}$'),
  source_path    text        CHECK (char_length(source_path) BETWEEN 1 AND 200),
  created_by     uuid,
  created_at     timestamptz NOT NULL DEFAULT now(),
  decided_by     uuid,
  decided_at     timestamptz,
  CONSTRAINT app_versions_source_together CHECK ((source_repo_id IS NULL) = (source_commit IS NULL) AND (source_commit IS NULL) = (source_path IS NULL)),
  CONSTRAINT app_versions_decided_together CHECK ((status = 'approved') = (decided_at IS NOT NULL))
);
CREATE UNIQUE INDEX app_versions_one_pending ON app_versions (app_id) WHERE status = 'pending';
CREATE UNIQUE INDEX app_versions_one_approved ON app_versions (app_id) WHERE status = 'approved';

CREATE TABLE app_installs (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   uuid        NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  app_id       uuid        NOT NULL UNIQUE REFERENCES apps (id) ON DELETE CASCADE,
  version_id   uuid        NOT NULL REFERENCES app_versions (id) ON DELETE RESTRICT,
  installed_by uuid,
  installed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app_install_scopes (
  install_id uuid        NOT NULL REFERENCES app_installs (id) ON DELETE CASCADE,
  scope      text        NOT NULL CHECK (scope ~ '^[a-z_]+(:[a-z_]+)+$'),
  approved_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (install_id, scope)
);

CREATE TABLE app_audit (
  id         bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id uuid        NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  app_id     uuid        NOT NULL,
  app_name   text        NOT NULL,
  action     text        NOT NULL CHECK (action IN ('app_created', 'version_uploaded', 'installed', 'version_approved', 'version_rejected', 'scope_revoked', 'uninstalled', 'app_deleted')),
  actor      uuid,
  bundle_sha256 text,
  detail     jsonb       NOT NULL DEFAULT '{}',
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX app_audit_account_idx ON app_audit (account_id, id DESC);

ALTER TABLE apps ENABLE ROW LEVEL SECURITY;
ALTER TABLE apps FORCE ROW LEVEL SECURITY;
ALTER TABLE app_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_versions FORCE ROW LEVEL SECURITY;
ALTER TABLE app_installs ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_installs FORCE ROW LEVEL SECURITY;
ALTER TABLE app_install_scopes ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_install_scopes FORCE ROW LEVEL SECURITY;
ALTER TABLE app_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_audit FORCE ROW LEVEL SECURITY;
REVOKE ALL ON apps, app_versions, app_installs, app_install_scopes, app_audit FROM PUBLIC;

GRANT USAGE ON SCHEMA public TO app_catalog_definer;
GRANT SELECT, INSERT, DELETE ON app_install_scopes TO app_catalog_definer;
GRANT SELECT, INSERT, UPDATE, DELETE ON apps TO app_catalog_definer; -- UPDATE: SELECT ... FOR UPDATE takes the app lock that serialises its owner calls
GRANT SELECT, INSERT, UPDATE, DELETE ON app_versions, app_installs TO app_catalog_definer;
GRANT SELECT, INSERT ON app_audit TO app_catalog_definer;
CREATE POLICY app_catalog_definer_all ON apps FOR ALL TO app_catalog_definer USING (true) WITH CHECK (true);
CREATE POLICY app_catalog_definer_all ON app_versions FOR ALL TO app_catalog_definer USING (true) WITH CHECK (true);
CREATE POLICY app_catalog_definer_all ON app_installs FOR ALL TO app_catalog_definer USING (true) WITH CHECK (true);
CREATE POLICY app_catalog_definer_all ON app_install_scopes FOR ALL TO app_catalog_definer USING (true) WITH CHECK (true);
CREATE POLICY app_catalog_definer_all ON app_audit FOR ALL TO app_catalog_definer USING (true) WITH CHECK (true);

-- The bytes of one version go with its row: unlink, delete the row, then sweep the blobs nothing lists any more. Private to the definer.
CREATE FUNCTION app_version_drop(p_version uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  shas text[];
BEGIN
  SELECT array_agg(DISTINCT f ->> 'sha256') INTO shas FROM public.app_versions v, jsonb_array_elements(v.files) f WHERE v.id = p_version;
  PERFORM public.app_blob_unlink(p_version);
  DELETE FROM public.app_versions WHERE id = p_version;
  IF shas IS NOT NULL THEN PERFORM public.app_blob_sweep(shas); END IF;
END $$;

CREATE FUNCTION app_create(p_name text, p_user uuid, p_limit integer)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  id uuid;
BEGIN
  IF acct IS NULL THEN RAISE EXCEPTION 'app_create: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  -- The count below must see rows committed while this call waited for the lock: a snapshot taken earlier (REPEATABLE READ, SERIALIZABLE) would not.
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION 'app_create requires READ COMMITTED isolation' USING ERRCODE = 'invalid_transaction_state';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('app_cap:' || acct::text, 0));
  IF (SELECT count(*) FROM public.apps WHERE account_id = acct) >= GREATEST(COALESCE(p_limit, 0), 0) THEN RAISE EXCEPTION 'app_limit_reached'; END IF;
  INSERT INTO public.apps (account_id, name, created_by) VALUES (acct, p_name, p_user) RETURNING apps.id INTO id;
  INSERT INTO public.app_audit (account_id, app_id, app_name, action, actor) VALUES (acct, id, p_name, 'app_created', p_user);
  RETURN id;
END $$;

CREATE FUNCTION app_version_create(p_app uuid, p_version text, p_manifest jsonb, p_sha text, p_files jsonb, p_user uuid, p_repo uuid, p_commit text, p_path text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  nm text;
  vid uuid := gen_random_uuid();
BEGIN
  IF acct IS NULL THEN RAISE EXCEPTION 'app_version_create: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  SELECT a.name INTO nm FROM public.apps a WHERE a.id = p_app AND a.account_id = acct FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'app_not_found'; END IF;
  IF jsonb_typeof(p_manifest -> 'scopes') IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'invalid_manifest'; END IF;
  IF p_files IS NULL OR jsonb_typeof(p_files) <> 'array' OR jsonb_array_length(p_files) = 0 THEN RAISE EXCEPTION 'empty_bundle'; END IF;
  PERFORM public.app_version_drop(v.id) FROM public.app_versions v WHERE v.app_id = p_app AND v.status = 'pending';
  INSERT INTO public.app_versions (id, account_id, app_id, version, manifest, bundle_sha256, files, status, source_repo_id, source_commit, source_path, created_by)
  VALUES (vid, acct, p_app, p_version, p_manifest, p_sha, p_files, 'pending', p_repo, p_commit, p_path, p_user);
  PERFORM public.app_blob_link(vid, p_files);
  INSERT INTO public.app_audit (account_id, app_id, app_name, action, actor, bundle_sha256, detail)
  VALUES (acct, p_app, nm, 'version_uploaded', p_user, p_sha, jsonb_build_object('version', p_version));
  RETURN vid;
END $$;

-- Approve the exact version the owner saw. install: the app's newest version, first time. approve: a pending version of an installed app.
CREATE FUNCTION app_install(p_app uuid, p_sha text, p_scopes text[], p_user uuid)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  nm text;
  v public.app_versions;
  iid uuid;
BEGIN
  IF acct IS NULL THEN RAISE EXCEPTION 'app_install: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  SELECT a.name INTO nm FROM public.apps a WHERE a.id = p_app AND a.account_id = acct FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'app_not_found'; END IF;
  IF EXISTS (SELECT 1 FROM public.app_installs WHERE app_id = p_app) THEN RAISE EXCEPTION 'already_installed'; END IF;
  SELECT * INTO v FROM public.app_versions WHERE app_id = p_app ORDER BY created_at DESC, id LIMIT 1;
  IF NOT FOUND OR v.bundle_sha256 <> p_sha THEN RAISE EXCEPTION 'version_mismatch'; END IF;
  IF jsonb_typeof(v.manifest -> 'scopes') IS DISTINCT FROM 'array' OR EXISTS (SELECT 1 FROM unnest(COALESCE(p_scopes, ARRAY[]::text[])) s WHERE NOT COALESCE((v.manifest -> 'scopes') ? s, false)) THEN RAISE EXCEPTION 'scope_not_requested'; END IF;
  IF v.status = 'pending' THEN
    PERFORM public.app_version_drop(o.id) FROM public.app_versions o WHERE o.app_id = p_app AND o.status = 'approved';
    UPDATE public.app_versions SET status = 'approved', decided_by = p_user, decided_at = now() WHERE id = v.id;
  END IF;
  INSERT INTO public.app_installs (account_id, app_id, version_id, installed_by) VALUES (acct, p_app, v.id, p_user) RETURNING app_installs.id INTO iid;
  INSERT INTO public.app_install_scopes (install_id, scope) SELECT iid, s FROM unnest(COALESCE(p_scopes, ARRAY[]::text[])) s GROUP BY s;
  INSERT INTO public.app_audit (account_id, app_id, app_name, action, actor, bundle_sha256, detail)
  VALUES (acct, p_app, nm, 'installed', p_user, p_sha, jsonb_build_object('scopes', (SELECT COALESCE(jsonb_agg(DISTINCT s), '[]') FROM unnest(COALESCE(p_scopes, ARRAY[]::text[])) s)));
  RETURN iid;
END $$;

CREATE FUNCTION app_version_approve(p_app uuid, p_sha text, p_scopes text[], p_user uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  nm text;
  v public.app_versions;
  inst public.app_installs;
  old text[];
  want text[] := ARRAY(SELECT DISTINCT s FROM unnest(COALESCE(p_scopes, ARRAY[]::text[])) s);
BEGIN
  IF acct IS NULL THEN RAISE EXCEPTION 'app_version_approve: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  SELECT a.name INTO nm FROM public.apps a WHERE a.id = p_app AND a.account_id = acct FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'app_not_found'; END IF;
  SELECT * INTO inst FROM public.app_installs WHERE app_id = p_app;
  IF NOT FOUND THEN RAISE EXCEPTION 'app_not_installed'; END IF;
  SELECT * INTO v FROM public.app_versions WHERE app_id = p_app AND status = 'pending';
  IF NOT FOUND OR v.bundle_sha256 <> p_sha THEN RAISE EXCEPTION 'version_mismatch'; END IF;
  IF jsonb_typeof(v.manifest -> 'scopes') IS DISTINCT FROM 'array' OR EXISTS (SELECT 1 FROM unnest(want) s WHERE NOT COALESCE((v.manifest -> 'scopes') ? s, false)) THEN RAISE EXCEPTION 'scope_not_requested'; END IF;
  old := ARRAY(SELECT scope FROM public.app_install_scopes WHERE install_id = inst.id);
  UPDATE public.app_installs SET version_id = v.id WHERE id = inst.id;
  PERFORM public.app_version_drop(o.id) FROM public.app_versions o WHERE o.app_id = p_app AND o.status = 'approved' AND o.id <> v.id;
  UPDATE public.app_versions SET status = 'approved', decided_by = p_user, decided_at = now() WHERE id = v.id;
  DELETE FROM public.app_install_scopes WHERE install_id = inst.id AND scope <> ALL (want);
  INSERT INTO public.app_install_scopes (install_id, scope) SELECT inst.id, s FROM unnest(want) s ON CONFLICT DO NOTHING;
  INSERT INTO public.app_audit (account_id, app_id, app_name, action, actor, bundle_sha256, detail)
  VALUES (acct, p_app, nm, 'version_approved', p_user, p_sha,
          jsonb_build_object('added', to_jsonb(ARRAY(SELECT s FROM unnest(want) s WHERE s <> ALL (old))), 'removed', to_jsonb(ARRAY(SELECT s FROM unnest(old) s WHERE s <> ALL (want)))));
END $$;

CREATE FUNCTION app_version_reject(p_app uuid, p_user uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  nm text;
  v public.app_versions;
BEGIN
  IF acct IS NULL THEN RAISE EXCEPTION 'app_version_reject: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  SELECT a.name INTO nm FROM public.apps a WHERE a.id = p_app AND a.account_id = acct FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'app_not_found'; END IF;
  SELECT * INTO v FROM public.app_versions WHERE app_id = p_app AND status = 'pending';
  IF NOT FOUND THEN RAISE EXCEPTION 'no_pending_version'; END IF;
  PERFORM public.app_version_drop(v.id);
  INSERT INTO public.app_audit (account_id, app_id, app_name, action, actor, bundle_sha256) VALUES (acct, p_app, nm, 'version_rejected', p_user, v.bundle_sha256);
END $$;

CREATE FUNCTION app_scope_revoke(p_app uuid, p_scope text, p_user uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  nm text;
BEGIN
  IF acct IS NULL THEN RAISE EXCEPTION 'app_scope_revoke: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  SELECT a.name INTO nm FROM public.apps a WHERE a.id = p_app AND a.account_id = acct FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'app_not_found'; END IF;
  DELETE FROM public.app_install_scopes s USING public.app_installs i WHERE s.install_id = i.id AND i.app_id = p_app AND s.scope = p_scope;
  IF NOT FOUND THEN RAISE EXCEPTION 'scope_not_approved'; END IF;
  INSERT INTO public.app_audit (account_id, app_id, app_name, action, actor, detail) VALUES (acct, p_app, nm, 'scope_revoked', p_user, jsonb_build_object('scope', p_scope));
END $$;

CREATE FUNCTION app_uninstall(p_app uuid, p_user uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  nm text;
BEGIN
  IF acct IS NULL THEN RAISE EXCEPTION 'app_uninstall: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  SELECT a.name INTO nm FROM public.apps a WHERE a.id = p_app AND a.account_id = acct FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'app_not_found'; END IF;
  DELETE FROM public.app_installs WHERE app_id = p_app;
  IF NOT FOUND THEN RAISE EXCEPTION 'app_not_installed'; END IF;
  INSERT INTO public.app_audit (account_id, app_id, app_name, action, actor) VALUES (acct, p_app, nm, 'uninstalled', p_user);
END $$;

CREATE FUNCTION app_delete(p_app uuid, p_user uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  nm text;
BEGIN
  IF acct IS NULL THEN RAISE EXCEPTION 'app_delete: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  SELECT a.name INTO nm FROM public.apps a WHERE a.id = p_app AND a.account_id = acct FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'app_not_found'; END IF;
  DELETE FROM public.app_installs WHERE app_id = p_app;
  PERFORM public.app_version_drop(v.id) FROM public.app_versions v WHERE v.app_id = p_app;
  DELETE FROM public.apps WHERE id = p_app;
  INSERT INTO public.app_audit (account_id, app_id, app_name, action, actor) VALUES (acct, p_app, nm, 'app_deleted', p_user);
END $$;

-- One row per version, newest first. The uploader is an id: the API shows the name, and "Unknown" for a missing one.
CREATE FUNCTION app_catalog_list()
RETURNS TABLE (app_id uuid, name text, version_id uuid, version text, status text, bundle_sha256 text, scopes jsonb, source_repo_id uuid, source_commit text, source_path text,
               created_by uuid, created_at timestamptz, installed boolean, approved_scopes text[])
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
BEGIN
  IF acct IS NULL THEN RAISE EXCEPTION 'app_catalog_list: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  RETURN QUERY SELECT a.id, a.name, v.id, v.version, v.status, v.bundle_sha256, v.manifest -> 'scopes', v.source_repo_id, v.source_commit, v.source_path, v.created_by, v.created_at,
    i.id IS NOT NULL AND i.version_id = v.id,
    CASE WHEN i.version_id = v.id THEN ARRAY(SELECT s.scope FROM public.app_install_scopes s WHERE s.install_id = i.id ORDER BY s.scope) ELSE ARRAY[]::text[] END
    FROM public.apps a JOIN public.app_versions v ON v.app_id = a.id LEFT JOIN public.app_installs i ON i.app_id = a.id
    WHERE a.account_id = acct ORDER BY v.created_at DESC, v.id;
END $$;

CREATE FUNCTION app_audit_list(p_limit integer)
RETURNS TABLE (id bigint, app_id uuid, app_name text, action text, actor uuid, bundle_sha256 text, detail jsonb, at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
BEGIN
  IF acct IS NULL THEN RAISE EXCEPTION 'app_audit_list: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  RETURN QUERY SELECT l.id, l.app_id, l.app_name, l.action, l.actor, l.bundle_sha256, l.detail, l.at FROM public.app_audit l WHERE l.account_id = acct ORDER BY l.id DESC LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200);
END $$;

REVOKE ALL ON FUNCTION app_version_drop(uuid), app_create(text, uuid, integer), app_version_create(uuid, text, jsonb, text, jsonb, uuid, uuid, text, text), app_install(uuid, text, text[], uuid),
  app_version_approve(uuid, text, text[], uuid), app_version_reject(uuid, uuid), app_scope_revoke(uuid, text, uuid), app_uninstall(uuid, uuid), app_delete(uuid, uuid),
  app_catalog_list(), app_audit_list(integer) FROM PUBLIC;

-- Only this definer lists or unlists a holder. (1162's neon-shape entry is split to match.) The functions belong to app_blob_definer, so a non-superuser migrator
-- holds that role for the two statements and gives it back.
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT app_blob_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
REVOKE EXECUTE ON FUNCTION app_blob_link(uuid, jsonb), app_blob_unlink(uuid) FROM app_user, platform_ops;
GRANT EXECUTE ON FUNCTION app_blob_link(uuid, jsonb), app_blob_unlink(uuid), app_blob_sweep(text[]) TO app_catalog_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE app_blob_definer FROM CURRENT_USER;
  END IF;
END
$$;

-- Ownership bracket as in 1162.
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'app_catalog_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on app_catalog_definer; cannot ALTER FUNCTION ... OWNER TO it';
    END IF;
    GRANT app_catalog_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
  GRANT CREATE ON SCHEMA public TO app_catalog_definer;
END
$$;
ALTER FUNCTION app_version_drop(uuid) OWNER TO app_catalog_definer;
ALTER FUNCTION app_create(text, uuid, integer) OWNER TO app_catalog_definer;
ALTER FUNCTION app_version_create(uuid, text, jsonb, text, jsonb, uuid, uuid, text, text) OWNER TO app_catalog_definer;
ALTER FUNCTION app_install(uuid, text, text[], uuid) OWNER TO app_catalog_definer;
ALTER FUNCTION app_version_approve(uuid, text, text[], uuid) OWNER TO app_catalog_definer;
ALTER FUNCTION app_version_reject(uuid, uuid) OWNER TO app_catalog_definer;
ALTER FUNCTION app_scope_revoke(uuid, text, uuid) OWNER TO app_catalog_definer;
ALTER FUNCTION app_uninstall(uuid, uuid) OWNER TO app_catalog_definer;
ALTER FUNCTION app_delete(uuid, uuid) OWNER TO app_catalog_definer;
ALTER FUNCTION app_catalog_list() OWNER TO app_catalog_definer;
ALTER FUNCTION app_audit_list(integer) OWNER TO app_catalog_definer;
GRANT EXECUTE ON FUNCTION app_create(text, uuid, integer), app_version_create(uuid, text, jsonb, text, jsonb, uuid, uuid, text, text), app_install(uuid, text, text[], uuid),
  app_version_approve(uuid, text, text[], uuid), app_version_reject(uuid, uuid), app_scope_revoke(uuid, text, uuid), app_uninstall(uuid, uuid), app_delete(uuid, uuid),
  app_catalog_list(), app_audit_list(integer) TO app_user, platform_ops;
REVOKE CREATE ON SCHEMA public FROM app_catalog_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE app_catalog_definer FROM CURRENT_USER;
  END IF;
END
$$;
