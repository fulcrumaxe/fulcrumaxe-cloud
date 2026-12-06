-- Forge workspace apps FA-04: what the usercontent host needs to serve an app's files. That host sees only a Host header and no session, so it cannot set
-- app.account_id, and the app tables' forced row security leaves them to the definer role alone. One SECURITY DEFINER function answers the single question
-- the host may ask:
--   app_usercontent_resolve(p_install uuid)   one row per file of the install's APPROVED version: the owning account, the version id, the bundle hash and the
--                                             file's path, blob hash and content type. No row at all for an install that is missing, uninstalled, taken down,
--                                             or has no approved version, so the caller cannot tell those apart (a guessed install id learns nothing).
-- It returns no bytes. The caller sets app.account_id to the account it got back, in a transaction, and reads each file with the existing app_blob_read(holder, path).
-- The account id stays inside the web tier: it is never sent to a browser or written to a log.
--
-- Owned by app_catalog_definer (which already reads these tables), search_path pinned, EXECUTE for app_user (the web app's login) and nobody else, not PUBLIC and
-- not platform_ops. "Taken down" has no state in the schema yet; the day it gains one, this function is where it is excluded.
-- Expand-only: one function. Rollback: DROP FUNCTION app_usercontent_resolve(uuid).

CREATE FUNCTION app_usercontent_resolve(p_install uuid)
RETURNS TABLE (account_id uuid, version_id uuid, bundle_sha256 text, path text, sha256 text, content_type text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT i.account_id, v.id, v.bundle_sha256, f ->> 'path', f ->> 'sha256', f ->> 'content_type'
  FROM public.app_installs i
  JOIN public.app_versions v ON v.id = i.version_id AND v.account_id = i.account_id AND v.status = 'approved'
  CROSS JOIN LATERAL jsonb_array_elements(v.files) f
  WHERE i.id = p_install;
$$;

REVOKE ALL ON FUNCTION app_usercontent_resolve(uuid) FROM PUBLIC;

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
ALTER FUNCTION app_usercontent_resolve(uuid) OWNER TO app_catalog_definer;
GRANT EXECUTE ON FUNCTION app_usercontent_resolve(uuid) TO app_user;
REVOKE CREATE ON SCHEMA public FROM app_catalog_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE app_catalog_definer FROM CURRENT_USER;
  END IF;
END
$$;
