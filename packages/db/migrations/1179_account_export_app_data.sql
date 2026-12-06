-- D#454 H6a: "Download my data" carries the account's own app records. Three read functions, in 1164's pattern: SECURITY DEFINER, owned by app_catalog_definer, pinned search_path, and scoped to the
-- session's account (app.account_id; the account is never an argument and an unset one is refused), exactly as 1164's app_catalog_list and app_audit_list resolve it. app_user still has no
-- privilege on apps, app_versions or app_installs; the export reads them only through these functions.
--
--   app_export_apps()      id, name, created_by, created_at
--   app_export_versions()  id, app_id, version, manifest, bundle_sha256, files, status, source_*, created_by, created_at, decided_by, decided_at
--   app_export_installs()  id, app_id, version_id, installed_by, installed_at
--
-- app_catalog_list() is not reused: it returns one row per version (so an app with no version is missing), has no manifest or file list, and reshapes the columns. Each function also returns
-- account_id, which the export's `WHERE account_id = $1` checks a second time. The manifest column is the strict-schema declaration of the uploader's own app (names and labels of the secrets it
-- WANTS, never a value); `files` lists path, size and content digest. No row of app_install_secrets, app_bridge_calls, app_backends, app_audit or app_blob_refs is reachable from here.
--
-- Expand-only. Rollback: DROP FUNCTION app_export_apps(), app_export_versions(), app_export_installs().

CREATE FUNCTION app_export_apps()
RETURNS TABLE (id uuid, account_id uuid, name text, created_by uuid, created_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
BEGIN
  IF acct IS NULL THEN RAISE EXCEPTION 'app_export_apps: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  RETURN QUERY SELECT a.id, a.account_id, a.name, a.created_by, a.created_at FROM public.apps a WHERE a.account_id = acct ORDER BY a.id;
END $$;

CREATE FUNCTION app_export_versions()
RETURNS TABLE (id uuid, account_id uuid, app_id uuid, version text, manifest jsonb, bundle_sha256 text, files jsonb, status text,
               source_repo_id uuid, source_commit text, source_path text, created_by uuid, created_at timestamptz, decided_by uuid, decided_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
BEGIN
  IF acct IS NULL THEN RAISE EXCEPTION 'app_export_versions: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  RETURN QUERY SELECT v.id, v.account_id, v.app_id, v.version, v.manifest, v.bundle_sha256, v.files, v.status, v.source_repo_id, v.source_commit, v.source_path,
    v.created_by, v.created_at, v.decided_by, v.decided_at FROM public.app_versions v WHERE v.account_id = acct ORDER BY v.id;
END $$;

CREATE FUNCTION app_export_installs()
RETURNS TABLE (id uuid, account_id uuid, app_id uuid, version_id uuid, installed_by uuid, installed_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
BEGIN
  IF acct IS NULL THEN RAISE EXCEPTION 'app_export_installs: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  RETURN QUERY SELECT i.id, i.account_id, i.app_id, i.version_id, i.installed_by, i.installed_at FROM public.app_installs i WHERE i.account_id = acct ORDER BY i.id;
END $$;

REVOKE ALL ON FUNCTION app_export_apps(), app_export_versions(), app_export_installs() FROM PUBLIC;

-- Ownership bracket as in 1164.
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
ALTER FUNCTION app_export_apps() OWNER TO app_catalog_definer;
ALTER FUNCTION app_export_versions() OWNER TO app_catalog_definer;
ALTER FUNCTION app_export_installs() OWNER TO app_catalog_definer;
GRANT EXECUTE ON FUNCTION app_export_apps(), app_export_versions(), app_export_installs() TO app_user;
REVOKE CREATE ON SCHEMA public FROM app_catalog_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE app_catalog_definer FROM CURRENT_USER;
  END IF;
END
$$;
