-- D#601 memory sync (PR-A2): the data and protocol additions the Memory app needs on top of PR-A (1207).
--
--   1. memory_entries.provenance takes one more fixed key, `runner_id` (the machine a synced card came from). Set only by the cloud from the verified signature, never from a message: the table CHECK and memory_validate
--      (0880's body, restated whole, nothing else changed) accept it as a uuid and only on a `runner_agent` entry. The server's NAME is never stored: the queue read resolves it at read time from runner_settings,
--      scoped to the account, so a rename in the Machines app shows at once.
--   2. memory_sync_notices: one row per (runner, file name) for a file the runner holds but the cloud does not have, with a fixed reason (`refused_secret`, `too_large`). File name and reason only, never text.
--      Written only by runner_memory_notices_record; at most 50 per runner (the oldest go first). It clears when the file is later sent and the cloud keeps or already knows it, when the runner reports the file gone, or (too_large)
--      when the runner's own current list no longer names it. Read by an owner or admin through app_user.
--   3. memory_entry_local_deletes: a flag per approved card whose file the runner says was deleted on the machine, written by runner_memory_deleted_record. The card is never changed by it. "Keep" is a DELETE by an owner or
--      admin (policy below); "Retire" is the existing retire. A flag on a card that is no longer approved is not shown.
--   4. runners.memory_down_at and runner_memory_sync_down_record(): the database-side limit of GET memory-sync, in the shape of 1207's runner_memory_sync_record (300 seconds, answers 0 or the seconds left).
--   5. machine_jobs_kind_check takes 'memory_restore' (1170's list, nothing dropped). machine_job_issue (1057) is generic, so no issuer changes.
--   6. The runner capability 'mem_restore_v1' gates that kind (job.ts). The CHECK and runner_capabilities_record's closed list widen by one value: this REWRITES THE WHOLE LIST (1207's 37 values with 'mem_restore_v1' last).
--
-- Numbered 1213 by the Team Lead; it stacks on 1207 (PR-A) and merges after it. Re-check against main right before merging.
-- Expand-only. Rollback: restore 1207's capability CHECK and function list (move runners first), restore 1170's kind check after deleting memory_restore jobs, DROP the function, the two tables and runners.memory_down_at,
-- restore memory_validate (0880) and the provenance CHECK (0793).

-- ---- 1. provenance.runner_id ---------------------------------------------------------------------------------------------------------------------
ALTER TABLE memory_entries DROP CONSTRAINT memory_entries_provenance_check;
ALTER TABLE memory_entries ADD CONSTRAINT memory_entries_provenance_check CHECK (
  jsonb_typeof(provenance) = 'object' AND length(provenance::text) <= 4096
  AND provenance - ARRAY['source_run_id', 'backend', 'model_id', 'input_trust_classes', 'source_commit', 'file_sha', 'source_path', 'receipt_id', 'evidence', 'runner_id'] = '{}'::jsonb
  AND (NOT provenance ? 'runner_id' OR (jsonb_typeof(provenance -> 'runner_id') = 'string' AND provenance ->> 'runner_id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' AND author_kind = 'runner_agent'))
);

-- Ownership bracket for the restated memory_validate (0880's shape): the migrator becomes a member of memory_definer for these statements only.
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_auth_members m
      WHERE m.roleid = 'memory_definer'::regrole AND m.member = current_user::regrole AND m.admin_option
    ) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on memory_definer; cannot replace its functions';
    END IF;
    GRANT memory_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO memory_definer;

CREATE OR REPLACE FUNCTION memory_validate(p_scope text, p_ref text, p_kind text, p_body text, p_why text, p_author text, p_prov jsonb)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  ref_bad boolean;
BEGIN
  IF p_scope IS NULL OR p_scope NOT IN ('account', 'repo', 'item', 'role') THEN
    RAISE EXCEPTION 'invalid_message: unknown scope' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  ref_bad := CASE p_scope
       WHEN 'account' THEN p_ref IS NOT NULL
       WHEN 'repo' THEN p_ref IS NULL OR p_ref !~ '^[A-Za-z0-9_=-]{4,100}@[0-9]{1,20}$'
       WHEN 'item' THEN p_ref IS NULL OR p_ref !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       ELSE p_ref IS NULL OR p_ref !~ '^[a-z][a-z0-9_-]{0,63}$'
     END;
  IF ref_bad THEN
    RAISE EXCEPTION 'invalid_message: scope_ref does not fit the scope' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('convention', 'command', 'fact', 'gotcha', 'preference', 'decision') THEN
    RAISE EXCEPTION 'invalid_message: unknown kind' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_author IS NULL OR p_author NOT IN ('person', 'agent', 'assistant', 'import', 'runner_agent') THEN
    RAISE EXCEPTION 'invalid_message: unknown author_kind' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_scope = 'account' AND p_author <> 'person' THEN
    RAISE EXCEPTION 'invalid_message: account entries are written by a person' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_body IS NULL OR octet_length(p_body) NOT BETWEEN 1 AND 1024 OR btrim(p_body) = '' THEN
    RAISE EXCEPTION 'invalid_message: body must be 1 to 1024 bytes' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_why IS NOT NULL AND octet_length(p_why) > 256 THEN
    RAISE EXCEPTION 'invalid_message: why must be at most 256 bytes' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_body ~ '[\x01-\x08\x0b-\x1f\x7f]' OR COALESCE(p_why, '') ~ '[\x01-\x08\x0b-\x1f\x7f]'
     OR position('<<UNTRUSTED EXTERNAL CONTENT>>' IN p_body || COALESCE(p_why, '')) > 0
     OR position('<<END UNTRUSTED>>' IN p_body || COALESCE(p_why, '')) > 0 THEN
    RAISE EXCEPTION 'invalid_message: body or why holds control characters or a fence delimiter' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- receipt_id is not on this list: only memory_promote_receipt, which inserts directly and never calls this, writes that key.
  IF p_prov IS NULL OR jsonb_typeof(p_prov) <> 'object' OR length(p_prov::text) > 4096
     OR p_prov - ARRAY['source_run_id', 'backend', 'model_id', 'input_trust_classes', 'source_commit', 'file_sha', 'source_path', 'evidence', 'runner_id'] <> '{}'::jsonb THEN
    RAISE EXCEPTION 'invalid_message: provenance holds an unknown key or is too large' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- runner_id: a uuid, and only on a runner-written entry (the cloud sets it from the verified signature).
  IF p_prov ? 'runner_id' AND (jsonb_typeof(p_prov -> 'runner_id') <> 'string' OR p_prov ->> 'runner_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' OR p_author <> 'runner_agent') THEN
    RAISE EXCEPTION 'invalid_message: runner_id is a runner entry''s uuid only' USING ERRCODE = 'invalid_parameter_value';
  END IF;
END;
$$;

REVOKE CREATE ON SCHEMA public FROM memory_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE memory_definer FROM CURRENT_USER;
  END IF;
END
$$;

-- ---- 2 to 4. the tables, the runner column and the grants ------------------------------------------------------------------------------------------
ALTER TABLE runners ADD COLUMN memory_down_at timestamptz NULL;

CREATE TABLE memory_sync_notices (
  account_id uuid NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  runner_id  uuid NOT NULL,
  file_name  text NOT NULL CONSTRAINT memory_sync_notices_name_check CHECK (file_name ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.md$'),
  reason     text NOT NULL CONSTRAINT memory_sync_notices_reason_check CHECK (reason IN ('refused_secret', 'too_large')),
  noted_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, runner_id, file_name),
  FOREIGN KEY (account_id, runner_id) REFERENCES runners (account_id, id) ON DELETE CASCADE
);
CREATE TABLE memory_entry_local_deletes (
  account_id  uuid NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  entry_id    uuid NOT NULL,
  runner_id   uuid NOT NULL,
  reported_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, entry_id),
  FOREIGN KEY (account_id, entry_id) REFERENCES memory_entries (account_id, id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, runner_id) REFERENCES runners (account_id, id) ON DELETE CASCADE
);
ALTER TABLE memory_sync_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory_sync_notices FORCE ROW LEVEL SECURITY;
ALTER TABLE memory_entry_local_deletes ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory_entry_local_deletes FORCE ROW LEVEL SECURITY;
REVOKE ALL ON memory_sync_notices, memory_entry_local_deletes FROM PUBLIC;

