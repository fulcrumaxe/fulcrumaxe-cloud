-- PH-3.13 H6d (D#454 item 6, Q8/Q9/Q10): the purge of an account whose owner asked for deletion and whose grace window has ended.
--
-- This REVERSES the 0001 decision that no application role may hard-delete account data. The reason is a customer's request to leave, and the
-- new path is narrow: ONE SECURITY DEFINER function, owned by a dedicated NOLOGIN role (account_purger), callable by platform_ops alone.
--
--   accounts.purged_at         when the purge ran. A stamp, not derived state: once the rows are gone nothing else says it happened, and the audit
--                              retention of PR 2 counts its year from it. A purged account also has deleted_at set (a CHECK ties the two).
--   account_purge(account)     the function. Under the same advisory lock the deletion request and its cancel take, and with the account row locked, it
--                              re-reads the stamps and returns 'not_due' unless a request is open and deletion_due_at < now(), so a cancelled request,
--                              a window still running and a replayed call delete nothing, whoever calls. Then, in ONE transaction:
--                                1. refuses (restrict_violation) while the account holds claim records, which are append-only evidence a kept ledger row points at;
--                                2. deletes the account's rows from every table of account_purge_tables(), children before parents;
--                                3. deletes each former member who now belongs to no account and no partner (a user another account still needs keeps the row;
--                                   a user an older row of another account still points at is kept too, by the foreign key);
--                                4. gives every user reference in the account's audit_log rows one RANDOM id per user (made here, stored nowhere, never
--                                   opaqueUserId) and cuts each payload to the scalar keys on account_purge_payload_keys() for its action;
--                                5. writes one account.purged row and stamps deleted_at and purged_at.
--   Kept, by name: ledger, stripe_webhook_events, the accounts row (Stripe ids, deleted_at, purged_at), audit_log (for the retention period) and the platform-side
--   security records staff_audit_log, support_access_log, platform_audit and support_grants (who at the platform looked at the account: append-only, so no role
--   gets a DELETE on them and no purge policy exists; whether they are later erased or pseudonymised is a privacy-review call for the retention job). The Stripe
--   subscriptions are cancelled by the job BEFORE this runs and the function never calls out.
--
-- account_purger holds DELETE (and SELECT of account_id, which the WHERE needs) on exactly the tables of account_purge_tables(), each behind a
-- row policy that admits only the account named in the transaction-local app.purge_account_id, which the function sets and only a role that can
-- run it can use. It has no DELETE on audit_log, ledger, stripe_webhook_events or accounts. Its other grants are the few columns the steps above read
-- and write; audit_log gets UPDATE (actor, payload) and INSERT of an account.purged row for the account being purged, and nothing else.
--
-- Three guards that stop platform_ops writing, or the last owner leaving, are told that account_purger (the function owner, reached only through
-- the function) is not the case they fence: account_members_keep_an_owner (0005), run_action_requests_write_guard (0658) and
-- runner_tables_platform_ops_guard (0724). Each is restated whole with one added test and keeps its owner and grants.
--
-- The job is seeded daily. Numbered 1185 by the Team Lead; it merges after 1184 (main has 1183 app_relay_calls and 1184, neither adds a table beyond that one), in number order. Re-check against main's highest right before merging.
-- Rollback: DROP FUNCTION account_purge(uuid), account_purge_scrub(text, jsonb, jsonb), account_purge_payload_keys(), account_purge_tables(); DROP OWNED BY account_purger;
-- DROP ROLE account_purger; ALTER TABLE accounts DROP COLUMN purged_at; DELETE FROM reconcile_jobs WHERE name = 'account_purge'. Restating the three guards from their files undoes the rest.

