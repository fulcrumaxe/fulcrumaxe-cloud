-- Forge workspace apps FA-02: the content store for app bundles. A file is stored once, keyed by the sha256 of its bytes, however many versions
-- or installs use it. Nothing reads these tables yet, so this file changes no behaviour.
--
--   app_blobs(sha256 PK, size, content_type, bytes)   the bytes. Its content_type is the first writer's and is never returned: the type a file is
--                                                     SERVED with is the one on its listing row.
--   app_blob_refs(account_id, holder, path, sha256 FK RESTRICT, content_type)   the files of a holder (FA-03 uses a version id), owned by one account.
--
-- Both tables are platform-wide for the bytes, so no tenant role reaches them: forced row security, one policy for app_blob_definer, no table
-- privilege for anyone else. The only way in is SECURITY DEFINER functions (1154's surface_definer shape: NOLOGIN, no members, pinned search_path,
-- EXECUTE for app_user and platform_ops only). A listing belongs to the session's account (app.account_id, set by the caller's transaction; the
-- account is never an argument, and an unset account is refused), so one account cannot link, unlink or read another's holder.
--   app_blob_put(sha, type, bytes)  re-hashes in the database, size <= 2 MiB; true when it stored a new row. NEVER show `created` to an API caller.
--   app_blob_has(sha)               existence by hash. NEVER expose it to an API caller either: it is a cross-account existence test.
--   app_blob_link(holder, jsonb)    [{path, sha256, content_type}], at most 200, every blob must exist. Write-once: under an advisory lock on the
--                                   holder, a holder that already has rows is refused, so an approved version can never grow a file.
--   app_blob_unlink(holder)         drops the account's rows of the holder.   app_blob_read(holder, path)   one file of the account's holder.
--   app_blob_sweep(shas)            deletes the listed blobs no holder lists; one that gained a holder meanwhile is skipped, not an error.
--
-- Expand-only: two tables, one role, six functions. Rollback: DROP the functions, DROP TABLE app_blob_refs, app_blobs, DROP ROLE app_blob_definer.

DO $$
DECLARE
  n text := 'app_blob_definer';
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

CREATE TABLE app_blobs (
  sha256       text        NOT NULL,
  size         integer     NOT NULL,
  content_type text        NOT NULL,
  bytes        bytea       NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT app_blobs_pkey PRIMARY KEY (sha256),
  CONSTRAINT app_blobs_sha_check CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT app_blobs_size_check CHECK (size = octet_length(bytes) AND size <= 2097152),
  CONSTRAINT app_blobs_hash_check CHECK (sha256 = encode(sha256(bytes), 'hex')),
  CONSTRAINT app_blobs_type_check CHECK (content_type ~ '^[a-z0-9][a-z0-9!#$&^_.+-]*/[a-z0-9][a-z0-9!#$&^_.+-]*(; charset=utf-8)?$')
);

CREATE TABLE app_blob_refs (
  account_id   uuid NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  holder       uuid NOT NULL,
  path         text NOT NULL,
  sha256       text NOT NULL REFERENCES app_blobs (sha256) ON DELETE RESTRICT,
  content_type text NOT NULL,
  CONSTRAINT app_blob_refs_pkey PRIMARY KEY (holder, path),
  CONSTRAINT app_blob_refs_path_check CHECK (char_length(path) BETWEEN 1 AND 200 AND path ~ '^(?:(?!\.\.?/)[A-Za-z0-9._@+~-]+/)*(?!\.\.?$)[A-Za-z0-9._@+~-]+$'),
  CONSTRAINT app_blob_refs_type_check CHECK (content_type ~ '^[a-z0-9][a-z0-9!#$&^_.+-]*/[a-z0-9][a-z0-9!#$&^_.+-]*(; charset=utf-8)?$')
);
CREATE INDEX app_blob_refs_sha_idx ON app_blob_refs (sha256);

ALTER TABLE app_blobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_blobs FORCE ROW LEVEL SECURITY;
ALTER TABLE app_blob_refs ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_blob_refs FORCE ROW LEVEL SECURITY;
REVOKE ALL ON app_blobs, app_blob_refs FROM PUBLIC;

GRANT USAGE ON SCHEMA public TO app_blob_definer;
GRANT SELECT (sha256, size, content_type, bytes), INSERT (sha256, size, content_type, bytes), DELETE ON app_blobs TO app_blob_definer;
GRANT SELECT (account_id, holder, path, sha256, content_type), INSERT (account_id, holder, path, sha256, content_type), DELETE ON app_blob_refs TO app_blob_definer;
CREATE POLICY app_blob_definer_all ON app_blobs FOR ALL TO app_blob_definer USING (true) WITH CHECK (true);
CREATE POLICY app_blob_definer_all ON app_blob_refs FOR ALL TO app_blob_definer USING (true) WITH CHECK (true);