-- app_user reads both for its tenant (the routes are owner or admin only). Keep is the one write it has: a DELETE of a flag, for an owner or admin.
GRANT SELECT ON memory_sync_notices TO app_user;
GRANT SELECT, DELETE ON memory_entry_local_deletes TO app_user;
CREATE POLICY tenant_isolation_select ON memory_sync_notices FOR SELECT TO app_user
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid)));
CREATE POLICY tenant_isolation_select ON memory_entry_local_deletes FOR SELECT TO app_user
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid)));
CREATE POLICY keep_delete ON memory_entry_local_deletes FOR DELETE TO app_user
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid))
         AND (SELECT current_member_role()) IN ('owner', 'admin'));

-- The runner-side writer (1207's role) gets exactly what the three functions below do.
GRANT SELECT, INSERT, UPDATE, DELETE ON memory_sync_notices TO runner_memory_sync_definer;
GRANT SELECT, INSERT, UPDATE ON memory_entry_local_deletes TO runner_memory_sync_definer;
GRANT SELECT (memory_down_at), UPDATE (memory_down_at) ON runners TO runner_memory_sync_definer;
CREATE POLICY runner_memory_sync_definer_all ON memory_sync_notices FOR ALL TO runner_memory_sync_definer
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid) WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY runner_memory_sync_definer_all ON memory_entry_local_deletes FOR ALL TO runner_memory_sync_definer
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid) WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

