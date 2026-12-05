-- D#845 TR-1: a private twin can run in two-repo mode (the twin holds the planning side; code, CI and merges stay on the public repo).
--
--   1. repo_twins.mode                 'publish' (default, today's flow) or 'two_repo'. Behind TWO_REPO_ENABLED in the app, which is off.
--      repo_twins.public_default_branch the public repo's default branch as the last two-repo check read it (re-read every check; never trusted from here).
--   2. twin_two_repo_checks            the check's cache, one row per twin: the result (closed code or ok), when it was taken, and a due mark. Fresh means taken within an hour and not marked due.
--   3. twin_two_repo_mark_due          the repository_ruleset / repository / installation_repositories webhooks' mark, by the GitHub repo id; marks only twins already in two_repo mode.
--   4. twin_two_repo_check_record      stores one result (an owner or admin, or the session with no person: the hourly backstop) and the default branch it read.
--   5. twin_mode_set                   an owner or admin changes the mode. To two_repo it needs a STORED, fresh, passing check and the person's Q5 statement (all three attestations true), and writes one audit row
--                                      'twin.mode_changed' that carries the statement. The database refuses a stale or failed check itself, whatever the caller says.
--   6. repo_twins_owner_audit is restated: 1153's list plus 'twin.mode_changed'.
--
-- Depends on 1097 (repo_twins and its owner role) and 1153 (the audit policy it restates), so it is held back with them. Numbered 1167 by the Team Lead.
-- Rollback: DROP FUNCTION twin_mode_set(uuid, text, jsonb), twin_two_repo_check_record(uuid, jsonb, text), twin_two_repo_mark_due(bigint); DROP TABLE twin_two_repo_checks; restore 1153's audit policy; DROP COLUMN mode, public_default_branch.

ALTER TABLE repo_twins
  ADD COLUMN mode text NOT NULL DEFAULT 'publish' CONSTRAINT repo_twins_mode_check CHECK (mode IN ('publish', 'two_repo')),
  ADD COLUMN public_default_branch text CONSTRAINT repo_twins_public_default_branch_check CHECK (public_default_branch IS NULL OR (length(public_default_branch) BETWEEN 1 AND 255 AND public_default_branch !~ '[\x00-\x20\x7f~^:?*\[\\]'));
GRANT UPDATE (mode, public_default_branch) ON repo_twins TO repo_twins_owner;

CREATE TABLE twin_two_repo_checks (
  twin_id    uuid PRIMARY KEY,
  account_id uuid NOT NULL,
  result     jsonb CONSTRAINT twin_two_repo_checks_result_check CHECK (result IS NULL OR (jsonb_typeof(result) = 'object' AND octet_length(result::text) <= 1024)),
  checked_at timestamptz,
  due        boolean NOT NULL DEFAULT false,
  FOREIGN KEY (account_id, twin_id) REFERENCES repo_twins (account_id, id) ON DELETE CASCADE
);
ALTER TABLE twin_two_repo_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE twin_two_repo_checks FORCE ROW LEVEL SECURITY;
REVOKE ALL ON twin_two_repo_checks FROM PUBLIC;
GRANT SELECT ON twin_two_repo_checks TO app_user;
CREATE POLICY tenant_isolation_select ON twin_two_repo_checks FOR SELECT TO app_user
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid)));
GRANT SELECT ON twin_two_repo_checks TO repo_twins_owner;
GRANT INSERT (twin_id, account_id, result, checked_at, due) ON twin_two_repo_checks TO repo_twins_owner;
GRANT UPDATE (result, checked_at, due) ON twin_two_repo_checks TO repo_twins_owner;
CREATE POLICY repo_twins_owner_use ON twin_two_repo_checks FOR ALL TO repo_twins_owner
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid) WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

DROP POLICY repo_twins_owner_audit ON audit_log;
CREATE POLICY repo_twins_owner_audit ON audit_log FOR INSERT TO repo_twins_owner
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
              AND action IN ('twin.created', 'twin.paused', 'twin.resumed', 'twin.removed', 'twin.connected', 'twin.paths_changed', 'twin.install_paths_added', 'twin.refused', 'twin.merged', 'twin.issue_brought', 'twin.rules_approved', 'twin.mode_changed'));

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'repo_twins_owner'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on repo_twins_owner; cannot ALTER FUNCTION ... OWNER TO repo_twins_owner';
    END IF;
    GRANT repo_twins_owner TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO repo_twins_owner;

