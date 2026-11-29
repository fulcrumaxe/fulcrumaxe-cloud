-- D#291 PI-5b: who may start an interview, and the setup a session starts from.
--   1. account_interview_settings: one row per account, `members_may_start` (default false: with no row, only an owner or admin starts an interview). app_user holds no grant on it; the
--      two functions below are its only readers and writers. Both are owned by interview_settings_definer, a NOLOGIN role of its own.
--      interview_member_start_set(enabled)  owner or admin of a live account only, in the session's account only. A real change writes one audit_log row (the 0847 shape: this role
--                                           holds INSERT on five audit_log columns through a policy that admits only its own action name, so audit_write's allowlist is not touched)
--      interview_member_start_allowed()     the account's switch, for any member of it (the settings read and the start's own check)
--   2. interview_session_start gains a fourth argument, the setup the session starts from. Only a setup of the session's account and the same repo is accepted (the composite foreign key
--      of 1127 checks it, and a setup with no repo is refused here, because a foreign key with a null column checks nothing). The three-argument form is kept as a thin call of the new
--      one with no setup, so it cannot be used to start around the switch.
--   3. A member who starts while the switch is off is refused with SQLSTATE IV403, message interview_members_disabled.
-- Rollback: restore the 1065 body of the three-argument start, drop the four-argument start, the two functions, the table and the role.

CREATE TABLE account_interview_settings (
  account_id        uuid PRIMARY KEY REFERENCES accounts (id) ON DELETE CASCADE,
  members_may_start boolean NOT NULL DEFAULT false,
  updated_by        uuid NOT NULL,
  updated_at        timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE account_interview_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_interview_settings FORCE ROW LEVEL SECURITY;
REVOKE ALL ON account_interview_settings FROM PUBLIC;

DO $$
DECLARE
  n text := 'interview_settings_definer';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = n) THEN
    EXECUTE format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', n);
  END IF;
  IF (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('ALTER ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', n);
  ELSIF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = n::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
    RAISE EXCEPTION 'current_user has no ADMIN option on %; cannot ALTER FUNCTION ... OWNER TO it', n;
  ELSE
    EXECUTE format('GRANT %I TO CURRENT_USER WITH INHERIT TRUE, SET TRUE', n);
  END IF;
END
$$;
GRANT USAGE, CREATE ON SCHEMA public TO interview_settings_definer;
GRANT SELECT ON account_interview_settings TO interview_settings_definer;
GRANT INSERT (account_id, members_may_start, updated_by) ON account_interview_settings TO interview_settings_definer;
GRANT UPDATE (members_may_start, updated_by, updated_at) ON account_interview_settings TO interview_settings_definer;
GRANT SELECT (account_id, user_id, role) ON account_members TO interview_settings_definer;
GRANT SELECT (id, deleted_at) ON accounts TO interview_settings_definer;
GRANT INSERT (account_id, actor, action, payload, created_at) ON audit_log TO interview_settings_definer;
CREATE POLICY interview_settings_all ON account_interview_settings FOR ALL TO interview_settings_definer
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid) WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY interview_settings_definer_select ON accounts FOR SELECT TO interview_settings_definer USING (id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY interview_settings_definer_select ON account_members FOR SELECT TO interview_settings_definer
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid AND user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);
CREATE POLICY interview_settings_audit ON audit_log FOR INSERT TO interview_settings_definer
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid AND action = 'interview.members_may_start_changed');

-- The caller's role, or 42501 unless the session is a member of its own live account (never a runner session or a platform_ops login).
CREATE FUNCTION interview_member_start_allowed() RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
BEGIN
  IF acct IS NULL OR pg_has_role(session_user, 'platform_ops', 'MEMBER') OR pg_has_role(session_user, 'agent_run_writer', 'MEMBER')
     OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL
     OR NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid)
     OR NOT EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = acct AND a.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'interview_member_start_allowed: caller is not a member of a live account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN COALESCE((SELECT s.members_may_start FROM public.account_interview_settings s WHERE s.account_id = acct), false);
END
$$;
REVOKE ALL ON FUNCTION interview_member_start_allowed() FROM PUBLIC;
ALTER FUNCTION interview_member_start_allowed() OWNER TO interview_settings_definer;
GRANT EXECUTE ON FUNCTION interview_member_start_allowed() TO app_user, interview_session_definer;

