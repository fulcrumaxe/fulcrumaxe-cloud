-- Forge workspace apps FA-11a: the schema and the issue path of an app's backend jobs. Nothing offers these jobs yet (no runner lists app_backend_v1; FA-12 turns it on), so this changes no live behaviour.
--
--   machine_jobs      takes the kinds app_backend_start, app_backend_stop and app_backend_delete. repo_id becomes nullable and install_id is added: a job of these kinds has an install and no repository,
--                     every other kind the reverse (machine_jobs_home_check). (account_id, install_id) references app_installs, which gains UNIQUE (account_id, id). machine_jobs_job_binds also holds install_id
--                     to the signed bytes, and an app job is at most 8 KiB.
--   apps.origin       authored (the default, so app_create writes it) or marketplace. Only definers write it. The isolation function treats anything but 'authored' as marketplace.
--   app_backends      one row per install that has had a job: the machine, a generation counted up by every start, stop and delete, and the state wanted. Written only by the definers below.
--   app_install_secrets  the installer's sealed secret values. This file only reads the names (the issue refuses a declared secret with no value, secret_not_set); FA-16 writes, FA-11b's pull route reads the values.
--   app_backend_isolation(install, runner)   the truth table: a marketplace app runs on a microVM machine, or on a machine with no engine project placed on it. Derived from runner_facts and project_placements on
--                     every call, never stored, and it takes no flag from a caller.
--   app_backend_prepare / app_backend_issue / app_backend_offerable   the person's checks and the one write, and the runner's offer check, owned by app_backend_definer (NOLOGIN, 1053's shape).
--   The capability list takes app_backend_v1 (1125's list, nothing dropped, it last).
--
-- Numbered 1170 by the Team Lead. 1167 to 1169 are open and merge first; re-check against main right before merging.
-- Expand-only. Rollback: DROP the four functions, DROP TABLE app_install_secrets, app_backends, DELETE the app_backend_* machine_jobs rows, DROP the install_id column (and with it the home, size and job_binds checks
-- and the foreign key), restore 1111's kind check, 1053's job_binds check and repo_id NOT NULL, DROP COLUMN apps.origin, DROP CONSTRAINT app_installs_account_id_key, restore 1125's capability list, DROP ROLE app_backend_definer.

DO $$
DECLARE
  n text := 'app_backend_definer';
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

ALTER TABLE apps ADD COLUMN origin text NOT NULL DEFAULT 'authored';
ALTER TABLE app_installs ADD CONSTRAINT app_installs_account_id_key UNIQUE (account_id, id);

CREATE TABLE app_backends (
  install_id  uuid        PRIMARY KEY,
  account_id  uuid        NOT NULL,
  runner_id   uuid        NOT NULL,
  generation  integer     NOT NULL CHECK (generation >= 1),
  desired     text        NOT NULL CHECK (desired IN ('running', 'stopped', 'deleted')),
  reported_state text     CHECK (reported_state IN ('starting', 'running', 'crashed', 'resource_abuse', 'stopped', 'failed')),
  reported_at timestamptz,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (account_id, install_id) REFERENCES app_installs (account_id, id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, runner_id) REFERENCES runners (account_id, id) ON DELETE CASCADE
);
CREATE INDEX app_backends_account_running_idx ON app_backends (account_id) WHERE desired = 'running';

CREATE TABLE app_install_secrets (
  install_id uuid        NOT NULL,
  account_id uuid        NOT NULL,
  name       text        NOT NULL CHECK (name ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  sealed     bytea       NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (install_id, name),
  FOREIGN KEY (account_id, install_id) REFERENCES app_installs (account_id, id) ON DELETE CASCADE
);
ALTER TABLE app_backends ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_backends FORCE ROW LEVEL SECURITY;
ALTER TABLE app_install_secrets ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_install_secrets FORCE ROW LEVEL SECURITY;
REVOKE ALL ON app_backends, app_install_secrets FROM PUBLIC;

ALTER TABLE machine_jobs
  ALTER COLUMN repo_id DROP NOT NULL,
  ADD COLUMN install_id uuid,
  DROP CONSTRAINT machine_jobs_kind_check,
  ADD CONSTRAINT machine_jobs_kind_check CHECK (kind IN ('project_setup', 'engine_update', 'engine_session_start', 'engine_session_stop', 'engine_session_delete', 'project_remove', 'twin_seed', 'twin_publish', 'twin_sync',
    'app_backend_start', 'app_backend_stop', 'app_backend_delete')),
  ADD CONSTRAINT machine_jobs_home_check CHECK ((kind IN ('app_backend_start', 'app_backend_stop', 'app_backend_delete')) = (install_id IS NOT NULL) AND (install_id IS NOT NULL) = (repo_id IS NULL) AND (install_id IS NULL OR setup_id IS NULL)),
  ADD CONSTRAINT machine_jobs_app_size_check CHECK (install_id IS NULL OR octet_length(job::text) <= 8192),
  ADD FOREIGN KEY (account_id, install_id) REFERENCES app_installs (account_id, id) ON DELETE CASCADE,
  DROP CONSTRAINT machine_jobs_job_binds,
  ADD CONSTRAINT machine_jobs_job_binds CHECK (COALESCE(job #>> '{job,job_id}' = id::text AND job #>> '{job,kind}' = kind AND job #>> '{job,runner_id}' = runner_id::text AND (job #>> '{job,setup_id}') IS NOT DISTINCT FROM setup_id::text
    AND (job #>> '{job,install_id}') IS NOT DISTINCT FROM install_id::text AND (job #>> '{job,issued_at}')::timestamptz = issued_at AND (job #>> '{job,expires_at}')::timestamptz = expires_at, false));
CREATE INDEX machine_jobs_install_idx ON machine_jobs (account_id, install_id) WHERE install_id IS NOT NULL;
GRANT SELECT (install_id) ON machine_jobs TO app_user;

-- What the definers read and write, by column, in the session's account. The sealed column of app_install_secrets is not among it.
GRANT USAGE ON SCHEMA public TO app_backend_definer;
GRANT SELECT (surface_key, state) ON surface_settings TO app_backend_definer;
GRANT SELECT (account_id, surface_key, state) ON account_surfaces TO app_backend_definer;
GRANT SELECT (id, deleted_at) ON accounts TO app_backend_definer;
GRANT SELECT (account_id, user_id, role) ON account_members TO app_backend_definer;
GRANT SELECT (id, account_id, revoked_at) ON runners TO app_backend_definer;
GRANT SELECT (runner_id, account_id, sandbox_engine) ON runner_facts TO app_backend_definer;
GRANT SELECT (account_id, runner_id) ON project_placements TO app_backend_definer;
GRANT SELECT (id, account_id, origin) ON apps TO app_backend_definer;
GRANT SELECT ON app_installs TO app_backend_definer;
GRANT SELECT (install_id, scope) ON app_install_scopes TO app_backend_definer;
GRANT SELECT (id, account_id, manifest, files) ON app_versions TO app_backend_definer;
GRANT SELECT (sha256, size) ON app_blobs TO app_backend_definer;
GRANT SELECT (install_id, name) ON app_install_secrets TO app_backend_definer;
GRANT SELECT, INSERT, UPDATE ON app_backends TO app_backend_definer;
GRANT SELECT, INSERT, UPDATE ON machine_jobs TO app_backend_definer;
DO $$
DECLARE
  t text;
  mine text := 'account_id = NULLIF(current_setting(''app.account_id'', true), '''')::uuid';
BEGIN
  FOREACH t IN ARRAY ARRAY['account_surfaces', 'account_members', 'runners', 'runner_facts', 'project_placements', 'apps', 'app_installs', 'app_versions', 'app_install_secrets'] LOOP
    EXECUTE format('CREATE POLICY app_backend_definer_use ON %I FOR SELECT TO app_backend_definer USING (%s)', t, mine);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['app_backends', 'machine_jobs'] LOOP
    EXECUTE format('CREATE POLICY app_backend_definer_use ON %I FOR ALL TO app_backend_definer USING (%s) WITH CHECK (%s)', t, mine, mine);
  END LOOP;
END
$$;
CREATE POLICY app_backend_definer_use ON accounts FOR SELECT TO app_backend_definer USING (id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY app_backend_definer_use ON app_install_scopes FOR SELECT TO app_backend_definer USING (true);
CREATE POLICY app_backend_definer_use ON surface_settings FOR SELECT TO app_backend_definer USING (true);
CREATE POLICY app_backend_definer_use ON app_blobs FOR SELECT TO app_backend_definer USING (true);

-- ---- ownership: the migration role holds app_backend_definer only to hand the functions over (1053's shape) ----------------------------------------------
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

-- The truth table for a marketplace app (an untrusted author): a microVM machine, or a machine with no engine project placed on it. Both facts come from our own rows on every call; the function takes no flag.
-- An app the account made itself is not subject to it. Anything but 'authored' counts as marketplace, so an unknown value fails closed. Private to the definer.
CREATE FUNCTION app_backend_isolation(p_install uuid, p_runner uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT COALESCE((
    SELECT CASE
      WHEN a.origin = 'authored' THEN 'allowed'
      WHEN EXISTS (SELECT 1 FROM public.runner_facts f WHERE f.account_id = i.account_id AND f.runner_id = p_runner AND f.sandbox_engine = 'microvm') THEN 'allowed'
      WHEN NOT EXISTS (SELECT 1 FROM public.project_placements pl WHERE pl.account_id = i.account_id AND pl.runner_id = p_runner) THEN 'allowed'
      ELSE 'machine_not_isolated' END
    FROM public.app_installs i JOIN public.apps a ON a.id = i.app_id AND a.account_id = i.account_id
   WHERE i.id = p_install AND i.account_id = NULLIF(current_setting('app.account_id', true), '')::uuid), 'machine_not_isolated');
$$;

-- Every check of a job, and what the cloud signs: the install, the machine, the origin, the next generation, the backend block and the server-dist files with their sizes. A person only (an owner or admin of the active
-- account), never a runner's session or platform_ops. A start also needs the apps surface not set off (an account's setting, else the environment's; the route's own gate adds the catalogue default), backend:call approved, the plan cap (counted under a lock, as app_create does), the isolation table and a stored value for
-- every declared secret. A stop or delete is the safe direction: it needs none of these and goes to the machine that holds the backend, whatever the caller named. Refusals are named by message.
CREATE FUNCTION app_backend_prepare(p_app uuid, p_runner uuid, p_kind text, p_limit integer)
RETURNS TABLE (o_install uuid, o_runner uuid, o_origin text, o_generation integer, o_backend jsonb, o_files jsonb)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  usr  uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
  inst uuid; ver uuid; org text; run uuid; gen integer; bk jsonb; fl jsonb := '[]'; nm text;
BEGIN
  IF session_user = 'platform_ops' OR acct IS NULL OR usr IS NULL OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL OR NOT public.account_is_active(acct)
     OR NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = usr AND m.role IN ('owner', 'admin')) THEN
    RAISE EXCEPTION 'app_backend: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('app_backend_start', 'app_backend_stop', 'app_backend_delete') THEN RAISE EXCEPTION 'app_backend: invalid argument' USING ERRCODE = 'invalid_parameter_value'; END IF;
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN RAISE EXCEPTION 'app_backend requires READ COMMITTED isolation' USING ERRCODE = 'invalid_transaction_state'; END IF;
  SELECT i.id, i.version_id, CASE WHEN a.origin = 'authored' THEN 'authored' ELSE 'marketplace' END INTO inst, ver, org FROM public.apps a JOIN public.app_installs i ON i.app_id = a.id AND i.account_id = a.account_id WHERE a.id = p_app AND a.account_id = acct;
  IF inst IS NULL THEN RAISE EXCEPTION 'app_not_installed'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('app_backend:' || inst::text, 0));
  SELECT b.runner_id, b.generation INTO run, gen FROM public.app_backends b WHERE b.install_id = inst;
  IF p_kind <> 'app_backend_start' THEN
    IF run IS NULL THEN RAISE EXCEPTION 'no_backend'; END IF;
    RETURN QUERY SELECT inst, run, org, gen + 1, NULL::jsonb, fl;
    RETURN;
  END IF;
  IF COALESCE((SELECT a.state FROM public.account_surfaces a WHERE a.account_id = acct AND a.surface_key = 'apps'), (SELECT e.state FROM public.surface_settings e WHERE e.surface_key = 'apps')) = 'off' THEN RAISE EXCEPTION 'surface_off'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.app_install_scopes s WHERE s.install_id = inst AND s.scope = 'backend:call') THEN RAISE EXCEPTION 'scope_not_approved'; END IF;
  SELECT v.manifest -> 'backend' INTO bk FROM public.app_versions v WHERE v.id = ver AND v.account_id = acct;
  IF jsonb_typeof(bk) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'no_backend'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.runners r WHERE r.id = p_runner AND r.account_id = acct AND r.revoked_at IS NULL) THEN RAISE EXCEPTION 'runner_not_found'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('app_backend_cap:' || acct::text, 0));
  IF (SELECT count(*) FROM public.app_backends b WHERE b.account_id = acct AND b.desired = 'running' AND b.install_id <> inst) >= GREATEST(COALESCE(p_limit, 0), 0) THEN RAISE EXCEPTION 'backend_not_in_plan'; END IF;
  IF public.app_backend_isolation(inst, p_runner) <> 'allowed' THEN RAISE EXCEPTION 'machine_not_isolated'; END IF;
  FOR nm IN SELECT s ->> 'name' FROM jsonb_array_elements(COALESCE(bk -> 'secrets', '[]')) s LOOP
    IF nm !~ '^[A-Z][A-Z0-9_]{0,63}$' OR nm ~* '^(PATH|HOME|USER|SHELL|TMPDIR|HTTP_PROXY|HTTPS_PROXY|NO_PROXY|ALL_PROXY)$' OR nm ~* '^(NODE_|LD_|DYLD_|FX_|SSL_|NPM_)' THEN RAISE EXCEPTION 'secret_name_refused'; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.app_install_secrets x WHERE x.install_id = inst AND x.name = nm) THEN RAISE EXCEPTION 'secret_not_set'; END IF;
  END LOOP;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('path', f ->> 'path', 'sha256', f ->> 'sha256', 'size', b.size) ORDER BY f ->> 'path'), '[]') INTO fl
    FROM public.app_versions v CROSS JOIN LATERAL jsonb_array_elements(v.files) f JOIN public.app_blobs b ON b.sha256 = f ->> 'sha256' WHERE v.id = ver AND (f ->> 'path') LIKE 'server-dist/%';
  RETURN QUERY SELECT inst, p_runner, org, COALESCE(gen, 0) + 1, bk, fl;
END $$;

-- The one write. It runs the checks again under the same locks, refuses signed bytes that disagree with what it derived (the install, the machine, the generation, the origin and, for a start, the backend block),
-- replaces the install's jobs that are still waiting, records the job and counts the generation up. Returns the generation.
CREATE FUNCTION app_backend_issue(p_job uuid, p_app uuid, p_runner uuid, p_kind text, p_signed jsonb, p_issued_at timestamptz, p_expires_at timestamptz, p_limit integer)
RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  r record;
  j jsonb := p_signed -> 'job';
BEGIN
  SELECT * INTO r FROM public.app_backend_prepare(p_app, p_runner, p_kind, p_limit);
  IF j ->> 'install_id' IS DISTINCT FROM r.o_install::text OR j ->> 'runner_id' IS DISTINCT FROM r.o_runner::text OR j ->> 'generation' IS DISTINCT FROM r.o_generation::text OR j ->> 'origin' IS DISTINCT FROM r.o_origin
     OR (p_kind = 'app_backend_start' AND (j ->> 'entry' IS DISTINCT FROM r.o_backend ->> 'entry' OR j -> 'egress_hosts' IS DISTINCT FROM r.o_backend -> 'egress' OR j -> 'egress_from_secret' IS DISTINCT FROM r.o_backend -> 'egress_from_secret'
         OR j -> 'secret_names' IS DISTINCT FROM COALESCE((SELECT jsonb_agg(s ->> 'name') FROM jsonb_array_elements(r.o_backend -> 'secrets') s), '[]') OR j -> 'files' IS DISTINCT FROM r.o_files)) THEN
    RAISE EXCEPTION 'job_mismatch';
  END IF;
  UPDATE public.machine_jobs SET state = 'superseded' WHERE account_id = acct AND install_id = r.o_install AND state = 'issued';
  INSERT INTO public.machine_jobs (id, account_id, runner_id, install_id, kind, job, issued_at, expires_at) VALUES (p_job, acct, r.o_runner, r.o_install, p_kind, p_signed, p_issued_at, p_expires_at);
  INSERT INTO public.app_backends (install_id, account_id, runner_id, generation, desired)
  VALUES (r.o_install, acct, r.o_runner, r.o_generation, CASE p_kind WHEN 'app_backend_start' THEN 'running' WHEN 'app_backend_stop' THEN 'stopped' ELSE 'deleted' END)
  ON CONFLICT (install_id) DO UPDATE SET runner_id = EXCLUDED.runner_id, generation = EXCLUDED.generation, desired = EXCLUDED.desired, reported_state = NULL, reported_at = NULL, updated_at = now();
  RETURN r.o_generation;
END $$;

-- The offer check, in a runner's session: the job is this runner's, and a start is offered only while it is still the install's current one (its generation, the state wanted) and the isolation table, derived now, allows it.
CREATE FUNCTION app_backend_offerable(p_job uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT COALESCE((
    SELECT j.kind <> 'app_backend_start' OR (b.desired = 'running' AND b.runner_id = j.runner_id AND b.generation::text = j.job #>> '{job,generation}' AND public.app_backend_isolation(j.install_id, j.runner_id) = 'allowed')
      FROM public.machine_jobs j LEFT JOIN public.app_backends b ON b.account_id = j.account_id AND b.install_id = j.install_id
     WHERE j.id = p_job AND j.account_id = NULLIF(current_setting('app.account_id', true), '')::uuid AND j.install_id IS NOT NULL AND session_user <> 'platform_ops'
       AND j.runner_id::text = lower(COALESCE(current_setting('app.runner_id', true), ''))), false);
$$;

REVOKE ALL ON FUNCTION app_backend_isolation(uuid, uuid), app_backend_prepare(uuid, uuid, text, integer), app_backend_issue(uuid, uuid, uuid, text, jsonb, timestamptz, timestamptz, integer), app_backend_offerable(uuid) FROM PUBLIC;
ALTER FUNCTION app_backend_isolation(uuid, uuid) OWNER TO app_backend_definer;
ALTER FUNCTION app_backend_prepare(uuid, uuid, text, integer) OWNER TO app_backend_definer;
ALTER FUNCTION app_backend_issue(uuid, uuid, uuid, text, jsonb, timestamptz, timestamptz, integer) OWNER TO app_backend_definer;
ALTER FUNCTION app_backend_offerable(uuid) OWNER TO app_backend_definer;
GRANT EXECUTE ON FUNCTION app_backend_prepare(uuid, uuid, text, integer), app_backend_issue(uuid, uuid, uuid, text, jsonb, timestamptz, timestamptz, integer), app_backend_offerable(uuid) TO app_user;
REVOKE CREATE ON SCHEMA public FROM app_backend_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE app_backend_definer FROM CURRENT_USER;
  END IF;
END
$$;

-- ---- the capability: a hello that declares 'app_backend_v1' must store (1125's list, nothing dropped, 'app_backend_v1' last) ----------------------------------
ALTER TABLE runner_capabilities DROP CONSTRAINT runner_capabilities_values_check;
ALTER TABLE runner_capabilities ADD CONSTRAINT runner_capabilities_values_check
  CHECK (array_ndims(capabilities) IS NULL OR (array_ndims(capabilities) = 1 AND capabilities <@ ARRAY['proposal_verifier', 'wake_v1', 'plane_merge_v1', 'memory_limit_v1', 'plane_merge_queue_v1', 'discovery_analyst', 'conflict_facts_v1', 'ordered_facts_v1', 'tip_publish_v1', 'mem_proposal_v1', 'browser_chrome_v1', 'deploy_order_v1', 'browser_playwright_v1', 'overlap_facts_v1', 'engine_bridge_v1', 'sandbox_commands_v1', 'watch_mode_v1', 'kvm_fact_v1', 'preflight_v1', 'heartbeat_inventory_v1', 'device_register_v1', 'project_setup_v1', 'survey_v1', 'engine_session_v1', 'machine_login_v1', 'repo_token_refresh_v1', 'engine_lease_v1', 'survey_public_v1', 'twin_v1', 'platform_fact_v1', 'engine_carry_v1', 'gh_login_v1', 'app_backend_v1']::text[]));

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'runner_capabilities_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on runner_capabilities_definer; cannot replace runner_capabilities_record';
    END IF;
    EXECUTE 'GRANT runner_capabilities_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE';
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION runner_capabilities_record(p_capabilities text[])
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  raw  text := COALESCE(current_setting('app.runner_id', true), '');
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'runner_capabilities_record: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- A live runner of an active account, named by the session: no runner in the session, a revoked one or another account's one writes nothing.
  IF acct IS NULL OR NOT account_is_active(acct) OR raw !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR NOT EXISTS (SELECT 1 FROM public.runners r WHERE r.id = raw::uuid AND r.account_id = acct AND r.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'runner_capabilities_record: the session is not a live runner of an active account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Closed codes, each once, a flat list: anything else is refused, not repaired, so what is stored is exactly what was sent.
  IF p_capabilities IS NULL OR (cardinality(p_capabilities) > 0 AND array_ndims(p_capabilities) <> 1)
     OR EXISTS (SELECT 1 FROM unnest(p_capabilities) c WHERE c IS NULL OR c <> ALL (ARRAY['proposal_verifier', 'wake_v1', 'plane_merge_v1', 'memory_limit_v1', 'plane_merge_queue_v1', 'discovery_analyst', 'conflict_facts_v1', 'ordered_facts_v1', 'tip_publish_v1', 'mem_proposal_v1', 'browser_chrome_v1', 'deploy_order_v1', 'browser_playwright_v1', 'overlap_facts_v1', 'engine_bridge_v1', 'sandbox_commands_v1', 'watch_mode_v1', 'kvm_fact_v1', 'preflight_v1', 'heartbeat_inventory_v1', 'device_register_v1', 'project_setup_v1', 'survey_v1', 'engine_session_v1', 'machine_login_v1', 'repo_token_refresh_v1', 'engine_lease_v1', 'survey_public_v1', 'twin_v1', 'platform_fact_v1', 'engine_carry_v1', 'gh_login_v1', 'app_backend_v1']))
     OR (SELECT count(*) <> count(DISTINCT c) FROM unnest(p_capabilities) c) THEN
    RAISE EXCEPTION 'runner_capabilities_record: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO public.runner_capabilities AS c (runner_id, account_id, capabilities)
  VALUES (raw::uuid, acct, p_capabilities)
  ON CONFLICT (runner_id) DO UPDATE SET capabilities = EXCLUDED.capabilities, reported_at = now();
END;
$$;
REVOKE ALL ON FUNCTION runner_capabilities_record(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runner_capabilities_record(text[]) TO app_user;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE 'REVOKE runner_capabilities_definer FROM CURRENT_USER';
  END IF;
END
$$;
