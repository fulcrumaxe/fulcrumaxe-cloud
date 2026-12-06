-- Forge workspace apps FA-03c-3a: an app's backend is stopped, then removed, when the app is uninstalled or deleted. Nothing offers backend jobs yet (no runner lists app_backend_v1), so this changes no live behaviour.
--
-- 1170 tied app_backends and machine_jobs to app_installs with a cascading foreign key, so removing an install silently removed its backend row and no stop was ever recorded. Both keys go. The install row still goes at once
-- (the bridge, the usercontent host and tickets read it on every call); the backend row stays as a TOMBSTONE: an app_backends row with no install, wanting stopped (uninstall) or deleted (delete), at a higher generation.
--
--   app_backends.origin             authored or marketplace, written when the tombstone is made (the app row may be gone by the time the signed job names it).
--   app_backend_tombstone(install, desired)   the one place a tombstone is made. Takes 1170's per-install lock, raises the generation by one, sets the wanted state, clears the report and its code, records the origin,
--                                   and does nothing when the install has no backend. EXECUTE: app_catalog_definer only, so app_uninstall and app_delete (restated here, one line each) call it and nobody else can.
--   app_backend_tombstones_due / app_backend_tombstone_issue / app_backend_tombstone_remove   the worker's three (platform_ops, in the session's account, never a person's or a runner's session). The first lists tombstones with
--                                   no current job; the second records the signed stop or delete for one (its own generation, kind and origin; bytes that disagree are job_mismatch; a waiting job is replaced); the third removes
--                                   a tombstone and its jobs once the assigned runner reported stopped after the tombstone was made, or after 30 days (counted by the worker).
--   A start that raced an uninstall needs no new check: it reads the install's scopes under the same lock, and they went with the install (scope_not_approved), so it writes nothing.
--
-- Numbered 1177 by the Team Lead. 1175 and 1176 are open and merge first; re-check against main right before merging.
-- Expand-only. Rollback: restore 1164's app_uninstall and app_delete, DROP the four functions and app_backends.origin, DELETE the tombstones (app_backends rows with no app_installs row, and their machine_jobs rows),
-- then re-add the two foreign keys ((account_id, install_id) REFERENCES app_installs (account_id, id) ON DELETE CASCADE on app_backends and on machine_jobs).

DO $$
DECLARE
  c record;
BEGIN
  FOR c IN SELECT conrelid::regclass::text AS t, conname FROM pg_constraint WHERE contype = 'f' AND confrelid = 'app_installs'::regclass AND conrelid IN ('app_backends'::regclass, 'machine_jobs'::regclass) LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', c.t, c.conname);
  END LOOP;
END
$$;
ALTER TABLE app_backends ADD COLUMN origin text CHECK (origin IN ('authored', 'marketplace'));
GRANT DELETE ON app_backends, machine_jobs TO app_backend_definer;

-- ---- ownership: the migration role holds both definers only to hand over and replace functions (1053's shape) ------------------------------------------------
DO $$
DECLARE
  r text;
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    FOREACH r IN ARRAY ARRAY['app_backend_definer', 'app_catalog_definer'] LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = r::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
        RAISE EXCEPTION 'current_user has no ADMIN option on %; cannot replace or hand over its functions', r;
      END IF;
      EXECUTE format('GRANT %I TO CURRENT_USER WITH INHERIT TRUE, SET TRUE', r);
    END LOOP;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO app_backend_definer;

-- The tombstone. Called inside app_uninstall and app_delete, before the install row goes, in the same transaction. The lock is 1170's own key, so a start that is mid-issue finishes first (and this then stops it) or waits for this.
CREATE FUNCTION app_backend_tombstone(p_install uuid, p_desired text)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  org text;
BEGIN
  IF acct IS NULL THEN RAISE EXCEPTION 'app_backend_tombstone: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  IF p_desired IS NULL OR p_desired NOT IN ('stopped', 'deleted') THEN RAISE EXCEPTION 'app_backend_tombstone: invalid argument' USING ERRCODE = 'invalid_parameter_value'; END IF;
  IF p_install IS NULL THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('app_backend:' || p_install::text, 0));
  SELECT CASE WHEN a.origin = 'authored' THEN 'authored' ELSE 'marketplace' END INTO org
    FROM public.app_installs i JOIN public.apps a ON a.id = i.app_id AND a.account_id = i.account_id WHERE i.id = p_install AND i.account_id = acct;
  IF org IS NULL THEN RETURN false; END IF;
  UPDATE public.app_backends b SET generation = b.generation + 1, desired = p_desired, reported_state = NULL, reported_at = NULL, origin = org, updated_at = now() WHERE b.install_id = p_install AND b.account_id = acct;
  RETURN FOUND;
END $$;

