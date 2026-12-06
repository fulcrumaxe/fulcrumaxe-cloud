-- Forge workspace apps FA-10b1: the one database call a runner-signed publish may make. Nothing offers the route yet (FA-10b2), so this changes no live behaviour.
--
--   app_publish_from_runner(repo, path, commit, manifest, bundle_sha, files, limit)
--       The runner is the calling session's (app.runner_id). Its account is read from OUR runner row, never from an argument; an unknown or revoked runner is refused, and so is a runner whose row is in another
--       account than the session's. The repository must be one of that account's. The version is credited to the user who registered the runner, who must still be a member of the account (runner_owner_inactive);
--       there is no fallback to anyone else. The app is the account's app whose versions came from this repository and path, else a new one (plan limit enforced by app_create, which is passed `limit`). The version is
--       created pending and nothing here approves, installs or changes scopes. The audit rows are app_create's and app_version_create's.
--   app_publish_apply(...)   the catalogue half (find the app by repository and path, else create it; make the pending version): owned by the catalogue definer, callable by the publish definer only.
--   app_publish_definer              a new NOLOGIN role that owns the first function. It reads four tables by column and calls app_publish_apply, nothing else.
-- The blobs are stored before the call (content addressed, so a refusal leaves only harmless rows for the sweep).
--
-- Numbered 1175 by the Team Lead; it merges after 1174. Re-check against main right before merging.
-- Expand-only. Rollback: DROP FUNCTION app_publish_from_runner, app_publish_apply; DROP POLICY app_publish_use on runners, account_members, repos, accounts; DROP ROLE app_publish_definer.

DO $$
DECLARE
  n text := 'app_publish_definer';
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

GRANT USAGE ON SCHEMA public TO app_publish_definer;
GRANT SELECT (id, account_id, registered_by, revoked_at) ON runners TO app_publish_definer;
GRANT SELECT (account_id, user_id) ON account_members TO app_publish_definer;
GRANT SELECT (id, account_id) ON repos TO app_publish_definer;
GRANT SELECT (id, deleted_at) ON accounts TO app_publish_definer;
CREATE POLICY app_publish_use ON runners FOR SELECT TO app_publish_definer USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY app_publish_use ON account_members FOR SELECT TO app_publish_definer USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY app_publish_use ON repos FOR SELECT TO app_publish_definer USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY app_publish_use ON accounts FOR SELECT TO app_publish_definer USING (id = NULLIF(current_setting('app.account_id', true), '')::uuid);

DO $$
DECLARE
  r text;
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    FOREACH r IN ARRAY ARRAY['app_catalog_definer', 'app_publish_definer'] LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = r::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
        RAISE EXCEPTION 'current_user has no ADMIN option on %; cannot ALTER FUNCTION ... OWNER TO it', r;
      END IF;
      EXECUTE format('GRANT %I TO CURRENT_USER WITH INHERIT TRUE, SET TRUE', r);
    END LOOP;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO app_catalog_definer, app_publish_definer;

-- The catalogue half: find the app, or create it, and make its pending version. Owned by the catalogue definer so it calls the app_* functions as their owner and nothing else is granted on them.
CREATE FUNCTION app_publish_apply(p_repo uuid, p_path text, p_commit text, p_manifest jsonb, p_sha text, p_files jsonb, p_user uuid, p_limit integer)
RETURNS TABLE (o_app uuid, o_version uuid, o_created boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  app  uuid;
  made boolean := false;
  hold uuid;
  vid  uuid;
BEGIN
  IF acct IS NULL THEN RAISE EXCEPTION 'app_publish_apply: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  -- One publish at a time per account, repository and path, so two first publishes cannot make two apps.
  PERFORM pg_advisory_xact_lock(hashtextextended('app_publish:' || acct::text || ':' || p_repo::text || ':' || p_path, 0));
  SELECT a.id INTO app FROM public.apps a WHERE a.account_id = acct AND EXISTS (
    SELECT 1 FROM public.app_versions v WHERE v.app_id = a.id AND v.account_id = acct AND v.source_repo_id = p_repo AND v.source_path = p_path)
   ORDER BY a.created_at, a.id LIMIT 1;
  IF app IS NULL THEN
    app := public.app_create(p_manifest ->> 'name', p_user, p_limit);
    made := true;
  END IF;
  -- app_version_create drops the app's old pending version first and sweeps the blobs nothing lists any more, which would take the very bytes a republish of the same files needs.
  -- A holder of our own keeps them listed across that call and is released after it.
  hold := gen_random_uuid();
  PERFORM public.app_blob_link(hold, p_files);
  vid := public.app_version_create(app, p_manifest ->> 'version', p_manifest, p_sha, p_files, p_user, p_repo, p_commit, p_path);
  PERFORM public.app_blob_unlink(hold);
  RETURN QUERY SELECT app, vid, made;
END $$;

CREATE FUNCTION app_publish_from_runner(p_repo uuid, p_path text, p_commit text, p_manifest jsonb, p_sha text, p_files jsonb, p_limit integer)
RETURNS TABLE (o_app uuid, o_version uuid, o_created boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  sess uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  raw  text := lower(COALESCE(current_setting('app.runner_id', true), ''));
  run  record;
  nm   text := p_manifest ->> 'name';
  ver  text := p_manifest ->> 'version';
BEGIN
  IF session_user = 'platform_ops' OR sess IS NULL OR raw !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'app_publish: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- The account is the runner row's. The policy only shows the session's account's rows, so a runner of another account is simply not found.
  SELECT r.account_id, r.registered_by, r.revoked_at INTO run FROM public.runners r WHERE r.id = raw::uuid;
  IF NOT FOUND OR run.revoked_at IS NOT NULL OR run.account_id IS DISTINCT FROM sess
     OR NOT EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = run.account_id AND a.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'app_publish: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.repos p WHERE p.id = p_repo AND p.account_id = run.account_id) THEN RAISE EXCEPTION 'repo_not_connected'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = run.account_id AND m.user_id = run.registered_by) THEN RAISE EXCEPTION 'runner_owner_inactive'; END IF;
  IF p_path IS NULL OR p_commit IS NULL OR nm IS NULL OR ver IS NULL THEN RAISE EXCEPTION 'invalid_manifest'; END IF;

  RETURN QUERY SELECT * FROM public.app_publish_apply(p_repo, p_path, p_commit, p_manifest, p_sha, p_files, run.registered_by, p_limit);
END $$;

REVOKE ALL ON FUNCTION app_publish_apply(uuid, text, text, jsonb, text, jsonb, uuid, integer), app_publish_from_runner(uuid, text, text, jsonb, text, jsonb, integer) FROM PUBLIC;
ALTER FUNCTION app_publish_apply(uuid, text, text, jsonb, text, jsonb, uuid, integer) OWNER TO app_catalog_definer;
ALTER FUNCTION app_publish_from_runner(uuid, text, text, jsonb, text, jsonb, integer) OWNER TO app_publish_definer;
GRANT EXECUTE ON FUNCTION app_publish_apply(uuid, text, text, jsonb, text, jsonb, uuid, integer) TO app_publish_definer;
GRANT EXECUTE ON FUNCTION app_publish_from_runner(uuid, text, text, jsonb, text, jsonb, integer) TO app_user;
REVOKE CREATE ON SCHEMA public FROM app_catalog_definer, app_publish_definer;
DO $$
DECLARE
  r text;
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    FOREACH r IN ARRAY ARRAY['app_catalog_definer', 'app_publish_definer'] LOOP
      EXECUTE format('REVOKE %I FROM CURRENT_USER', r);
    END LOOP;
  END IF;
END
$$;
