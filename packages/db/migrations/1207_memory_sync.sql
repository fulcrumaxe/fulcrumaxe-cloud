-- D#601 memory sync (PR-A): what a server's memory directory tells the cloud, and the capability that gates it.
--
--   1. `runners.memory_unsynced` (how many memory files the runner holds that are new or changed and neither sent nor refused) and `runners.memory_unsynced_at` (when it said so), set together or both NULL. NULL: the runner
--      never said (an older build, or no memory sync). Derived from the runner's own status on each report, never a counter the cloud keeps. Written only by `runner_memory_sync_record(integer)`, which names the runner the
--      signature-verifying middleware set (app.runner_id), in the shape of 1020's runner_verify_sign_in_record: owned by a role of its own, runner_memory_sync_definer (column UPDATE on exactly these two columns).
--      The same function is the route's rate limit: it writes only when the last report is at least 300 seconds old, and otherwise answers the seconds left, so two messages in five minutes cannot both be taken in even when they race.
--      Reading the columns needs no new grant (app_user reads runners as 0711 gave it).
--   2. The runner capability 'mem_sync_v1'. A runner that lists it may send the memory sync route its files and the unsaved count, and ask it for the approved memories of its placed project. The table's CHECK and
--      runner_capabilities_record's closed list widen by one value. This REWRITES THE WHOLE LIST: 1194's 36 values with 'mem_sync_v1' added last, so it DEPENDS ON 1194's values (already on main). A later migration that
--      rewrites the list must keep every value in RUNNER_CAPABILITIES (packages/runner-protocol/src/job.ts); packages/db/test/runnerCapabilitiesEnum.pg.test.ts fails when one is dropped. The function body is 1194's,
--      verbatim apart from the list (same signature, owner, pinned search_path, grants and the ADMIN-option bracket).
--   The rejected-hash lookup the Spec lists needs no function: app_user already reads memory_entries under the tenant row policy, so the intake asks it directly (packages/core/src/memory/intake.ts).
--
-- Numbered 1207 by the Team Lead (1203 to 1206 are claimed or in the merge queue); it merges after them. Re-check against main right before merging: if a migration between them also widens the capability list, take its values too.
-- Expand-only: two nullable columns, a CHECK and a closed list widen, one function. Rollback: restore 1194's CHECK and function list (move runners first: one that still lists the value would fail its hello), drop the function and the columns.
ALTER TABLE runners ADD COLUMN memory_unsynced integer NULL CONSTRAINT runners_memory_unsynced_check CHECK (memory_unsynced BETWEEN 0 AND 100000);
ALTER TABLE runners ADD COLUMN memory_unsynced_at timestamptz NULL;
ALTER TABLE runners ADD CONSTRAINT runners_memory_unsynced_pair CHECK ((memory_unsynced IS NULL) = (memory_unsynced_at IS NULL));

DO $$
DECLARE
  n text := 'runner_memory_sync_definer';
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
GRANT USAGE ON SCHEMA public TO runner_memory_sync_definer;
GRANT SELECT (id, account_id, revoked_at, memory_unsynced_at), UPDATE (memory_unsynced, memory_unsynced_at) ON runners TO runner_memory_sync_definer;
GRANT SELECT (id, deleted_at) ON accounts TO runner_memory_sync_definer;
CREATE POLICY runner_memory_sync_definer_select ON runners FOR SELECT TO runner_memory_sync_definer
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY runner_memory_sync_definer_update ON runners FOR UPDATE TO runner_memory_sync_definer
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid)
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY runner_memory_sync_definer_select ON accounts FOR SELECT TO runner_memory_sync_definer USING (true);