-- The webhook's mark. Returns how many twins (already in two_repo mode, in the session's account) had the repository on either side. Never touches a twin that is not in two_repo mode.
CREATE FUNCTION twin_two_repo_mark_due(p_gh_repo_id bigint) RETURNS TABLE (o_count integer)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  usr  uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
  n    integer;
BEGIN
  IF session_user = 'platform_ops' OR acct IS NULL OR NOT public.account_is_active(acct) OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL
     OR (usr IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = usr AND m.role IN ('owner', 'admin'))) THEN
    RAISE EXCEPTION 'twin_two_repo_mark_due: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_gh_repo_id IS NULL OR p_gh_repo_id < 1 THEN
    RAISE EXCEPTION 'twin_two_repo_mark_due: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO public.twin_two_repo_checks (twin_id, account_id, due)
  SELECT t.id, acct, true FROM public.repo_twins t
   WHERE t.account_id = acct AND t.mode = 'two_repo' AND t.state <> 'removed'
     AND EXISTS (SELECT 1 FROM public.repos r WHERE r.account_id = acct AND r.id IN (t.public_repo_id, t.private_repo_id) AND r.gh_repo_id = p_gh_repo_id)
  ON CONFLICT (twin_id) DO UPDATE SET due = true WHERE public.twin_two_repo_checks.account_id = acct;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN QUERY SELECT n;
END;
$$;

-- Stores one check result. p_result is {"ok": true} or {"ok": false, "code": <closed code>}; the codes are closed here too, so a caller cannot store a word the app does not know.
-- o_result: ok | not_found | bad_state (a removed twin).
CREATE FUNCTION twin_two_repo_check_record(p_twin uuid, p_result jsonb, p_branch text) RETURNS TABLE (o_result text)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  usr  uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
  v    public.repo_twins%ROWTYPE;
BEGIN
  IF session_user = 'platform_ops' OR acct IS NULL OR NOT public.account_is_active(acct) OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL
     OR (usr IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = usr AND m.role IN ('owner', 'admin'))) THEN
    RAISE EXCEPTION 'twin_two_repo_check_record: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_twin IS NULL OR p_result IS NULL OR jsonb_typeof(p_result) <> 'object' OR (p_result - 'ok' - 'code') <> '{}'::jsonb OR jsonb_typeof(p_result -> 'ok') IS DISTINCT FROM 'boolean'
     OR ((p_result ->> 'ok')::boolean AND p_result ? 'code')
     OR (NOT (p_result ->> 'ok')::boolean AND COALESCE(p_result ->> 'code', '') NOT IN ('app_not_on_public_repo', 'not_same_installation', 'public_repo_not_public', 'twin_repo_not_private', 'twin_actions_enabled',
          'actions_settings_unreadable', 'workflow_token_not_read_only', 'actions_can_approve_prs', 'self_hosted_runners', 'no_protected_default_branch', 'default_branch_unreadable', 'github_unavailable'))
     OR (p_branch IS NOT NULL AND (length(p_branch) NOT BETWEEN 1 AND 255 OR p_branch ~ '[\x00-\x20\x7f~^:?*\[\\]')) THEN
    RAISE EXCEPTION 'twin_two_repo_check_record: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO v FROM public.repo_twins t WHERE t.id = p_twin AND t.account_id = acct FOR UPDATE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'not_found'; RETURN; END IF;
  IF v.state = 'removed' THEN RETURN QUERY SELECT 'bad_state'; RETURN; END IF;
  INSERT INTO public.twin_two_repo_checks (twin_id, account_id, result, checked_at, due) VALUES (v.id, acct, p_result, now(), false)
  ON CONFLICT (twin_id) DO UPDATE SET result = EXCLUDED.result, checked_at = EXCLUDED.checked_at, due = false WHERE public.twin_two_repo_checks.account_id = acct;
  IF p_branch IS NOT NULL THEN
    UPDATE public.repo_twins SET public_default_branch = p_branch, updated_at = now() WHERE id = v.id AND account_id = acct;
  END IF;
  RETURN QUERY SELECT 'ok';
END;
$$;