CREATE FUNCTION app_blob_put(p_sha text, p_content_type text, p_bytes bytea)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  n integer;
BEGIN
  IF p_bytes IS NULL OR p_sha IS NULL OR p_content_type IS NULL OR p_sha <> encode(sha256(p_bytes), 'hex') THEN
    RAISE EXCEPTION 'app_blob_put: the bytes do not match the hash' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO public.app_blobs (sha256, size, content_type, bytes) VALUES (p_sha, octet_length(p_bytes), p_content_type, p_bytes)
  ON CONFLICT (sha256) DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n = 1;
END $$;

CREATE FUNCTION app_blob_read(p_holder uuid, p_path text)
RETURNS TABLE (size integer, content_type text, bytes bytea)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
BEGIN
  IF acct IS NULL THEN
    RAISE EXCEPTION 'app_blob_read: no account is set' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY SELECT b.size, r.content_type, b.bytes FROM public.app_blob_refs r JOIN public.app_blobs b ON b.sha256 = r.sha256
    WHERE r.account_id = acct AND r.holder = p_holder AND r.path = p_path;
END $$;

CREATE FUNCTION app_blob_has(p_sha text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.app_blobs b WHERE b.sha256 = p_sha);
$$;

CREATE FUNCTION app_blob_link(p_holder uuid, p_files jsonb)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  n integer;
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
BEGIN
  IF acct IS NULL THEN
    RAISE EXCEPTION 'app_blob_link: no account is set' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_holder IS NULL OR p_files IS NULL OR jsonb_typeof(p_files) <> 'array' OR jsonb_array_length(p_files) > 200 THEN
    RAISE EXCEPTION 'app_blob_link: a holder and a list of at most 200 files are required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('app_blob_holder:' || p_holder::text, 0));
  IF EXISTS (SELECT 1 FROM public.app_blob_refs r WHERE r.holder = p_holder) THEN
    RAISE EXCEPTION 'app_blob_link: this holder is already listed' USING ERRCODE = 'unique_violation';
  END IF;
  INSERT INTO public.app_blob_refs (account_id, holder, path, sha256, content_type)
  SELECT acct, p_holder, f.path, f.sha256, f.content_type FROM jsonb_to_recordset(p_files) AS f (path text, sha256 text, content_type text);
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

CREATE FUNCTION app_blob_unlink(p_holder uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  n integer;
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
BEGIN
  IF acct IS NULL THEN
    RAISE EXCEPTION 'app_blob_unlink: no account is set' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('app_blob_holder:' || p_holder::text, 0));
  DELETE FROM public.app_blob_refs WHERE holder = p_holder AND account_id = acct;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

CREATE FUNCTION app_blob_sweep(p_shas text[])
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  s text;
  n integer := 0;
BEGIN
  IF p_shas IS NULL OR cardinality(p_shas) > 1000 THEN
    RAISE EXCEPTION 'app_blob_sweep: a list of at most 1000 hashes is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  FOREACH s IN ARRAY p_shas LOOP
    BEGIN
      DELETE FROM public.app_blobs b WHERE b.sha256 = s AND NOT EXISTS (SELECT 1 FROM public.app_blob_refs r WHERE r.sha256 = b.sha256);
      IF FOUND THEN n := n + 1; END IF;
    EXCEPTION WHEN restrict_violation OR foreign_key_violation THEN
      NULL;
    END;
  END LOOP;
  RETURN n;
END $$;

REVOKE ALL ON FUNCTION app_blob_put(text, text, bytea), app_blob_read(uuid, text), app_blob_has(text), app_blob_link(uuid, jsonb), app_blob_unlink(uuid), app_blob_sweep(text[]) FROM PUBLIC;

-- Ownership bracket as in 1154: a non-superuser migrator needs SET on the role for ALTER FUNCTION ... OWNER TO, and the role holds CREATE on public only for that transfer.
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'app_blob_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on app_blob_definer; cannot ALTER FUNCTION ... OWNER TO it';
    END IF;
    GRANT app_blob_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
  GRANT CREATE ON SCHEMA public TO app_blob_definer;
END
$$;
ALTER FUNCTION app_blob_put(text, text, bytea) OWNER TO app_blob_definer;
ALTER FUNCTION app_blob_read(uuid, text) OWNER TO app_blob_definer;
ALTER FUNCTION app_blob_has(text) OWNER TO app_blob_definer;
ALTER FUNCTION app_blob_link(uuid, jsonb) OWNER TO app_blob_definer;
ALTER FUNCTION app_blob_unlink(uuid) OWNER TO app_blob_definer;
ALTER FUNCTION app_blob_sweep(text[]) OWNER TO app_blob_definer;
GRANT EXECUTE ON FUNCTION app_blob_put(text, text, bytea), app_blob_read(uuid, text), app_blob_has(text), app_blob_link(uuid, jsonb), app_blob_unlink(uuid), app_blob_sweep(text[]) TO app_user, platform_ops;
REVOKE CREATE ON SCHEMA public FROM app_blob_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE app_blob_definer FROM CURRENT_USER;
  END IF;
END
$$;
