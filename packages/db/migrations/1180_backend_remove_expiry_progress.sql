-- FU-592 (FA-03c-3a follow-up): 1177's tombstone removal expired a waiting job by `expires_at` alone, so a job that was reporting progress was cut off at its signed expiry, unlike machine_job_expire
-- (1053), which lets a job that has reported run on until it is silent for 10 minutes or 3 hours past delivery. The same expiry rule now serves both removals ('removed' and 'aged'):
--   * never reported (last_seq IS NULL): expired once expires_at has passed;
--   * reported: expired only when delivered_at is 3 hours back or last_progress_at is 10 minutes back; until then it is still within its life and, as in 1177, is left in place.
-- Two functions are restated. In app_backend_tombstone_remove only the one UPDATE statement and the comment above it change; in app_backend_tombstones_due only the 'current job' test changes (1177 read `expires_at > now()`, which listed a still-reporting job past its signed
-- expiry as having no current job, so the worker signed a second stop or delete while the first kept running). Signature, SECURITY DEFINER, search_path, owner and grants are 1177's (CREATE OR REPLACE keeps the owner and the grants).

-- ---- ownership: the migration role holds the definer only to replace its function (1177's shape) ------------------------------------------------
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'app_backend_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on app_backend_definer; cannot replace its functions';
    END IF;
    GRANT app_backend_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;

-- Due: a tombstone with no current job. A current job is one of this generation that has not ended unsuperseded and is still within its life by 1053's rule (a job that keeps reporting is current past expires_at).
CREATE OR REPLACE FUNCTION app_backend_tombstones_due(p_account uuid, p_limit integer)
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
       AND NOT EXISTS (SELECT 1 FROM public.machine_jobs j WHERE j.account_id = b.account_id AND j.install_id = b.install_id AND j.state NOT IN ('superseded', 'expired')
                          AND NOT ((j.last_seq IS NULL AND j.expires_at <= now()) OR (j.last_seq IS NOT NULL AND (j.delivered_at <= now() - interval '3 hours' OR j.last_progress_at <= now() - interval '10 minutes')))
                          AND j.job #>> '{job,generation}' = b.generation::text)
     ORDER BY b.updated_at, b.install_id LIMIT p_limit;
END $$;

-- Removal: 'removed' once the assigned runner reported stopped after the tombstone was made (a report is stored only for the assigned runner, and the tombstone clears the one before it), 'aged' once the tombstone is older than
-- 30 days with no such report (the worker counts these), 'removed_failed_delete' for a delete whose job ended failed (the worker cannot read the jobs), NULL when neither holds or the row is not a tombstone. A delete tombstone also waits for its delete job to end (done or failed), so the data directory is removed first. Jobs past their expiry by 1053's rule (a job that keeps reporting is not cut off at expires_at) are marked expired first; then only ended jobs go with the tombstone, and one still within its life is left to expire.
CREATE OR REPLACE FUNCTION app_backend_tombstone_remove(p_account uuid, p_install uuid)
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
  UPDATE public.machine_jobs SET state = 'expired' WHERE account_id = p_account AND install_id = p_install AND state IN ('issued', 'delivered')
     AND ((last_seq IS NULL AND expires_at <= now()) OR (last_seq IS NOT NULL AND (delivered_at <= now() - interval '3 hours' OR last_progress_at <= now() - interval '10 minutes')));
  DELETE FROM public.machine_jobs WHERE account_id = p_account AND install_id = p_install AND state IN ('done', 'failed', 'superseded', 'expired');
  DELETE FROM public.app_backends WHERE account_id = p_account AND install_id = p_install;
  RETURN why;
END $$;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE app_backend_definer FROM CURRENT_USER;
  END IF;
END
$$;