-- ---- the three runner-side functions (ownership bracket as in 1207) --------------------------------------------------------------------------------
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

-- The limit of GET memory-sync: one per 300 seconds per runner. Answers 0 when it took the slot, or the seconds left (at least 1).
CREATE FUNCTION runner_memory_sync_down_record()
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
    RAISE EXCEPTION 'runner_memory_sync_down_record: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF acct IS NULL OR NOT account_is_active(acct) OR raw !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'runner_memory_sync_down_record: the session is not a runner of an active account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE public.runners SET memory_down_at = clock_timestamp()
   WHERE id = raw::uuid AND account_id = acct AND revoked_at IS NULL
     AND (memory_down_at IS NULL OR memory_down_at <= clock_timestamp() - interval '300 seconds');
  IF FOUND THEN
    RETURN 0;
  END IF;
  SELECT GREATEST(1, CEIL(EXTRACT(EPOCH FROM (r.memory_down_at + interval '300 seconds' - clock_timestamp())))::integer) INTO wait
    FROM public.runners r WHERE r.id = raw::uuid AND r.account_id = acct AND r.revoked_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'runner_memory_sync_down_record: the session is not a live runner' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN wait;
END;
$$;

-- The notices of one message. p_refused: names the cloud refused for a secret (they become `refused_secret`). p_cleared: names whose notice clears (sent and kept or known, or reported gone). p_too_large: the runner's whole
-- current list of over-long files, or NULL when the message had none (the too_large notices are then left alone). Names only; the closed pattern is the table's CHECK. At most 50 notices stay per runner, newest first.
CREATE FUNCTION runner_memory_notices_record(p_refused text[], p_cleared text[], p_too_large text[])
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  raw  text := COALESCE(current_setting('app.runner_id', true), '');
  rid  uuid;
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'runner_memory_notices_record: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF acct IS NULL OR NOT account_is_active(acct) OR raw !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR NOT EXISTS (SELECT 1 FROM public.runners r WHERE r.id = raw::uuid AND r.account_id = acct AND r.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'runner_memory_notices_record: the session is not a live runner of an active account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  rid := raw::uuid;
  IF COALESCE(cardinality(p_refused), 0) > 50 OR COALESCE(cardinality(p_cleared), 0) > 100 OR COALESCE(cardinality(p_too_large), 0) > 50
     OR (p_refused IS NOT NULL AND array_ndims(p_refused) > 1) OR (p_cleared IS NOT NULL AND array_ndims(p_cleared) > 1) OR (p_too_large IS NOT NULL AND array_ndims(p_too_large) > 1) THEN
    RAISE EXCEPTION 'runner_memory_notices_record: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_cleared IS NOT NULL THEN
    DELETE FROM public.memory_sync_notices WHERE account_id = acct AND runner_id = rid AND file_name = ANY (p_cleared);
  END IF;
  IF p_too_large IS NOT NULL THEN
    DELETE FROM public.memory_sync_notices WHERE account_id = acct AND runner_id = rid AND reason = 'too_large' AND file_name <> ALL (p_too_large);
    INSERT INTO public.memory_sync_notices (account_id, runner_id, file_name, reason)
    SELECT acct, rid, n, 'too_large' FROM unnest(p_too_large) AS n
    ON CONFLICT (account_id, runner_id, file_name) DO UPDATE SET reason = 'too_large' WHERE public.memory_sync_notices.reason <> 'too_large';
  END IF;
  IF p_refused IS NOT NULL THEN
    INSERT INTO public.memory_sync_notices (account_id, runner_id, file_name, reason)
    SELECT acct, rid, n, 'refused_secret' FROM unnest(p_refused) AS n
    ON CONFLICT (account_id, runner_id, file_name) DO UPDATE SET reason = 'refused_secret', noted_at = now();
  END IF;
  DELETE FROM public.memory_sync_notices x
   WHERE x.account_id = acct AND x.runner_id = rid
     AND (x.noted_at, x.file_name) NOT IN (SELECT y.noted_at, y.file_name FROM public.memory_sync_notices y WHERE y.account_id = acct AND y.runner_id = rid ORDER BY y.noted_at DESC, y.file_name LIMIT 50);
