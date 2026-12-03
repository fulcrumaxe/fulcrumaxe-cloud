-- PH-4.10al (FU-415, FU-417): five more definer or table writes are tied to the session's own account. Numbered 1152 by the Team Lead; it follows 1151.
--   Nothing here replaces a function: each change is a RESTRICTIVE policy, a trigger or a column grant, so none of 1151's objects is restated.
--   1. repo_github_identity (FU-415). repo_identity_definer's one policy (1121) is FOR ALL USING (true) WITH CHECK (true). Its only function, repo_github_identity_set, filters by the session account in its own
--      body, but the policy let any statement the role runs read or write any account's row. A RESTRICTIVE policy now ANDs `account_id = app.account_id` on every command. A session with no account sees nothing.
--      setup_install_pr_closed (1151 F5) is NOT changed here, and that was checked, not assumed: the webhook runs it on the same app_user pool and the same withTenant helper as every other tenant job, and what
--      reaches the database is "app.account_id set, no app.user_id, no app.runner_id" for all of them. A narrower caller test needs a database login of its own for the webhook (a deploy change), or a session flag
--      that application code sets (which proves no more than app.account_id does). What stops a forged call is what 1151 already holds: no person or runner session, a head ref the setup's own delivered job named, and
--      the pull request number the setup recorded, all inside the session's account.
--   2. runner_device_codes (FU-417). onboarding_ops had USING (true) WITH CHECK (true) for UPDATE next to the select policy `true`. Its callers split in two: the approve, deny and link-record definers run in a person's
--      session (app.account_id set) and the signed poll runs with none (the machine has no account yet). So:
--        a. a RESTRICTIVE UPDATE policy: with an account in the session, the row must be unbound or that account's, and stay that account's after the write. With none, the poll's own row is any row (its key is the device
--           hash it selected by), which is why the next control is needed;
--        b. a BEFORE UPDATE trigger, live only for onboarding_ops (its functions are all SECURITY DEFINER): the account binding may only go from NULL to the session's account, `approved_by` may only be set to the session's
--           person, and a session with no account (the poll) cannot change account_id, approved_by, approved_at or runner_id at all.
--      The wide form is kept for the poll's row choice and documented here: a signed poll has no account to be tied to.
--   3. managed_servers.kept_by. app_user held a table-wide INSERT, so a member could insert a row already marked kept by any user id (and by a user who never kept it). The two real inserts (the create and the orphan sweep) name
--      no kept_* column, so INSERT becomes a column list that leaves kept_at and kept_by out; keepOrphan is an UPDATE. A BEFORE UPDATE OF kept_by trigger, live for app_user, makes a new non-null kept_by equal the session
--      user (1074's UPDATE grant on the column is unchanged; clearing it to NULL is allowed, as lifecycle does).
--   4. decision_asks, receipt_writer UPDATE. The sweep policy of 0826 (open or overdue to withdrawn) has no account predicate and ORs with 0797's tenant arm, so any receipt_writer function running with an account in the
--      session could also move another account's asks. The one caller that needs the cross-account reach is decision_ask_withdraw, the worker tick, which runs with no account in the session; every other receipt_writer
--      function that updates this table names app.account_id and raises without it. A RESTRICTIVE UPDATE policy: no account in the session is unrestricted (the sweep, kept wide and documented), an account in the session
--      pins the row to it.
--   5. run_action_requests, platform_ops INSERT. 0860's system-resume arm checks only the row's own account (account_is_active(account_id)). Its one caller, resume_decision_reconcile, runs with no account in the session (the
--      worker tick); the session arm of 0658 is already tied to the session account. A RESTRICTIVE INSERT policy: no account in the session is the reconcile (kept wide, documented), an account in the session pins the row to it.
-- Rollback: DROP POLICY repo_identity_definer_account_fence ON repo_github_identity; DROP POLICY onboarding_ops_device_account_fence ON runner_device_codes; DROP TRIGGER device_code_account_binding ON runner_device_codes;
--   DROP FUNCTION device_code_account_binding(); DROP TRIGGER managed_servers_kept_by_session ON managed_servers; DROP FUNCTION managed_servers_kept_by_session(); GRANT INSERT ON managed_servers TO app_user;
--   DROP POLICY receipt_writer_account_fence ON decision_asks; DROP POLICY platform_ops_system_resume_account_fence ON run_action_requests.

-- ---- 1. repo_github_identity -----------------------------------------------------------------------------------------------------------------------------

CREATE POLICY repo_identity_definer_account_fence ON repo_github_identity AS RESTRICTIVE FOR ALL TO repo_identity_definer
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid)
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