-- The worker's three. Each runs in a platform_ops session that names the account (as the session's account too: the row policies of 1170 hold it to that account), never a person's or a runner's session.
-- A tombstone is a backend row with no install row that wants stopped or deleted. A current job is one of this generation that has not ended unsuperseded and has not expired.
CREATE FUNCTION app_backend_tombstones_due(p_account uuid, p_limit integer)
RETURNS TABLE (o_install uuid, o_runner uuid, o_generation integer, o_kind text, o_origin text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF session_user <> 'platform_ops' OR p_account IS DISTINCT FROM NULLIF(current_setting('app.account_id', true), '')::uuid
     OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL OR NULLIF(current_setting('app.user_id', true), '') IS NOT NULL THEN
    RAISE EXCEPTION 'app_backend_tombstones_due: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN RAISE EXCEPTION 'app_backend_tombstones_due: invalid argument' USING ERRCODE = 'invalid_parameter_value'; END IF;
  RETURN QUERY
    SELECT b.install_id, b.runner_id, b.generation, CASE b.desired WHEN 'stopped' THEN 'app_backend_stop' ELSE 'app_backend_delete' END, b.origin
      FROM public.app_backends b
     WHERE b.account_id = p_account AND b.desired IN ('stopped', 'deleted') AND b.origin IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM public.app_installs i WHERE i.id = b.install_id)
       AND NOT EXISTS (SELECT 1 FROM public.machine_jobs j WHERE j.account_id = b.account_id AND j.install_id = b.install_id AND j.state NOT IN ('superseded', 'expired') AND j.expires_at > now()
                          AND j.job #>> '{job,generation}' = b.generation::text)
     ORDER BY b.updated_at, b.install_id LIMIT p_limit;
END $$;

CREATE FUNCTION app_backend_tombstone_issue(p_account uuid, p_job uuid, p_install uuid, p_signed jsonb, p_issued_at timestamptz, p_expires_at timestamptz)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  b record;
  j jsonb := p_signed -> 'job';
BEGIN
  IF session_user <> 'platform_ops' OR p_account IS DISTINCT FROM NULLIF(current_setting('app.account_id', true), '')::uuid
     OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL OR NULLIF(current_setting('app.user_id', true), '') IS NOT NULL THEN
    RAISE EXCEPTION 'app_backend_tombstone_issue: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('app_backend:' || p_install::text, 0));
  SELECT x.runner_id, x.generation, x.origin, CASE x.desired WHEN 'stopped' THEN 'app_backend_stop' ELSE 'app_backend_delete' END AS kind INTO b
    FROM public.app_backends x
   WHERE x.install_id = p_install AND x.account_id = p_account AND x.desired IN ('stopped', 'deleted') AND x.origin IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.app_installs i WHERE i.id = x.install_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'no_tombstone'; END IF;
  IF j ->> 'install_id' IS DISTINCT FROM p_install::text OR j ->> 'runner_id' IS DISTINCT FROM b.runner_id::text OR j ->> 'generation' IS DISTINCT FROM b.generation::text OR j ->> 'origin' IS DISTINCT FROM b.origin
     OR j ->> 'kind' IS DISTINCT FROM b.kind OR j ->> 'job_id' IS DISTINCT FROM p_job::text THEN
    RAISE EXCEPTION 'job_mismatch';
  END IF;
  UPDATE public.machine_jobs SET state = 'superseded' WHERE account_id = p_account AND install_id = p_install AND state = 'issued';
  INSERT INTO public.machine_jobs (id, account_id, runner_id, install_id, kind, job, issued_at, expires_at) VALUES (p_job, p_account, b.runner_id, p_install, b.kind, p_signed, p_issued_at, p_expires_at);
END $$;

-- Removal: 'removed' once the assigned runner reported stopped after the tombstone was made (a report is stored only for the assigned runner, and the tombstone clears the one before it), 'aged' once the tombstone is older than
-- 30 days with no such report (the worker counts these), 'removed_failed_delete' for a delete whose job ended failed (the worker cannot read the jobs), NULL when neither holds or the row is not a tombstone. A delete tombstone also waits for its delete job to end (done or failed), so the data directory is removed first. Jobs past their expiry are marked expired first; then only ended jobs go with the tombstone, and one still within its life is left to expire.
CREATE FUNCTION app_backend_tombstone_remove(p_account uuid, p_install uuid)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  b record;
  why text;
  d_done boolean;
  d_failed boolean;
BEGIN
  IF session_user <> 'platform_ops' OR p_account IS DISTINCT FROM NULLIF(current_setting('app.account_id', true), '')::uuid
     OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL OR NULLIF(current_setting('app.user_id', true), '') IS NOT NULL THEN
    RAISE EXCEPTION 'app_backend_tombstone_remove: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('app_backend:' || p_install::text, 0));
  SELECT x.desired, x.generation, x.reported_state, x.reported_at, x.updated_at INTO b FROM public.app_backends x
   WHERE x.install_id = p_install AND x.account_id = p_account AND x.desired IN ('stopped', 'deleted') AND x.origin IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.app_installs i WHERE i.id = x.install_id);
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT COALESCE(bool_or(j.state = 'done'), false), COALESCE(bool_or(j.state = 'failed'), false) INTO d_done, d_failed FROM public.machine_jobs j
   WHERE j.account_id = p_account AND j.install_id = p_install AND j.kind = 'app_backend_delete' AND j.job #>> '{job,generation}' = b.generation::text;
  why := CASE WHEN b.reported_state = 'stopped' AND b.reported_at >= b.updated_at AND (b.desired = 'stopped' OR d_done OR d_failed) THEN CASE WHEN b.desired = 'deleted' AND NOT d_done THEN 'removed_failed_delete' ELSE 'removed' END
              WHEN b.updated_at < now() - interval '30 days' THEN 'aged' END;
  IF why IS NULL THEN RETURN NULL; END IF;
  UPDATE public.machine_jobs SET state = 'expired' WHERE account_id = p_account AND install_id = p_install AND state IN ('issued', 'delivered') AND expires_at <= now();
  DELETE FROM public.machine_jobs WHERE account_id = p_account AND install_id = p_install AND state IN ('done', 'failed', 'superseded', 'expired');
  DELETE FROM public.app_backends WHERE account_id = p_account AND install_id = p_install;
  RETURN why;