ALTER TABLE accounts
  ADD COLUMN purged_at timestamptz,
  ADD CONSTRAINT accounts_purged_check CHECK (purged_at IS NULL OR deleted_at IS NOT NULL);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'account_purger') THEN
    CREATE ROLE account_purger NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    ALTER ROLE account_purger NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'account_purger' AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) THEN
    RAISE EXCEPTION 'role account_purger still has a privileged attribute';
  END IF;
  -- Ownership-transfer bracket (1172's shape): a non-superuser migrator needs SET on the role for ALTER FUNCTION ... OWNER TO below.
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'account_purger'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on account_purger; cannot grant membership for ALTER FUNCTION ... OWNER TO account_purger';
    END IF;
    GRANT account_purger TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;

-- ---- the lists ----------------------------------------------------------------------------------------------------------------------------------------

-- Every table with an account_id column that the purge empties, children before parents: for each foreign key between two of them that is NO ACTION or RESTRICT
-- the child comes first, and the SET NULL ones too where the order allows (so no cascade fires an UPDATE trigger of a table that is already empty). A test derives
-- the same facts from the catalog and fails when a table is missing from here and from the named keeps, or an edge is out of order.
CREATE FUNCTION account_purge_tables()
RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$ SELECT ARRAY[
    'aap_provisioner_tokens', 'account_features', 'account_interview_settings', 'account_notices', 'account_runner_concurrency', 'account_surfaces',
    'action_approvals', 'aap_instances', 'action_rules', 'agent_run_idempotency_keys', 'api_tokens', 'app_audit', 'app_backends', 'app_blob_refs',
    'app_bridge_calls', 'app_relay_calls', 'app_install_secrets', 'app_installs', 'app_versions', 'approval_envelopes', 'apps', 'ask_routes', 'assistant_conversation_holds',
    'assistant_conversations', 'assistant_link_codes', 'attestations', 'billing_tax_notice_episodes', 'board_listings', 'board_repo_settings', 'branch_cleanups',
    'build_concurrency_settings', 'capacity_queue', 'claims', 'context_budget_overrides', 'context_rules', 'decision_ask_settings', 'decision_settings',
    'discovery_analyses', 'discovery_runs', 'discovery_settings', 'discussion_comments', 'discussion_counters', 'discussion_revisions', 'domain_events',
    'engine_agent_usage', 'engine_agents', 'engine_asks', 'engine_bridge_repos', 'engine_bridge_settings', 'engine_commands', 'engine_decision_answers',
    'engine_decisions', 'engine_events', 'engine_gate_receipts', 'engine_lanes', 'engine_notify_prefs', 'engine_operate_queue', 'engine_plan_chunks',
    'engine_plan_snapshots', 'engine_repo_controls', 'engine_repo_quota', 'engine_runner_bridges', 'engine_session_gaps', 'engine_session_leases',
    'engine_sessions', 'engine_updates', 'engine_watch_leases', 'env_builds', 'env_secret_access', 'env_secret_refs', 'env_versions', 'envelope_margin_settings',
    'envelope_pause_asks', 'envelope_run_charges', 'follow_up_settings', 'head_refreshes', 'idempotency_keys', 'installation_pending_claims', 'interview_turns',
    'interview_session_holds', 'interview_sessions', 'invitations', 'machine_commands', 'machine_jobs', 'machine_login_requests', 'machine_orphan_snapshots',
    'machine_park_jobs', 'machine_snapshots', 'machine_usage_daily', 'managed_servers', 'machine_provider_credentials', 'memory_entry_evidence',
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
    'twin_issue_imports', 'twin_parity_checks', 'twin_two_repo_checks', 'repo_twins', 'vercel_connections', 'verify_deploy_orders', 'verify_rows',
    'verify_batches', 'verify_settings', 'webhook_deliveries', 'webhook_endpoints', 'work_item_approvals', 'work_item_corrections',
    'work_item_criteria_verifications', 'work_item_deps', 'work_item_driver_event_details', 'work_item_driver_events', 'work_item_follow_ups',
    'work_item_supersedes', 'work_item_transitions', 'agent_runs', 'runners', 'work_items', 'discussions', 'repos', 'installations', 'spec_versions',
    'account_members'
] $$;

-- Per action, the payload keys an audit row keeps after the purge (scalar values only; every other key, every nested value and every action not listed keeps nothing).
CREATE FUNCTION account_purge_payload_keys()
RETURNS jsonb
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$ SELECT '{
  "account.paused": ["before_status", "after_status"],
  "account.resumed": ["before_status", "after_status"],
  "account.delete_requested": ["due_at", "grace_days", "subscription"],
  "account.delete_cancelled": ["subscription", "reason"],
  "account.purged": ["users_removed"]
}'::jsonb $$;