-- ---- 2. runner_device_codes ------------------------------------------------------------------------------------------------------------------------------

CREATE POLICY onboarding_ops_device_account_fence ON runner_device_codes AS RESTRICTIVE FOR UPDATE TO onboarding_ops
  USING (NULLIF(current_setting('app.account_id', true), '') IS NULL
         OR account_id IS NULL OR account_id = NULLIF(current_setting('app.account_id', true), '')::uuid)
  WITH CHECK (NULLIF(current_setting('app.account_id', true), '') IS NULL
              OR account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

CREATE FUNCTION device_code_account_binding() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $f$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  usr  uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
BEGIN
  IF current_user <> 'onboarding_ops' THEN
    RETURN NEW;
  END IF;
  IF NEW.account_id IS DISTINCT FROM OLD.account_id AND NOT (OLD.account_id IS NULL AND acct IS NOT NULL AND NEW.account_id = acct) THEN
    RAISE EXCEPTION 'runner_device_codes: a code is bound only from no account to the session account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.approved_by IS DISTINCT FROM OLD.approved_by AND (usr IS NULL OR NEW.approved_by IS DISTINCT FROM usr) THEN
    RAISE EXCEPTION 'runner_device_codes: a code is approved by the session user only' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF acct IS NULL AND (NEW.approved_at IS DISTINCT FROM OLD.approved_at OR NEW.runner_id IS DISTINCT FROM OLD.runner_id) THEN
    RAISE EXCEPTION 'runner_device_codes: a session with no account cannot record an approval' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$f$;
REVOKE ALL ON FUNCTION device_code_account_binding() FROM PUBLIC;
CREATE TRIGGER device_code_account_binding BEFORE UPDATE ON runner_device_codes
  FOR EACH ROW EXECUTE FUNCTION device_code_account_binding();

-- ---- 3. managed_servers.kept_by --------------------------------------------------------------------------------------------------------------------------

REVOKE INSERT ON managed_servers FROM app_user;
GRANT INSERT (id, account_id, kind, credential_id, provider_server_id, name, server_type, location, public_ipv4, status, price_hourly_gross, price_monthly_gross,
              ipv4_monthly_gross, ipv4_hourly_gross, currency, provisioning_token_id, created_by, idempotency_key, provider_ssh_key_id)
  ON managed_servers TO app_user;

CREATE FUNCTION managed_servers_kept_by_session() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $f$
BEGIN
  IF current_user = 'app_user' AND NEW.kept_by IS NOT NULL AND NEW.kept_by IS DISTINCT FROM OLD.kept_by
     AND NEW.kept_by IS DISTINCT FROM NULLIF(current_setting('app.user_id', true), '')::uuid THEN
    RAISE EXCEPTION 'managed_servers: kept_by is the session user' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$f$;
REVOKE ALL ON FUNCTION managed_servers_kept_by_session() FROM PUBLIC;
CREATE TRIGGER managed_servers_kept_by_session BEFORE UPDATE OF kept_by ON managed_servers
  FOR EACH ROW EXECUTE FUNCTION managed_servers_kept_by_session();

-- ---- 4. decision_asks ------------------------------------------------------------------------------------------------------------------------------------

CREATE POLICY receipt_writer_account_fence ON decision_asks AS RESTRICTIVE FOR UPDATE TO receipt_writer
  USING (NULLIF(current_setting('app.account_id', true), '') IS NULL OR account_id = NULLIF(current_setting('app.account_id', true), '')::uuid)
  WITH CHECK (NULLIF(current_setting('app.account_id', true), '') IS NULL OR account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

-- ---- 5. run_action_requests ------------------------------------------------------------------------------------------------------------------------------

CREATE POLICY platform_ops_system_resume_account_fence ON run_action_requests AS RESTRICTIVE FOR INSERT TO platform_ops
  WITH CHECK (NULLIF(current_setting('app.account_id', true), '') IS NULL OR account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