-- The runner's own report of its unsaved memory files. Writes only the runner the middleware named, never an argument. Answers 0 when it stored the report, or the seconds until the next one is taken (at least 1).
CREATE FUNCTION runner_memory_sync_record(p_unsynced integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  raw  text := COALESCE(current_setting('app.runner_id', true), '');
  wait integer;
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'runner_memory_sync_record: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF acct IS NULL OR NOT account_is_active(acct)
     OR raw !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'runner_memory_sync_record: the session is not a runner of an active account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_unsynced IS NULL OR p_unsynced < 0 OR p_unsynced > 100000 THEN
    RAISE EXCEPTION 'runner_memory_sync_record: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  UPDATE public.runners SET memory_unsynced = p_unsynced, memory_unsynced_at = clock_timestamp()
   WHERE id = raw::uuid AND account_id = acct AND revoked_at IS NULL
     AND (memory_unsynced_at IS NULL OR memory_unsynced_at <= clock_timestamp() - interval '300 seconds');
  IF FOUND THEN
    RETURN 0;
  END IF;
  SELECT GREATEST(1, CEIL(EXTRACT(EPOCH FROM (r.memory_unsynced_at + interval '300 seconds' - clock_timestamp())))::integer) INTO wait
    FROM public.runners r WHERE r.id = raw::uuid AND r.account_id = acct AND r.revoked_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'runner_memory_sync_record: the session is not a live runner' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN wait;
END;
$$;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_auth_members m
      WHERE m.roleid = 'runner_memory_sync_definer'::regrole AND m.member = current_user::regrole AND m.admin_option
    ) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on runner_memory_sync_definer; cannot ALTER FUNCTION ... OWNER TO runner_memory_sync_definer';
    END IF;
    GRANT runner_memory_sync_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO runner_memory_sync_definer;
REVOKE ALL ON FUNCTION runner_memory_sync_record(integer) FROM PUBLIC;
ALTER FUNCTION runner_memory_sync_record(integer) OWNER TO runner_memory_sync_definer;
-- EXECUTE is granted after the transfer: changing an owner rewrites the ACL entries that named the old one.
GRANT EXECUTE ON FUNCTION runner_memory_sync_record(integer) TO app_user;
REVOKE CREATE ON SCHEMA public FROM runner_memory_sync_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE runner_memory_sync_definer FROM CURRENT_USER;
  END IF;
END
$$;

-- ---- the capability: a hello that declares 'mem_sync_v1' must store (1194's list, nothing dropped, the new value last) ----------------------------------
ALTER TABLE runner_capabilities DROP CONSTRAINT runner_capabilities_values_check;
ALTER TABLE runner_capabilities ADD CONSTRAINT runner_capabilities_values_check
  CHECK (array_ndims(capabilities) IS NULL OR (array_ndims(capabilities) = 1 AND capabilities <@ ARRAY['proposal_verifier', 'wake_v1', 'plane_merge_v1', 'memory_limit_v1', 'plane_merge_queue_v1', 'discovery_analyst', 'conflict_facts_v1', 'ordered_facts_v1', 'tip_publish_v1', 'mem_proposal_v1', 'browser_chrome_v1', 'deploy_order_v1', 'browser_playwright_v1', 'overlap_facts_v1', 'engine_bridge_v1', 'sandbox_commands_v1', 'watch_mode_v1', 'kvm_fact_v1', 'preflight_v1', 'heartbeat_inventory_v1', 'device_register_v1', 'project_setup_v1', 'survey_v1', 'engine_session_v1', 'machine_login_v1', 'repo_token_refresh_v1', 'engine_lease_v1', 'survey_public_v1', 'twin_v1', 'platform_fact_v1', 'engine_carry_v1', 'gh_login_v1', 'app_backend_v1', 'app_publish_v1', 'engine_migrate_layout_v1', 'engine_two_repo_v1', 'mem_sync_v1']::text[]));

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
     OR EXISTS (SELECT 1 FROM unnest(p_capabilities) c WHERE c IS NULL OR c <> ALL (ARRAY['proposal_verifier', 'wake_v1', 'plane_merge_v1', 'memory_limit_v1', 'plane_merge_queue_v1', 'discovery_analyst', 'conflict_facts_v1', 'ordered_facts_v1', 'tip_publish_v1', 'mem_proposal_v1', 'browser_chrome_v1', 'deploy_order_v1', 'browser_playwright_v1', 'overlap_facts_v1', 'engine_bridge_v1', 'sandbox_commands_v1', 'watch_mode_v1', 'kvm_fact_v1', 'preflight_v1', 'heartbeat_inventory_v1', 'device_register_v1', 'project_setup_v1', 'survey_v1', 'engine_session_v1', 'machine_login_v1', 'repo_token_refresh_v1', 'engine_lease_v1', 'survey_public_v1', 'twin_v1', 'platform_fact_v1', 'engine_carry_v1', 'gh_login_v1', 'app_backend_v1', 'app_publish_v1', 'engine_migrate_layout_v1', 'engine_two_repo_v1', 'mem_sync_v1']))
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
