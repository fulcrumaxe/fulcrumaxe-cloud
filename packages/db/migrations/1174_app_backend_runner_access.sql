-- Forge workspace apps FA-11b: what a runner may read and write about an app backend, and the one function a person's start needs to move a backend off its old machine. Nothing offers these jobs yet (no runner lists app_backend_v1; FA-12
-- turns it on), so this changes no live behaviour.
--
--   app_backend_secret_definer   a new NOLOGIN role. It owns app_backend_secrets and nothing else, and it is the only role that can read app_install_secrets.sealed (1170 left that column to it). app_user cannot become it.
--   app_backend_secrets(job)     the sealed values of the secrets a start job names, for a job that is delivered to the calling runner's session, not ended or expired, current (the install's generation and wanted state) and a start.
--   app_backend_report(install, state, code)   the runner's report: a closed state and a closed code, written only for an install whose current assignment names the calling runner. No free text.
--   app_backend_desired(limit)   the installs this runner is to run, derived on every read from the assignment, install scope, account, surface (when set off), plan cap and the isolation table. Empty means stop all.
--   app_backend_file(job, path)  a file of the job's own version: the path must be in the job's signed list and the install's version must still hold that exact file (sha256), else job_stale.
--   app_backend_holder(app) and app_backend_issue_old_stop(...)   a person's start on another machine also stops the old one: the first names where the backend runs now, the second records the stop job for it
--                                (it changes nothing else: the start, the generation and the assignment are 1170's).
--   app_backends.reported_code   the code that goes with reported_state; cleared whenever the state is (a new issue clears it).
-- The last five are owned by 1170's app_backend_definer, which already reads and writes what they need.
--
-- Numbered 1174 by the Team Lead. 1171 to 1173 are open and merge first; re-check against main right before merging.
-- Expand-only. Rollback: DROP the six functions, DROP TRIGGER app_backends_clear_code and DROP FUNCTION app_backend_clear_code, DROP COLUMN app_backends.reported_code, DROP ROLE app_backend_secret_definer.

DO $$
DECLARE
  n text := 'app_backend_secret_definer';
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

ALTER TABLE app_backends ADD COLUMN reported_code text
  CHECK (reported_code IN ('none', 'start_failed', 'bundle_mismatch', 'secret_unavailable', 'exit_nonzero', 'out_of_memory', 'disk_full', 'resource_limit', 'egress_abuse', 'unsupported'));
CREATE FUNCTION app_backend_clear_code() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.reported_state IS NULL THEN NEW.reported_code := NULL; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER app_backends_clear_code BEFORE UPDATE ON app_backends FOR EACH ROW EXECUTE FUNCTION app_backend_clear_code();

-- The secret role reads, by column, only what the pull needs, in the session's account.
GRANT USAGE ON SCHEMA public TO app_backend_secret_definer;
GRANT SELECT (id, deleted_at) ON accounts TO app_backend_secret_definer;
GRANT SELECT (id, account_id, runner_id, install_id, kind, state, expires_at, job) ON machine_jobs TO app_backend_secret_definer;
GRANT SELECT (install_id, account_id, runner_id, generation, desired) ON app_backends TO app_backend_secret_definer;
GRANT SELECT (install_id, account_id, name, sealed) ON app_install_secrets TO app_backend_secret_definer;
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['machine_jobs', 'app_backends', 'app_install_secrets'] LOOP
    EXECUTE format('CREATE POLICY app_backend_secret_use ON %I FOR SELECT TO app_backend_secret_definer USING (account_id = NULLIF(current_setting(''app.account_id'', true), '''')::uuid)', t);
  END LOOP;
END
$$;
CREATE POLICY app_backend_secret_use ON accounts FOR SELECT TO app_backend_secret_definer USING (id = NULLIF(current_setting('app.account_id', true), '')::uuid);

-- ---- ownership: the migration role holds both definers only to hand the functions over (1053's shape) ----------------------------------------------------
DO $$
DECLARE
  r text;
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    FOREACH r IN ARRAY ARRAY['app_backend_definer', 'app_backend_secret_definer'] LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = r::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
        RAISE EXCEPTION 'current_user has no ADMIN option on %; cannot ALTER FUNCTION ... OWNER TO it', r;
      END IF;
      EXECUTE format('GRANT %I TO CURRENT_USER WITH INHERIT TRUE, SET TRUE', r);
    END LOOP;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO app_backend_definer, app_backend_secret_definer;

-- The values of the secrets a start names, still sealed (the route opens them with the machine key). The caller is a runner session of an active account; the job is its own, a start, delivered, inside its life, and still the
-- install's current one. Every declared name must have a stored value (secret_not_set). Refusals are named by message; the route maps them. Nothing here logs or returns anything but the sealed bytes and the name.
CREATE FUNCTION app_backend_secrets(p_job uuid)
RETURNS TABLE (o_name text, o_sealed bytea, o_account uuid, o_install uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  raw  text := lower(COALESCE(current_setting('app.runner_id', true), ''));
  j    record;
  names jsonb;
BEGIN
  IF session_user = 'platform_ops' OR acct IS NULL OR raw !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR NOT EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = acct AND a.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'app_backend_secrets: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT x.install_id, x.state, x.expires_at, x.job INTO j FROM public.machine_jobs x
   WHERE x.id = p_job AND x.account_id = acct AND x.runner_id = raw::uuid AND x.install_id IS NOT NULL AND x.kind = 'app_backend_start';
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  IF j.state <> 'delivered' OR j.expires_at <= now() OR NOT EXISTS (
       SELECT 1 FROM public.app_backends b WHERE b.account_id = acct AND b.install_id = j.install_id AND b.runner_id = raw::uuid AND b.desired = 'running' AND b.generation::text = j.job #>> '{job,generation}') THEN
    RAISE EXCEPTION 'job_not_active';
  END IF;
  names := COALESCE(j.job #> '{job,secret_names}', '[]');
  IF (SELECT count(*) FROM public.app_install_secrets s WHERE s.account_id = acct AND s.install_id = j.install_id AND names ? s.name) <> jsonb_array_length(names) THEN RAISE EXCEPTION 'secret_not_set'; END IF;
  RETURN QUERY SELECT s.name, s.sealed, s.account_id, s.install_id FROM public.app_install_secrets s WHERE s.account_id = acct AND s.install_id = j.install_id AND names ? s.name ORDER BY s.name;
END $$;

-- The runner's report. Closed state and code; accepted only while the install's current assignment names this runner (any other install, runner or account is not_found to the route). The ranking in app_backend_desired uses
-- updated_at, which a report must not move.
CREATE FUNCTION app_backend_report(p_install uuid, p_state text, p_code text)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  raw  text := lower(COALESCE(current_setting('app.runner_id', true), ''));
BEGIN
  IF session_user = 'platform_ops' OR acct IS NULL OR raw !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR NOT EXISTS (SELECT 1 FROM public.runners r WHERE r.id = raw::uuid AND r.account_id = acct AND r.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'app_backend_report: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_state IS NULL OR p_state NOT IN ('starting', 'running', 'crashed', 'resource_abuse', 'stopped', 'failed')
     OR p_code IS NULL OR p_code NOT IN ('none', 'start_failed', 'bundle_mismatch', 'secret_unavailable', 'exit_nonzero', 'out_of_memory', 'disk_full', 'resource_limit', 'egress_abuse', 'unsupported') THEN
    RAISE EXCEPTION 'app_backend_report: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  UPDATE public.app_backends b SET reported_state = p_state, reported_code = p_code, reported_at = now() WHERE b.install_id = p_install AND b.account_id = acct AND b.runner_id = raw::uuid;
  RETURN FOUND;
END $$;

-- What this runner is to run now. Derived from our rows on every call, never stored: the install is the account's with backend:call still approved, its assignment names this runner and wants it running, the account is active
-- and the apps surface not set off, the plan allows it (the oldest assignments first, up to the cap the route passes; absent or 0 allows none) and the isolation table, derived now, allows it.
CREATE FUNCTION app_backend_desired(p_limit integer)
RETURNS TABLE (o_install uuid, o_generation integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  raw  text := lower(COALESCE(current_setting('app.runner_id', true), ''));
BEGIN
  IF session_user = 'platform_ops' OR acct IS NULL OR raw !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR NOT EXISTS (SELECT 1 FROM public.runners r WHERE r.id = raw::uuid AND r.account_id = acct AND r.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'app_backend_desired: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = acct AND a.deleted_at IS NULL)
     OR COALESCE((SELECT s.state FROM public.account_surfaces s WHERE s.account_id = acct AND s.surface_key = 'apps'), (SELECT e.state FROM public.surface_settings e WHERE e.surface_key = 'apps')) = 'off' THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT x.install_id, x.generation FROM (
      SELECT b.install_id, b.generation, b.runner_id, row_number() OVER (ORDER BY b.updated_at, b.install_id) AS rn
        FROM public.app_backends b WHERE b.account_id = acct AND b.desired = 'running') x
     WHERE x.runner_id = raw::uuid AND x.rn <= GREATEST(COALESCE(p_limit, 0), 0)
       AND EXISTS (SELECT 1 FROM public.app_install_scopes sc WHERE sc.install_id = x.install_id AND sc.scope = 'backend:call')
       AND public.app_backend_isolation(x.install_id, raw::uuid) = 'allowed'
     ORDER BY x.install_id;
END $$;

-- A file of the job's own version. The same job checks as the secret pull (a start, this runner's, delivered, in its life, current); the path must be one of the job's signed files, and the install's version must still list that path
-- with that sha256 (an install updated since is job_stale). It answers where to read the bytes (the version holds them: app_blob_read) and what they must be.
CREATE FUNCTION app_backend_file(p_job uuid, p_path text)
RETURNS TABLE (o_holder uuid, o_sha256 text, o_size integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  raw  text := lower(COALESCE(current_setting('app.runner_id', true), ''));
  j    record;
  f    jsonb;
  ver  uuid;
BEGIN
  IF session_user = 'platform_ops' OR acct IS NULL OR raw !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR NOT EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = acct AND a.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'app_backend_file: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT x.install_id, x.state, x.expires_at, x.job INTO j FROM public.machine_jobs x
   WHERE x.id = p_job AND x.account_id = acct AND x.runner_id = raw::uuid AND x.install_id IS NOT NULL AND x.kind = 'app_backend_start';
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  IF j.state <> 'delivered' OR j.expires_at <= now() OR NOT EXISTS (
       SELECT 1 FROM public.app_backends b WHERE b.account_id = acct AND b.install_id = j.install_id AND b.runner_id = raw::uuid AND b.desired = 'running' AND b.generation::text = j.job #>> '{job,generation}') THEN
    RAISE EXCEPTION 'job_not_active';
  END IF;
  SELECT e INTO f FROM jsonb_array_elements(COALESCE(j.job #> '{job,files}', '[]')) e WHERE e ->> 'path' = p_path;
  IF f IS NULL THEN RAISE EXCEPTION 'not_found'; END IF;
  SELECT i.version_id INTO ver FROM public.app_installs i WHERE i.id = j.install_id AND i.account_id = acct;
  IF ver IS NULL OR NOT EXISTS (SELECT 1 FROM public.app_versions v, jsonb_array_elements(v.files) e WHERE v.id = ver AND v.account_id = acct AND e ->> 'path' = p_path AND e ->> 'sha256' = f ->> 'sha256') THEN
    RAISE EXCEPTION 'job_stale';
  END IF;
  RETURN QUERY SELECT ver, f ->> 'sha256', (f ->> 'size')::integer;
END $$;

-- Where an app's backend runs now (the machine whose assignment wants it running), for a person's start on another machine. A person only, as 1170's app_backend_prepare: an owner or admin of the active account, never a runner's session.
CREATE FUNCTION app_backend_holder(p_app uuid) RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  usr  uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
BEGIN
  IF session_user = 'platform_ops' OR acct IS NULL OR usr IS NULL OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL OR NOT public.account_is_active(acct)
     OR NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = usr AND m.role IN ('owner', 'admin')) THEN
    RAISE EXCEPTION 'app_backend: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN (SELECT b.runner_id FROM public.app_installs i JOIN public.app_backends b ON b.account_id = i.account_id AND b.install_id = i.id
           WHERE i.app_id = p_app AND i.account_id = acct AND b.desired = 'running');
END $$;

-- The stop job for the machine an install has just moved off. It is called after the start on the new machine was issued (so the assignment names that one), and it takes nothing from it: it records one stop job for the old
-- machine at the assignment's own generation (the old machine's memory is per machine, and it is no longer listed) and writes nothing else. It refuses signed bytes that disagree with what it derived.
CREATE FUNCTION app_backend_issue_old_stop(p_job uuid, p_app uuid, p_old_runner uuid, p_signed jsonb, p_issued_at timestamptz, p_expires_at timestamptz)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  usr  uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
  inst uuid; run uuid; gen integer; org text;
  j jsonb := p_signed -> 'job';
BEGIN
  IF session_user = 'platform_ops' OR acct IS NULL OR usr IS NULL OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL OR NOT public.account_is_active(acct)
     OR NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = usr AND m.role IN ('owner', 'admin')) THEN
    RAISE EXCEPTION 'app_backend: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT i.id, b.runner_id, b.generation, CASE WHEN a.origin = 'authored' THEN 'authored' ELSE 'marketplace' END INTO inst, run, gen, org
    FROM public.apps a JOIN public.app_installs i ON i.app_id = a.id AND i.account_id = a.account_id JOIN public.app_backends b ON b.account_id = i.account_id AND b.install_id = i.id
   WHERE a.id = p_app AND a.account_id = acct AND b.desired = 'running';
  IF inst IS NULL OR run = p_old_runner OR NOT EXISTS (SELECT 1 FROM public.runners r WHERE r.id = p_old_runner AND r.account_id = acct) THEN RAISE EXCEPTION 'no_backend'; END IF;
  IF p_signed #>> '{job,kind}' IS DISTINCT FROM 'app_backend_stop' OR j ->> 'install_id' IS DISTINCT FROM inst::text OR j ->> 'runner_id' IS DISTINCT FROM p_old_runner::text
     OR j ->> 'generation' IS DISTINCT FROM gen::text OR j ->> 'origin' IS DISTINCT FROM org OR j ->> 'job_id' IS DISTINCT FROM p_job::text THEN
    RAISE EXCEPTION 'job_mismatch';
  END IF;
  INSERT INTO public.machine_jobs (id, account_id, runner_id, install_id, kind, job, issued_at, expires_at) VALUES (p_job, acct, p_old_runner, inst, 'app_backend_stop', p_signed, p_issued_at, p_expires_at);
END $$;

REVOKE ALL ON FUNCTION app_backend_secrets(uuid), app_backend_report(uuid, text, text), app_backend_desired(integer), app_backend_file(uuid, text), app_backend_holder(uuid),
  app_backend_issue_old_stop(uuid, uuid, uuid, jsonb, timestamptz, timestamptz) FROM PUBLIC;
ALTER FUNCTION app_backend_secrets(uuid) OWNER TO app_backend_secret_definer;
ALTER FUNCTION app_backend_report(uuid, text, text) OWNER TO app_backend_definer;
ALTER FUNCTION app_backend_desired(integer) OWNER TO app_backend_definer;
ALTER FUNCTION app_backend_file(uuid, text) OWNER TO app_backend_definer;
ALTER FUNCTION app_backend_holder(uuid) OWNER TO app_backend_definer;
ALTER FUNCTION app_backend_issue_old_stop(uuid, uuid, uuid, jsonb, timestamptz, timestamptz) OWNER TO app_backend_definer;
GRANT EXECUTE ON FUNCTION app_backend_secrets(uuid), app_backend_report(uuid, text, text), app_backend_desired(integer), app_backend_file(uuid, text), app_backend_holder(uuid),
  app_backend_issue_old_stop(uuid, uuid, uuid, jsonb, timestamptz, timestamptz) TO app_user;
REVOKE CREATE ON SCHEMA public FROM app_backend_definer, app_backend_secret_definer;
DO $$
DECLARE
  r text;
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    FOREACH r IN ARRAY ARRAY['app_backend_definer', 'app_backend_secret_definer'] LOOP
      EXECUTE format('REVOKE %I FROM CURRENT_USER', r);
    END LOOP;
  END IF;
END
$$;