END;
$$;

-- The runner's report that these cards' files are gone from the machine. Flags only cards of the session's account (the foreign key and the policy); the worker has already limited the ids to the approved cards of the repository
-- placed on this runner. The card itself is never touched.
CREATE FUNCTION runner_memory_deleted_record(p_ids uuid[])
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
    RAISE EXCEPTION 'runner_memory_deleted_record: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF acct IS NULL OR NOT account_is_active(acct) OR raw !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR NOT EXISTS (SELECT 1 FROM public.runners r WHERE r.id = raw::uuid AND r.account_id = acct AND r.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'runner_memory_deleted_record: the session is not a live runner of an active account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_ids IS NULL OR cardinality(p_ids) > 20 OR array_ndims(p_ids) > 1 THEN
    RAISE EXCEPTION 'runner_memory_deleted_record: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO public.memory_entry_local_deletes (account_id, entry_id, runner_id)
  SELECT acct, i, raw::uuid FROM unnest(p_ids) AS i
  ON CONFLICT (account_id, entry_id) DO UPDATE SET runner_id = EXCLUDED.runner_id, reported_at = now();
END;
$$;

REVOKE ALL ON FUNCTION runner_memory_sync_down_record() FROM PUBLIC;
REVOKE ALL ON FUNCTION runner_memory_notices_record(text[], text[], text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION runner_memory_deleted_record(uuid[]) FROM PUBLIC;
ALTER FUNCTION runner_memory_sync_down_record() OWNER TO runner_memory_sync_definer;
ALTER FUNCTION runner_memory_notices_record(text[], text[], text[]) OWNER TO runner_memory_sync_definer;
ALTER FUNCTION runner_memory_deleted_record(uuid[]) OWNER TO runner_memory_sync_definer;
-- EXECUTE is granted after the transfer: changing an owner rewrites the ACL entries that named the old one.
GRANT EXECUTE ON FUNCTION runner_memory_sync_down_record() TO app_user;
GRANT EXECUTE ON FUNCTION runner_memory_notices_record(text[], text[], text[]) TO app_user;
GRANT EXECUTE ON FUNCTION runner_memory_deleted_record(uuid[]) TO app_user;
REVOKE CREATE ON SCHEMA public FROM runner_memory_sync_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE runner_memory_sync_definer FROM CURRENT_USER;
  END IF;
END
$$;

-- ---- 5. the machine job kind ----------------------------------------------------------------------------------------------------------------------
ALTER TABLE machine_jobs DROP CONSTRAINT machine_jobs_kind_check;
ALTER TABLE machine_jobs ADD CONSTRAINT machine_jobs_kind_check CHECK (kind IN ('project_setup', 'engine_update', 'engine_session_start', 'engine_session_stop', 'engine_session_delete', 'project_remove', 'twin_seed', 'twin_publish', 'twin_sync',
  'app_backend_start', 'app_backend_stop', 'app_backend_delete', 'memory_restore'));

-- ---- the capability: a hello that declares 'mem_restore_v1' must store (1207's list, nothing dropped, the new value last) ----------------------------------
ALTER TABLE runner_capabilities DROP CONSTRAINT runner_capabilities_values_check;
ALTER TABLE runner_capabilities ADD CONSTRAINT runner_capabilities_values_check
  CHECK (array_ndims(capabilities) IS NULL OR (array_ndims(capabilities) = 1 AND capabilities <@ ARRAY['proposal_verifier', 'wake_v1', 'plane_merge_v1', 'memory_limit_v1', 'plane_merge_queue_v1', 'discovery_analyst', 'conflict_facts_v1', 'ordered_facts_v1', 'tip_publish_v1', 'mem_proposal_v1', 'browser_chrome_v1', 'deploy_order_v1', 'browser_playwright_v1', 'overlap_facts_v1', 'engine_bridge_v1', 'sandbox_commands_v1', 'watch_mode_v1', 'kvm_fact_v1', 'preflight_v1', 'heartbeat_inventory_v1', 'device_register_v1', 'project_setup_v1', 'survey_v1', 'engine_session_v1', 'machine_login_v1', 'repo_token_refresh_v1', 'engine_lease_v1', 'survey_public_v1', 'twin_v1', 'platform_fact_v1', 'engine_carry_v1', 'gh_login_v1', 'app_backend_v1', 'app_publish_v1', 'engine_migrate_layout_v1', 'engine_two_repo_v1', 'mem_sync_v1', 'mem_restore_v1']::text[]));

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
     OR EXISTS (SELECT 1 FROM unnest(p_capabilities) c WHERE c IS NULL OR c <> ALL (ARRAY['proposal_verifier', 'wake_v1', 'plane_merge_v1', 'memory_limit_v1', 'plane_merge_queue_v1', 'discovery_analyst', 'conflict_facts_v1', 'ordered_facts_v1', 'tip_publish_v1', 'mem_proposal_v1', 'browser_chrome_v1', 'deploy_order_v1', 'browser_playwright_v1', 'overlap_facts_v1', 'engine_bridge_v1', 'sandbox_commands_v1', 'watch_mode_v1', 'kvm_fact_v1', 'preflight_v1', 'heartbeat_inventory_v1', 'device_register_v1', 'project_setup_v1', 'survey_v1', 'engine_session_v1', 'machine_login_v1', 'repo_token_refresh_v1', 'engine_lease_v1', 'survey_public_v1', 'twin_v1', 'platform_fact_v1', 'engine_carry_v1', 'gh_login_v1', 'app_backend_v1', 'app_publish_v1', 'engine_migrate_layout_v1', 'engine_two_repo_v1', 'mem_sync_v1', 'mem_restore_v1']))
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

-- ---- the purge (the list as 1206 last restated it, with the two tables added before memory_entries and runners; same attributes) ------------------------------------------

CREATE OR REPLACE FUNCTION account_purge_tables()
RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$ SELECT ARRAY[
    'aap_provisioner_tokens', 'account_features', 'account_wallpaper_attempts', 'account_wallpapers', 'account_interview_settings', 'account_notices', 'account_runner_concurrency', 'account_surfaces',
    'action_approvals', 'aap_instances', 'action_rules', 'agent_run_idempotency_keys', 'api_tokens', 'app_audit', 'app_backends', 'app_blob_refs',
    'app_bridge_calls', 'app_relay_calls', 'app_install_secrets', 'app_installs', 'app_model_limits', 'app_versions', 'approval_envelopes', 'apps', 'ask_routes', 'assistant_conversation_holds',
    'assistant_conversations', 'assistant_link_codes', 'attestations', 'billing_tax_notice_episodes', 'board_listings', 'board_repo_settings', 'branch_cleanups',
    'build_concurrency_settings', 'capacity_queue', 'claims', 'context_budget_overrides', 'context_rules', 'decision_ask_settings', 'decision_settings',
    'discovery_analyses', 'discovery_runs', 'discovery_settings', 'discussion_comments', 'discussion_counters', 'discussion_revisions', 'domain_events',
    'engine_agent_usage', 'engine_agents', 'engine_asks', 'engine_bridge_repos', 'engine_bridge_settings', 'engine_commands', 'engine_decision_answers',
    'engine_decisions', 'engine_events', 'engine_gate_receipts', 'engine_lanes', 'engine_notify_prefs', 'engine_operate_queue', 'engine_plan_chunks',
    'engine_plan_snapshots', 'engine_repo_controls', 'engine_repo_quota', 'engine_runner_bridges', 'engine_session_gaps', 'engine_session_leases',
    'engine_sessions', 'engine_update_auto_apply', 'engine_updates', 'engine_watch_leases', 'env_builds', 'env_secret_access', 'env_secret_refs', 'env_versions', 'envelope_margin_settings',
    'envelope_pause_asks', 'envelope_run_charges', 'follow_up_settings', 'head_refreshes', 'idempotency_keys', 'installation_pending_claims', 'interview_turns',
    'interview_session_holds', 'interview_sessions', 'invitations', 'machine_commands', 'machine_jobs', 'machine_login_requests', 'machine_orphan_snapshots',
    'machine_park_jobs', 'machine_snapshots', 'machine_usage_daily', 'managed_servers', 'machine_provider_credentials', 'memory_entry_local_deletes', 'memory_sync_notices', 'memory_entry_evidence',
    'memory_entry_opens', 'memory_entries', 'merge_conflict_rounds', 'merge_queue_entries', 'model_connections', 'notify_deliveries', 'onboarding_previews',
    'onboarding_tracks', 'parked_work_items', 'partner_escalations', 'plan_notice_acks', 'plan_writeback_merges', 'plan_writeback_receipts',
    'plan_writeback_settings', 'plan_writebacks', 'plane_merge_orders', 'plane_parity_checks', 'plane_push_attempts', 'plane_pushes', 'platform_invariant_alerts', 'platform_ref_pushes', 'pr_slot_reconciles', 'project_drafts', 'project_placements', 'project_seeded_rows', 'project_setups',
    'proposal_claims', 'proposal_evidence', 'proposal_intake_events', 'proposals', 'plan_tasks', 'plan_milestones', 'plan_imports', 'repo_context_maps',
    'repo_context_settings', 'repo_github_identity', 'repo_instruction_files', 'repo_local_review_optins', 'repo_merge_leases', 'repo_pairing',
    'repo_runner_sandbox_allowances', 'reversal_compensations', 'decision_receipts', 'role_settings', 'run_action_requests', 'run_checks', 'run_context_figure',
    'run_context_inputs', 'run_context_item_sources', 'run_context_ledger', 'run_events', 'run_handoffs', 'run_limits', 'run_log_readers', 'run_receipt_counts',
    'runner_capabilities', 'runner_capacity', 'runner_claim_stamps', 'runner_device_attempts', 'runner_device_codes', 'runner_facts', 'runner_git_first_clones',
    'runner_git_full_clones', 'runner_git_upload_pack_bytes', 'runner_link_facts', 'runner_plan_asks', 'decision_asks', 'runner_plan_consents',
    'runner_provisioning_tokens', 'runner_registration_codes', 'runner_request_nonces', 'runner_run_usage', 'runner_sandbox_reports', 'runner_sandbox_status',
    'runner_sandboxes', 'runner_settings', 'sandbox_commands', 'sandbox_inventory', 'sandbox_reaps', 'setup_requests', 'site_versions',
    'sitekit_checkout_sessions', 'sitekit_entitlements', 'sitekit_previews', 'spec_corrections', 'spend_reservations', 'start_gate',
    'state_carry_chunks', 'state_carries', 'machine_cleanups', 'stream_leases', 'sync_passes', 'sites',
    'twin_issue_imports', 'twin_parity_checks', 'twin_leak_findings', 'twin_two_repo_checks', 'repo_twins', 'vercel_connections', 'vercel_oauth_states', 'verify_deploy_orders', 'verify_rows',
    'verify_batches', 'verify_settings', 'webhook_deliveries', 'webhook_endpoints', 'work_item_approvals', 'work_item_corrections',
    'work_item_criteria_verifications', 'work_item_deps', 'work_item_driver_event_details', 'work_item_driver_events', 'work_item_follow_ups',
    'work_item_supersedes', 'work_item_transitions', 'agent_runs', 'runners', 'work_items', 'discussions', 'repos', 'installations', 'spec_versions',
    'account_members'
] $$;

DO $$
DECLARE
  t   text;
  own text := $q$account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid$q$;
BEGIN
  FOREACH t IN ARRAY ARRAY['memory_sync_notices', 'memory_entry_local_deletes'] LOOP
    EXECUTE format('GRANT SELECT (account_id) ON public.%I TO account_purger', t);
    EXECUTE format('GRANT DELETE ON public.%I TO account_purger', t);
    EXECUTE format('CREATE POLICY account_purge_select ON public.%I FOR SELECT TO account_purger USING (%s)', t, own);
    EXECUTE format('CREATE POLICY account_purge_delete ON public.%I FOR DELETE TO account_purger USING (%s)', t, own);
  END LOOP;
END
$$;