-- Changes the mode. p_q5 is the person's statement: {"version": "q5-1", "no_actions_secrets_reachable": true, "secrets_in_default_branch_environments": true, "no_self_hosted_runners": true}, kept whole on the audit row.
-- o_result: ok | unchanged | not_found | bad_state (removed, or no private repo) | q5_required | check_missing | check_failed | check_stale (older than an hour, or marked due).
CREATE FUNCTION twin_mode_set(p_twin uuid, p_mode text, p_q5 jsonb) RETURNS TABLE (o_result text, o_code text)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  usr  uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
  v    public.repo_twins%ROWTYPE;
  c    public.twin_two_repo_checks%ROWTYPE;
BEGIN
  IF acct IS NULL OR usr IS NULL OR NOT EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = acct AND a.deleted_at IS NULL) OR NOT public.account_is_active(acct)
     OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL
     OR NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = usr AND m.role IN ('owner', 'admin')) THEN
    RAISE EXCEPTION 'twin_mode_set: caller is not an owner or admin of an active account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_twin IS NULL OR p_mode IS NULL OR p_mode NOT IN ('publish', 'two_repo') OR (p_q5 IS NOT NULL AND (jsonb_typeof(p_q5) <> 'object' OR octet_length(p_q5::text) > 512)) THEN
    RAISE EXCEPTION 'twin_mode_set: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO v FROM public.repo_twins t WHERE t.id = p_twin AND t.account_id = acct FOR UPDATE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'not_found', NULL::text; RETURN; END IF;
  IF v.state = 'removed' OR v.private_repo_id IS NULL THEN RETURN QUERY SELECT 'bad_state', NULL::text; RETURN; END IF;
  IF v.mode = p_mode THEN RETURN QUERY SELECT 'unchanged', NULL::text; RETURN; END IF;
  IF p_mode = 'two_repo' THEN
    IF p_q5 IS NULL OR p_q5 ->> 'version' IS DISTINCT FROM 'q5-1' OR (p_q5 - 'version') <> jsonb_build_object('no_actions_secrets_reachable', true, 'secrets_in_default_branch_environments', true, 'no_self_hosted_runners', true) THEN
      RETURN QUERY SELECT 'q5_required', NULL::text; RETURN;
    END IF;
    SELECT * INTO c FROM public.twin_two_repo_checks k WHERE k.twin_id = v.id AND k.account_id = acct;
    IF NOT FOUND OR c.result IS NULL OR c.checked_at IS NULL THEN RETURN QUERY SELECT 'check_missing', NULL::text; RETURN; END IF;
    IF c.due OR c.checked_at < now() - interval '1 hour' THEN RETURN QUERY SELECT 'check_stale', NULL::text; RETURN; END IF;
    IF (c.result ->> 'ok')::boolean IS NOT TRUE THEN RETURN QUERY SELECT 'check_failed', c.result ->> 'code'; RETURN; END IF;
    IF v.public_default_branch IS NULL THEN RETURN QUERY SELECT 'check_missing', NULL::text; RETURN; END IF;
  END IF;
  UPDATE public.repo_twins SET mode = p_mode, updated_at = now() WHERE id = v.id AND account_id = acct;
  INSERT INTO public.audit_log (account_id, actor, action, payload, created_at)
  VALUES (acct, usr::text, 'twin.mode_changed',
          jsonb_build_object('twin_id', v.id, 'public_repo_id', v.public_repo_id, 'from', v.mode, 'to', p_mode, 'public_default_branch', v.public_default_branch, 'q5', p_q5, 'checked_at', c.checked_at), clock_timestamp());
  RETURN QUERY SELECT 'ok', NULL::text;
END;
$$;

REVOKE ALL ON FUNCTION twin_two_repo_mark_due(bigint), twin_two_repo_check_record(uuid, jsonb, text), twin_mode_set(uuid, text, jsonb) FROM PUBLIC;
ALTER FUNCTION twin_two_repo_mark_due(bigint) OWNER TO repo_twins_owner;
ALTER FUNCTION twin_two_repo_check_record(uuid, jsonb, text) OWNER TO repo_twins_owner;
ALTER FUNCTION twin_mode_set(uuid, text, jsonb) OWNER TO repo_twins_owner;
-- EXECUTE after the transfer (a transfer rewrites the ACL entries that named the old owner).
GRANT EXECUTE ON FUNCTION twin_two_repo_mark_due(bigint), twin_two_repo_check_record(uuid, jsonb, text), twin_mode_set(uuid, text, jsonb) TO app_user;

REVOKE CREATE ON SCHEMA public FROM repo_twins_owner;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE repo_twins_owner FROM CURRENT_USER;
  END IF;
END
$$;