CREATE FUNCTION account_purge_scrub(p_action text, p_payload jsonb, p_pseudo jsonb)
RETURNS jsonb
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE WHEN p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN NULL ELSE COALESCE((
    SELECT jsonb_object_agg(e.key, CASE WHEN jsonb_typeof(e.value) = 'string' AND p_pseudo ? lower(e.value #>> '{}') THEN to_jsonb(p_pseudo ->> lower(e.value #>> '{}')) ELSE e.value END)
      FROM jsonb_each(p_payload) e
     WHERE jsonb_typeof(e.value) IN ('string', 'number', 'boolean')
       AND e.key IN (SELECT jsonb_array_elements_text(public.account_purge_payload_keys() -> p_action))), '{}'::jsonb) END
$$;

-- ---- grants and row policies --------------------------------------------------------------------------------------------------------------------------

DO $$
DECLARE
  t   text;
  own text := $q$account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid$q$;
BEGIN
  FOREACH t IN ARRAY account_purge_tables() || ARRAY['task_claims', 'claim_fundings', 'claim_attestations'] LOOP
    EXECUTE format('GRANT SELECT (account_id) ON public.%I TO account_purger', t);
    IF t = ANY (account_purge_tables()) THEN
      EXECUTE format('GRANT DELETE ON public.%I TO account_purger', t);
    END IF;
    IF (SELECT relrowsecurity FROM pg_class WHERE oid = format('public.%I', t)::regclass) THEN
      EXECUTE format('CREATE POLICY account_purge_select ON public.%I FOR SELECT TO account_purger USING (%s)', t, own);
      IF t = ANY (account_purge_tables()) THEN
        EXECUTE format('CREATE POLICY account_purge_delete ON public.%I FOR DELETE TO account_purger USING (%s)', t, own);
      END IF;
    END IF;
  END LOOP;
END
$$;

GRANT USAGE ON SCHEMA public TO account_purger;

-- accounts: read the stamps, lock the row, stamp the purge.
GRANT SELECT (id, deletion_requested_at, deletion_due_at, purged_at, deleted_at) ON accounts TO account_purger;
GRANT UPDATE (deleted_at, purged_at, updated_at) ON accounts TO account_purger;
CREATE POLICY account_purge_select ON accounts FOR SELECT TO account_purger USING (id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid);
CREATE POLICY account_purge_update ON accounts FOR UPDATE TO account_purger
  USING (id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid) WITH CHECK (id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid);

-- users: delete only the former members of the account being purged (their ids are set by the function), and only ones with no other membership.
-- The membership read has to see every account's rows (that is the point of it), so it is limited to the two columns and to the function.
GRANT SELECT (id), DELETE ON users TO account_purger;
CREATE POLICY account_purge_select ON users FOR SELECT TO account_purger
  USING (id::text = ANY (string_to_array(NULLIF(current_setting('app.purge_user_ids', true), ''), ',')));
CREATE POLICY account_purge_delete ON users FOR DELETE TO account_purger
  USING (id::text = ANY (string_to_array(NULLIF(current_setting('app.purge_user_ids', true), ''), ',')));
GRANT SELECT (account_id, user_id) ON account_members TO account_purger;
CREATE POLICY account_purge_any_member ON account_members FOR SELECT TO account_purger USING (true);
GRANT SELECT (user_id) ON partner_members TO account_purger;
CREATE POLICY account_purge_any_partner_member ON partner_members FOR SELECT TO account_purger USING (true);

-- audit_log: pseudonymise the account's own rows and append the one account.purged row. No DELETE.
GRANT SELECT (account_id, actor, action, payload) ON audit_log TO account_purger;
GRANT UPDATE (actor, payload) ON audit_log TO account_purger;
GRANT INSERT (account_id, actor, action, payload) ON audit_log TO account_purger;
CREATE POLICY account_purge_select ON audit_log FOR SELECT TO account_purger USING (account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid);
CREATE POLICY account_purge_update ON audit_log FOR UPDATE TO account_purger
  USING (account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid AND action <> 'account.purged')
  WITH CHECK (account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid AND action <> 'account.purged');
CREATE POLICY account_purge_insert ON audit_log FOR INSERT TO account_purger
  WITH CHECK (account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid AND action = 'account.purged' AND actor = 'system:account_purge');

GRANT EXECUTE ON FUNCTION account_purge_tables(), account_purge_payload_keys(), account_purge_scrub(text, jsonb, jsonb) TO account_purger;
REVOKE ALL ON FUNCTION account_purge_tables(), account_purge_payload_keys(), account_purge_scrub(text, jsonb, jsonb) FROM PUBLIC; -- the repo revokes every non-trigger function from PUBLIC; only account_purge(uuid) and the purge role call these
GRANT EXECUTE ON FUNCTION runner_revoke_on_member_change_apply(uuid, uuid) TO account_purger; -- the delete trigger on account_members calls it as the deleting role; with the account's runners already gone it revokes and records nothing

-- ---- the guards that must let the purge through --------------------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION account_members_keep_an_owner()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  other_owners integer;
BEGIN
  IF pg_has_role(current_user, 'platform_ops', 'USAGE')
     OR current_user = 'account_purger'
     OR current_user = (
       SELECT pg_get_userbyid(relowner)
       FROM pg_class
       WHERE oid = 'public.account_members'::regclass
     )
  THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF OLD.role <> 'owner' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.role = 'owner' THEN
    RETURN NEW;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('account_members_keep_an_owner'), hashtext(OLD.account_id::text));

  SELECT count(*) INTO other_owners
  FROM (
    SELECT 1
    FROM account_members
    WHERE account_id = OLD.account_id
      AND role = 'owner'
      AND id <> OLD.id
    FOR UPDATE
  ) s;

  IF other_owners = 0 THEN
    RAISE EXCEPTION 'last owner: account % must keep at least one owner', OLD.account_id
      USING ERRCODE = '23514';
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

CREATE OR REPLACE FUNCTION runner_tables_platform_ops_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF session_user = 'platform_ops' AND pg_trigger_depth() = 1 AND current_user <> 'account_purger' THEN
    RAISE EXCEPTION '%: platform_ops may not write this table directly; use the runner_* functions', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION run_action_requests_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  -- Only the purge's own DELETE of the account's requests (accepted and claimed ones included) is let through, and only for this one role.
  IF current_user = 'account_purger' AND TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'run_action_requests: platform_ops may not write directly' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (SELECT rolsuper FROM pg_roles WHERE rolname = session_user) THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'accepted' OR NEW.attempts <> 0 THEN
      RAISE EXCEPTION 'run_action_requests: a request is inserted as accepted with no attempts' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NOT ((OLD.state, NEW.state) IN (('accepted', 'claimed'), ('claimed', 'claimed'), ('claimed', 'accepted'),
                                        ('claimed', 'done'), ('claimed', 'refused'), ('claimed', 'failed'))) THEN
      RAISE EXCEPTION 'run_action_requests: illegal transition % -> %', OLD.state, NEW.state USING ERRCODE = 'check_violation';
    END IF;
  ELSIF OLD.state IN ('accepted', 'claimed') THEN
    RAISE EXCEPTION 'run_action_requests: a live request is never deleted' USING ERRCODE = 'check_violation';
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;

-- ---- the purge ---------------------------------------------------------------------------------------------------------------------------------------------

GRANT CREATE ON SCHEMA public TO account_purger;

CREATE FUNCTION account_purge(p_account_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  a          record;
  t          text;
  uid        uuid;
  member_ids uuid[];
  pseudo     jsonb;
  n          bigint;
  removed    int := 0;
BEGIN
  IF p_account_id IS NULL THEN
    RETURN 'not_found';
  END IF;
  -- The lock the request and the cancel take (billing/accountDeletion.ts), so a cancel and a purge cannot interleave.
  PERFORM pg_advisory_xact_lock(hashtextextended('account-delete:' || p_account_id::text, 0));
  PERFORM set_config('app.purge_account_id', p_account_id::text, true);

  SELECT id, deletion_requested_at, deletion_due_at, purged_at INTO a FROM accounts WHERE id = p_account_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;
  IF a.purged_at IS NOT NULL THEN
    RETURN 'already_purged';
  END IF;
  -- Derived from the stamps as they are now: a cancelled request has none, and a window still running is not past.
  IF a.deletion_requested_at IS NULL OR a.deletion_due_at IS NULL OR NOT (a.deletion_due_at < now()) THEN
    RETURN 'not_due';
  END IF;

  IF EXISTS (SELECT 1 FROM task_claims WHERE account_id = p_account_id)
     OR EXISTS (SELECT 1 FROM claim_fundings WHERE account_id = p_account_id)
     OR EXISTS (SELECT 1 FROM claim_attestations WHERE account_id = p_account_id) THEN
    RAISE EXCEPTION 'account_purge: account % holds claim records, which are kept as append-only evidence', p_account_id
      USING ERRCODE = 'restrict_violation';
  END IF;

  SELECT COALESCE(array_agg(DISTINCT user_id), '{}') INTO member_ids FROM account_members WHERE account_id = p_account_id;
  PERFORM set_config('app.purge_user_ids', array_to_string(member_ids, ','), true);

  FOREACH t IN ARRAY account_purge_tables() LOOP
    EXECUTE format('DELETE FROM public.%I WHERE account_id = $1', t) USING p_account_id;
  END LOOP;

  FOREACH uid IN ARRAY member_ids LOOP
    BEGIN
      DELETE FROM users u WHERE u.id = uid
         AND NOT EXISTS (SELECT 1 FROM account_members m WHERE m.user_id = uid)
         AND NOT EXISTS (SELECT 1 FROM partner_members p WHERE p.user_id = uid);
      GET DIAGNOSTICS n = ROW_COUNT;
      removed := removed + n::int;
    EXCEPTION WHEN foreign_key_violation THEN
      NULL; -- an older row of another account still names this person: the row stays, and so does its reason
    END;
  END LOOP;

  SELECT COALESCE(jsonb_object_agg(k, gen_random_uuid()::text), '{}'::jsonb) INTO pseudo FROM (
    SELECT lower(actor) AS k FROM audit_log
     WHERE account_id = p_account_id AND actor ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    UNION SELECT m::text FROM unnest(member_ids) m) s;
  UPDATE audit_log SET actor = COALESCE(pseudo ->> lower(actor), actor), payload = account_purge_scrub(action, payload, pseudo)
   WHERE account_id = p_account_id;
  INSERT INTO audit_log (account_id, actor, action, payload)
  VALUES (p_account_id, 'system:account_purge', 'account.purged', jsonb_build_object('users_removed', removed));

  UPDATE accounts SET deleted_at = COALESCE(deleted_at, now()), purged_at = now(), updated_at = now() WHERE id = p_account_id;
  RETURN 'purged';
END;
$$;
REVOKE ALL ON FUNCTION account_purge(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION account_purge(uuid) TO platform_ops;
ALTER FUNCTION account_purge(uuid) OWNER TO account_purger;

REVOKE CREATE ON SCHEMA public FROM account_purger;

INSERT INTO reconcile_jobs (name, interval_seconds) VALUES ('account_purge', 86400) ON CONFLICT (name) DO NOTHING;