-- Sets the switch. 42501 unless the caller is an owner or admin of the live account. Answers the value before (false when there was no row) and whether anything changed; only a change is audited.
CREATE FUNCTION interview_member_start_set(p_enabled boolean) RETURNS TABLE (previous boolean, changed boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct   uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  usr    uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
  v_role text;
  prev   boolean;
BEGIN
  IF acct IS NULL OR usr IS NULL OR pg_has_role(session_user, 'platform_ops', 'MEMBER') OR pg_has_role(session_user, 'agent_run_writer', 'MEMBER')
     OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL THEN
    RAISE EXCEPTION 'interview_member_start_set: refused for this login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT m.role INTO v_role FROM public.account_members m WHERE m.account_id = acct AND m.user_id = usr;
  IF COALESCE(v_role, '') NOT IN ('owner', 'admin') OR NOT EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = acct AND a.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'interview_member_start_set: caller is not an owner or admin of a live account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_enabled IS NULL THEN
    RAISE EXCEPTION 'interview_member_start_set: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO public.account_interview_settings (account_id, members_may_start, updated_by) VALUES (acct, false, usr) ON CONFLICT DO NOTHING;
  SELECT s.members_may_start INTO prev FROM public.account_interview_settings s WHERE s.account_id = acct FOR UPDATE;
  IF prev IS DISTINCT FROM p_enabled THEN
    UPDATE public.account_interview_settings s SET members_may_start = p_enabled, updated_by = usr, updated_at = clock_timestamp() WHERE s.account_id = acct;
    INSERT INTO public.audit_log (account_id, actor, action, payload, created_at)
    VALUES (acct, usr::text, 'interview.members_may_start_changed', jsonb_build_object('previous', prev, 'members_may_start', p_enabled), clock_timestamp());
  END IF;
  RETURN QUERY SELECT prev, prev IS DISTINCT FROM p_enabled;
END
$$;
REVOKE ALL ON FUNCTION interview_member_start_set(boolean) FROM PUBLIC;
ALTER FUNCTION interview_member_start_set(boolean) OWNER TO interview_settings_definer;
GRANT EXECUTE ON FUNCTION interview_member_start_set(boolean) TO app_user;

REVOKE CREATE ON SCHEMA public FROM interview_settings_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE interview_settings_definer FROM CURRENT_USER;
  END IF;
END
$$;

-- ---- the start: the new argument, the switch and the setup -------------------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'interview_session_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on interview_session_definer; cannot ALTER FUNCTION ... OWNER TO interview_session_definer';
    END IF;
    GRANT interview_session_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO interview_session_definer;

CREATE FUNCTION interview_session_start(p_manifest_id text, p_manifest_version text, p_repo_id uuid, p_setup_id uuid)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct       uuid;
  usr        uuid;
  v_role     text;
  v_paid     boolean;
  v_acct_n   integer;
  v_user_n   integer;
  v_starts   integer;
  v_user_max integer;
  v_starts_max integer;
  v_id       uuid;
BEGIN
  SELECT p.account_id, p.user_id INTO acct, usr FROM public.interview_assert_person('interview_session_start') p;
  SELECT m.role INTO v_role FROM public.account_members m WHERE m.account_id = acct AND m.user_id = usr;
  IF COALESCE(v_role, '') NOT IN ('owner', 'admin') AND NOT public.interview_member_start_allowed() THEN
    RAISE EXCEPTION 'interview_members_disabled' USING ERRCODE = 'IV403';
  END IF;
  -- A foreign key whose column is null checks nothing, so a setup is accepted only together with the repo it belongs to.
  IF p_setup_id IS NOT NULL AND p_repo_id IS NULL THEN
    RAISE EXCEPTION 'interview_session_start: a setup needs its repo' USING ERRCODE = 'foreign_key_violation';
  END IF;
  SELECT a.hosted_plan_paid INTO v_paid FROM public.accounts a WHERE a.id = acct;
  -- One start at a time per account, so two requests cannot both slip under a bound.
  PERFORM pg_advisory_xact_lock(hashtextextended('interview_start:' || acct::text, 0));
  SELECT count(*) FILTER (WHERE s.status IN ('active', 'capped')),
         count(*) FILTER (WHERE s.status IN ('active', 'capped') AND s.created_by = usr),
         count(*) FILTER (WHERE s.started_at > now() - interval '24 hours')
    INTO v_acct_n, v_user_n, v_starts
    FROM public.interview_sessions s WHERE s.account_id = acct;
  v_user_max := CASE WHEN v_paid THEN 3 ELSE 2 END;
  v_starts_max := CASE WHEN v_paid THEN 20 ELSE 10 END;
  IF NOT v_paid AND v_acct_n >= 2 THEN
    RAISE EXCEPTION 'interview_limit' USING ERRCODE = 'IV429', DETAIL = 'active_per_account';
  ELSIF v_user_n >= v_user_max THEN
    RAISE EXCEPTION 'interview_limit' USING ERRCODE = 'IV429', DETAIL = 'active_per_user';
  ELSIF v_starts >= v_starts_max THEN
    RAISE EXCEPTION 'interview_limit' USING ERRCODE = 'IV429', DETAIL = 'starts_per_day';
  END IF;
  INSERT INTO public.interview_sessions (account_id, created_by, manifest_id, manifest_version, repo_id, setup_id)
  VALUES (acct, usr, p_manifest_id, p_manifest_version, p_repo_id, p_setup_id) RETURNING id INTO v_id;
  RETURN v_id;
END
$$;
REVOKE ALL ON FUNCTION interview_session_start(text, text, uuid, uuid) FROM PUBLIC;
ALTER FUNCTION interview_session_start(text, text, uuid, uuid) OWNER TO interview_session_definer;
GRANT EXECUTE ON FUNCTION interview_session_start(text, text, uuid, uuid) TO app_user;

-- The three-argument form of 1065 now only calls the new one with no setup: the same switch, the same bounds.
CREATE OR REPLACE FUNCTION interview_session_start(p_manifest_id text, p_manifest_version text, p_repo_id uuid)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  RETURN public.interview_session_start(p_manifest_id, p_manifest_version, p_repo_id, NULL::uuid);
END
$$;

REVOKE CREATE ON SCHEMA public FROM interview_session_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE interview_session_definer FROM CURRENT_USER;
  END IF;
END
$$;