END $$;

-- 1164's uninstall and delete, restated with the tombstone call before the install row goes. Everything else, the refusals and the audit rows included, is as it was.
CREATE OR REPLACE FUNCTION app_uninstall(p_app uuid, p_user uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  nm text;
BEGIN
  IF acct IS NULL THEN RAISE EXCEPTION 'app_uninstall: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  SELECT a.name INTO nm FROM public.apps a WHERE a.id = p_app AND a.account_id = acct FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'app_not_found'; END IF;
  PERFORM public.app_backend_tombstone((SELECT i.id FROM public.app_installs i WHERE i.app_id = p_app), 'stopped');
  DELETE FROM public.app_installs WHERE app_id = p_app;
  IF NOT FOUND THEN RAISE EXCEPTION 'app_not_installed'; END IF;
  INSERT INTO public.app_audit (account_id, app_id, app_name, action, actor) VALUES (acct, p_app, nm, 'uninstalled', p_user);
END $$;

CREATE OR REPLACE FUNCTION app_delete(p_app uuid, p_user uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  nm text;
BEGIN
  IF acct IS NULL THEN RAISE EXCEPTION 'app_delete: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  SELECT a.name INTO nm FROM public.apps a WHERE a.id = p_app AND a.account_id = acct FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'app_not_found'; END IF;
  PERFORM public.app_backend_tombstone((SELECT i.id FROM public.app_installs i WHERE i.app_id = p_app), 'deleted');
  DELETE FROM public.app_installs WHERE app_id = p_app;
  PERFORM public.app_version_drop(v.id) FROM public.app_versions v WHERE v.app_id = p_app;
  DELETE FROM public.apps WHERE id = p_app;
  INSERT INTO public.app_audit (account_id, app_id, app_name, action, actor) VALUES (acct, p_app, nm, 'app_deleted', p_user);
END $$;

REVOKE ALL ON FUNCTION app_backend_tombstone(uuid, text), app_backend_tombstones_due(uuid, integer), app_backend_tombstone_issue(uuid, uuid, uuid, jsonb, timestamptz, timestamptz), app_backend_tombstone_remove(uuid, uuid) FROM PUBLIC;
ALTER FUNCTION app_backend_tombstone(uuid, text) OWNER TO app_backend_definer;
ALTER FUNCTION app_backend_tombstones_due(uuid, integer) OWNER TO app_backend_definer;
ALTER FUNCTION app_backend_tombstone_issue(uuid, uuid, uuid, jsonb, timestamptz, timestamptz) OWNER TO app_backend_definer;
ALTER FUNCTION app_backend_tombstone_remove(uuid, uuid) OWNER TO app_backend_definer;
GRANT EXECUTE ON FUNCTION app_backend_tombstone(uuid, text) TO app_catalog_definer;
GRANT EXECUTE ON FUNCTION app_backend_tombstones_due(uuid, integer), app_backend_tombstone_issue(uuid, uuid, uuid, jsonb, timestamptz, timestamptz), app_backend_tombstone_remove(uuid, uuid) TO platform_ops;
REVOKE CREATE ON SCHEMA public FROM app_backend_definer;
DO $$
DECLARE
  r text;
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    FOREACH r IN ARRAY ARRAY['app_backend_definer', 'app_catalog_definer'] LOOP
      EXECUTE format('REVOKE %I FROM CURRENT_USER', r);
    END LOOP;
  END IF;
END
$$;
