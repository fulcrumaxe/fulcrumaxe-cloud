-- FU-609 (D#454): app_version_create stored `p_files` as the caller sent it. app_blob_link (1162) reads only path, sha256 and content_type out of it, so a version row could
-- keep extra keys or elements of the wrong type, and the stored list is what the owner's data export (1179) and the version listing hand back. The list is now checked before
-- anything is written:
--   * an array of at most 200 objects (app_blob_link's own cap);
--   * each object has EXACTLY path, sha256 and content_type: path a string of 1 to 200 characters (app_blob_refs' own limit), sha256 a string of 64 lowercase hex digits,
--     content_type a string;
--   * anything else is refused as invalid_files, before the version row exists. NULL and the empty array stay empty_bundle, as in 1164.
-- app_blob_link still applies the stricter path and content-type patterns and requires every blob to exist; this check only fixes the SHAPE that is stored.
-- Only app_version_create is restated, from 1164, with that one check added. CREATE OR REPLACE keeps the owner (app_catalog_definer) and the grants (app_user, platform_ops).
-- app_publish_apply (1175) reaches it too, with the same list it passed to app_blob_link, so a runner publish is held to the same shape.
--
-- A correction to 1179's header: it says `files` lists "path, size and content digest". The stored shape is path, sha256 and content_type (no size, no other key), and from this file on
-- that is enforced. 1179 itself is not edited: an applied migration's checksum is checked, so the comment cannot be changed there.
--
-- Expand-only. Rollback: restate app_version_create from 1164.

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'app_catalog_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on app_catalog_definer; cannot replace its functions';
    END IF;
    GRANT app_catalog_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION app_version_create(p_app uuid, p_version text, p_manifest jsonb, p_sha text, p_files jsonb, p_user uuid, p_repo uuid, p_commit text, p_path text)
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
  IF p_files IS NULL OR (jsonb_typeof(p_files) = 'array' AND jsonb_array_length(p_files) = 0) THEN RAISE EXCEPTION 'empty_bundle'; END IF;
  IF jsonb_typeof(p_files) <> 'array' OR jsonb_array_length(p_files) > 200 THEN RAISE EXCEPTION 'invalid_files'; END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_files) e
     WHERE jsonb_typeof(e) IS DISTINCT FROM 'object'
        OR (e - 'path' - 'sha256' - 'content_type') <> '{}'::jsonb
        OR jsonb_typeof(e -> 'path') IS DISTINCT FROM 'string' OR jsonb_typeof(e -> 'sha256') IS DISTINCT FROM 'string' OR jsonb_typeof(e -> 'content_type') IS DISTINCT FROM 'string'
        OR char_length(e ->> 'path') NOT BETWEEN 1 AND 200
        OR (e ->> 'sha256') !~ '^[0-9a-f]{64}$'
  ) THEN RAISE EXCEPTION 'invalid_files'; END IF;
  PERFORM public.app_version_drop(v.id) FROM public.app_versions v WHERE v.app_id = p_app AND v.status = 'pending';
  INSERT INTO public.app_versions (id, account_id, app_id, version, manifest, bundle_sha256, files, status, source_repo_id, source_commit, source_path, created_by)
  VALUES (vid, acct, p_app, p_version, p_manifest, p_sha, p_files, 'pending', p_repo, p_commit, p_path, p_user);
  PERFORM public.app_blob_link(vid, p_files);
  INSERT INTO public.app_audit (account_id, app_id, app_name, action, actor, bundle_sha256, detail)
  VALUES (acct, p_app, nm, 'version_uploaded', p_user, p_sha, jsonb_build_object('version', p_version));
  RETURN vid;
END $$;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE app_catalog_definer FROM CURRENT_USER;
  END IF;
END
$$;
