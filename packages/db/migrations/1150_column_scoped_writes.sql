-- PH-4.10ah (security sweep PH-4.4 F1 and F3): the writes `app_user` holds on six tables narrow to the columns the app writes.
--   Table-level INSERT and UPDATE grants cover every column added later. That let a member session insert a machine_park_jobs row that names a live unpark token and an address of its choosing (which
--   runner_provisioning_token_bound_ip then returned), and let it reset the 1148 manual-retry counters or insert a project_drafts row that skips the 1147 public-text marker.
--   1. machine_park_jobs: INSERT names six columns (account_id, server_id, direction, step, prior_status, created_by), the ones the park and unpark starts write. A BEFORE INSERT trigger refuses, for app_user, a row that
--      arrives in any state other than a fresh job. A RESTRICTIVE policy needs an owner or admin of the account outside any runner session for an insert, and for an update the same or the person who started the job (the park and unpark workflows run every step as the starter, who may be demoted mid-job; the job must still close; the token and address columns stay outside the UPDATE grant; the sealed link-code columns keep 1136's grant, which nothing in the app writes) (1070's machine_login_requests shape).
--      A unique partial index makes one token name at most one job, so the address bound to a token has one source.
--   2. machine_snapshots: INSERT names five columns; the same RESTRICTIVE policy, widened to the person who started a still-open park job for that server (an insert must also carry that job's park_id; an update, which pruning uses on older snapshots, need not). machine_orphan_snapshots: INSERT names four columns, and a RESTRICTIVE policy refuses a runner session. The orphan sweep runs as the person
--      who made the provider credential, who may no longer be an admin, so it is not tied to the member role.
--   3. project_setups and project_drafts: INSERT and UPDATE name the columns the app writes. manual_retry_* , finish_*, install_pr, install_pr_closed_*, team_log_issue, start_pending, survey_* and
--      from_public are left out; definers keep their own column grants. A BEFORE INSERT OR UPDATE OF setup_id trigger on project_drafts owns from_public: it is true when the draft's repo is either side of a twin, or the draft is a survey
--      draft of a setup whose public survey was consented (the 1147 backfill's rule), and an inserter's value is only ever kept when it is true.
-- Depends on nothing in 1149 (that file restates audit_write only).
-- Rollback: restore the table-level grants (GRANT INSERT ON machine_park_jobs, machine_snapshots, machine_orphan_snapshots, project_drafts, project_setups TO app_user; GRANT UPDATE ON project_drafts, project_setups TO app_user),
--   drop the three policies, the two triggers and their functions, and the unique index.

-- ---- machine_park_jobs, machine_snapshots, machine_orphan_snapshots ---------------------------------------------------------------------------------------

REVOKE INSERT ON machine_park_jobs, machine_snapshots, machine_orphan_snapshots FROM app_user;
GRANT INSERT (account_id, server_id, direction, step, prior_status, created_by) ON machine_park_jobs TO app_user;
GRANT INSERT (account_id, server_id, park_id, provider_image_id, size_bytes) ON machine_snapshots TO app_user;
GRANT INSERT (account_id, credential_id, provider_image_id, labels) ON machine_orphan_snapshots TO app_user;

CREATE UNIQUE INDEX machine_park_jobs_unpark_token_once ON machine_park_jobs (unpark_token_id) WHERE unpark_token_id IS NOT NULL;

CREATE FUNCTION public.machine_park_jobs_fresh_insert() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $f$
BEGIN
  IF current_user = 'app_user' AND (
       NEW.new_provider_server_id IS NOT NULL OR NEW.new_server_ipv4 IS NOT NULL OR NEW.unpark_token_id IS NOT NULL
    OR NEW.link_code_ciphertext IS NOT NULL OR NEW.link_code_nonce IS NOT NULL OR NEW.snapshot_image_id IS NOT NULL OR NEW.snapshot_size_bytes IS NOT NULL
    OR NEW.outcome IS NOT NULL OR NEW.finished_at IS NOT NULL OR NEW.failed_step IS NOT NULL OR NEW.failure_code IS NOT NULL OR NEW.substep IS NOT NULL
    OR NEW.cancel_requested_at IS NOT NULL OR NEW.attempt <> 1 OR cardinality(NEW.halted_repos) <> 0
    OR NEW.step NOT IN ('pausing', 'creating')) THEN
    RAISE EXCEPTION 'machine_park_jobs: a job starts fresh' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$f$;
REVOKE ALL ON FUNCTION public.machine_park_jobs_fresh_insert() FROM PUBLIC;
CREATE TRIGGER machine_park_jobs_fresh_insert BEFORE INSERT ON machine_park_jobs
  FOR EACH ROW EXECUTE FUNCTION public.machine_park_jobs_fresh_insert();

CREATE POLICY owner_admin_insert ON machine_park_jobs AS RESTRICTIVE FOR INSERT TO app_user
  WITH CHECK (
    NULLIF(current_setting('app.runner_id', true), '') IS NULL
    AND EXISTS (SELECT 1 FROM account_members m WHERE m.account_id = machine_park_jobs.account_id AND m.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND m.role IN ('owner', 'admin'))
    AND created_by = NULLIF(current_setting('app.user_id', true), '')::uuid
  );
CREATE POLICY owner_admin_update ON machine_park_jobs AS RESTRICTIVE FOR UPDATE TO app_user
  USING (
    NULLIF(current_setting('app.runner_id', true), '') IS NULL
    AND (
      created_by = NULLIF(current_setting('app.user_id', true), '')::uuid
      OR EXISTS (SELECT 1 FROM account_members m WHERE m.account_id = machine_park_jobs.account_id AND m.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND m.role IN ('owner', 'admin'))
    )
  );
CREATE POLICY owner_admin_insert ON machine_snapshots AS RESTRICTIVE FOR INSERT TO app_user
  WITH CHECK (
    NULLIF(current_setting('app.runner_id', true), '') IS NULL
    AND (
      EXISTS (SELECT 1 FROM account_members m WHERE m.account_id = machine_snapshots.account_id AND m.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND m.role IN ('owner', 'admin'))
      OR EXISTS (SELECT 1 FROM machine_park_jobs j WHERE j.account_id = machine_snapshots.account_id AND j.server_id = machine_snapshots.server_id AND j.park_id = machine_snapshots.park_id AND j.direction = 'park' AND j.finished_at IS NULL AND j.created_by = NULLIF(current_setting('app.user_id', true), '')::uuid)
    )
  );
CREATE POLICY owner_admin_update ON machine_snapshots AS RESTRICTIVE FOR UPDATE TO app_user
  USING (
    NULLIF(current_setting('app.runner_id', true), '') IS NULL
    AND (
      EXISTS (SELECT 1 FROM account_members m WHERE m.account_id = machine_snapshots.account_id AND m.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND m.role IN ('owner', 'admin'))
      OR EXISTS (SELECT 1 FROM machine_park_jobs j WHERE j.account_id = machine_snapshots.account_id AND j.server_id = machine_snapshots.server_id AND j.direction = 'park' AND j.finished_at IS NULL AND j.created_by = NULLIF(current_setting('app.user_id', true), '')::uuid)
    )
  );
CREATE POLICY no_runner_write ON machine_orphan_snapshots AS RESTRICTIVE FOR ALL TO app_user
  USING (NULLIF(current_setting('app.runner_id', true), '') IS NULL)
  WITH CHECK (NULLIF(current_setting('app.runner_id', true), '') IS NULL);

-- ---- project_setups -----------------------------------------------------------------------------------------------------------------------------------

REVOKE INSERT, UPDATE ON project_setups FROM app_user;
GRANT INSERT (account_id, repo_id, kind, phase, created_by) ON project_setups TO app_user;
GRANT UPDATE (runner_id, phase, sub_step, state, failure_code, failure_reason, failure_at, engine_version, attempt, install_head_sha, install_pr_claim_at, install_pr_claim_sha,
              plan_setup, install_merge_recorded_at, updated_at) ON project_setups TO app_user;

-- ---- project_drafts -----------------------------------------------------------------------------------------------------------------------------------

REVOKE INSERT, UPDATE ON project_drafts FROM app_user;
GRANT INSERT (account_id, repo_id, setup_id, source, prd_md, roadmap, version) ON project_drafts TO app_user;
GRANT UPDATE (setup_id, prd_md, roadmap, version, status, approved_by, approved_at, final_at) ON project_drafts TO app_user;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'project_drafts_owner'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on project_drafts_owner; cannot create project_drafts_from_public_derive';
    END IF;
    GRANT project_drafts_owner TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
  GRANT CREATE ON SCHEMA public TO project_drafts_owner;
END
$$;

-- The marker follows the draft's origin, not the inserter's word. It reads what project_drafts_owner already reads (1103: the twin rows, 1147: the consent audit rows), in the session's account.
CREATE FUNCTION public.project_drafts_from_public_derive() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $f$
BEGIN
  NEW.from_public := NEW.from_public
    OR EXISTS (SELECT 1 FROM public.repo_twins t WHERE t.account_id = NEW.account_id AND (t.public_repo_id = NEW.repo_id OR t.private_repo_id = NEW.repo_id))
    OR (NEW.source = 'survey' AND NEW.setup_id IS NOT NULL
        AND EXISTS (SELECT 1 FROM public.audit_log a WHERE a.account_id = NEW.account_id AND a.action = 'project.public_survey_consented' AND a.payload->>'setup_id' = NEW.setup_id::text));
  RETURN NEW;
END;
$f$;
REVOKE ALL ON FUNCTION public.project_drafts_from_public_derive() FROM PUBLIC;
ALTER FUNCTION public.project_drafts_from_public_derive() OWNER TO project_drafts_owner;
GRANT EXECUTE ON FUNCTION public.project_drafts_from_public_derive() TO app_user;
CREATE TRIGGER project_drafts_from_public_derive BEFORE INSERT OR UPDATE OF setup_id ON project_drafts
  FOR EACH ROW EXECUTE FUNCTION public.project_drafts_from_public_derive();

DO $$
BEGIN
  EXECUTE 'REVOKE CREATE ON SCHEMA public FROM project_drafts_owner';
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE 'REVOKE project_drafts_owner FROM CURRENT_USER';
  END IF;
END
$$;
