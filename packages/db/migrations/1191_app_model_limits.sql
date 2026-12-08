-- Forge artifact model call (D#934 AR-05): the account owner's limits for one app's `model.call`, in place of the fixed figures AR-04 shipped.
--
--   app_model_limits(account_id, app_id, daily_calls, per_minute, max_output_tokens, max_input_bytes, updated_by, updated_at)
--       One row per app, keyed on the APP and not on the install, so an uninstall and reinstall (a new app_installs.id) keeps the setting, and the 24-hour count
--       (1182, also keyed on the app) keeps counting. No row means the built-in defaults (packages/api/src/appBridge/modelCaps.ts: 20 a day, 10 a minute, 2048 tokens,
--       32 KB). Deleted with the app.
--   The hard ceilings are CHECKs, so no caller of any kind can store a figure above them: 500 a day, 60 a minute, 8192 output tokens, 128 KB of input.
--   Reads: any member of the account (the row is the account's own). Writes: only a person whose membership in the account is `owner`, on a session (a token principal
--   sets app.token_id and is refused), checked by the row policy itself and not only by the route, so a member or admin that reaches the table by any path cannot raise
--   a cap. app_user can write only the four figures and updated_by; account_id and app_id never change.
--
-- app_user cannot read `apps` (the catalogue is reached through definer functions only), so the policy cannot check that the app is the account's own: the route does, through the
-- catalogue's list. The key is (account, app), so a row naming another account's app id changes nothing for that account (the bridge reads only its own account's rows).
--
-- The table is plain and owned by the migration role; the restated reserve function (end of file) needs a neon-shape entry for the definer's new SELECT.
--   app_bridge_reserve_model_call (1182) is restated below so the database is the single authority for the daily cap: inside the advisory lock it reads the app's row from
--   app_model_limits and uses that figure; the `p_cap` argument is only the figure for an app with no row (the built-in default). Lowering a cap therefore applies to the next
--   reservation even for a call that read the old figure earlier. The function keeps 1182's signature, owner and grants; app_bridge_definer gains SELECT on the new table.
--
-- account_purge_tables() (1185) is restated whole at the end of the file with app_model_limits added, and account_purger gets its account_id read, DELETE and the two
-- account_purge_* policies on the table, so a purge empties the owner's limits too (the inventory test fails for an account_id table the purge does not name).
--
-- Expand-only. Rollback: restore 1182's body of app_bridge_reserve_model_call; DROP FUNCTION app_model_limits_may_set(); DROP TABLE app_model_limits;
-- restate account_purge_tables() from 1185 without app_model_limits.

CREATE TABLE app_model_limits (
  account_id        uuid        NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  app_id            uuid        NOT NULL REFERENCES apps (id) ON DELETE CASCADE,
  daily_calls       integer     NOT NULL CHECK (daily_calls BETWEEN 1 AND 500),
  per_minute        integer     NOT NULL CHECK (per_minute BETWEEN 1 AND 60),
  max_output_tokens integer     NOT NULL CHECK (max_output_tokens BETWEEN 1 AND 8192),
  max_input_bytes   integer     NOT NULL CHECK (max_input_bytes BETWEEN 1 AND 131072),
  updated_by        uuid,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, app_id)
);

ALTER TABLE app_model_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_model_limits FORCE ROW LEVEL SECURITY;

-- plpgsql, so current_member_role (0005) is looked up when the policy runs, as engine_bridge_may_configure (1027) does.
CREATE FUNCTION app_model_limits_may_set() RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RETURN COALESCE(current_member_role(), '') = 'owner' AND COALESCE(NULLIF(current_setting('app.token_id', true), ''), '') = '';
END;
$$;
REVOKE ALL ON FUNCTION app_model_limits_may_set() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_model_limits_may_set() TO app_user;

GRANT SELECT ON app_model_limits TO app_user;
GRANT INSERT (account_id, app_id, daily_calls, per_minute, max_output_tokens, max_input_bytes, updated_by) ON app_model_limits TO app_user;
GRANT UPDATE (daily_calls, per_minute, max_output_tokens, max_input_bytes, updated_by, updated_at) ON app_model_limits TO app_user;
GRANT DELETE ON app_model_limits TO app_user;

CREATE POLICY tenant_isolation ON app_model_limits FOR SELECT TO app_user
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY owner_insert ON app_model_limits FOR INSERT TO app_user
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid AND (SELECT app_model_limits_may_set()));
CREATE POLICY owner_update ON app_model_limits FOR UPDATE TO app_user
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid AND (SELECT app_model_limits_may_set()))
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid AND (SELECT app_model_limits_may_set()));
CREATE POLICY owner_delete ON app_model_limits FOR DELETE TO app_user
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid AND (SELECT app_model_limits_may_set()));

-- ---- the reservation reads the cap itself ----------------------------------------------------------------------------------------------------------

GRANT SELECT ON app_model_limits TO app_bridge_definer;
CREATE POLICY app_bridge_definer_select ON app_model_limits FOR SELECT TO app_bridge_definer USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

-- Ownership bracket as in 1182: the migration role takes the definer role for the DROP and the ALTER OWNER, and gives it back.
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'app_bridge_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on app_bridge_definer; cannot ALTER FUNCTION ... OWNER TO it';
    END IF;
    GRANT app_bridge_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
  GRANT CREATE ON SCHEMA public TO app_bridge_definer;
END
$$;
DROP FUNCTION app_bridge_reserve_model_call(uuid, uuid, text, text, integer);
CREATE FUNCTION app_bridge_reserve_model_call(p_user uuid, p_install uuid, p_bundle text, p_op text, p_cap integer)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  aid uuid;
  nm text;
  n integer;
  lim integer;
  rid bigint;
BEGIN
  IF acct IS NULL THEN RAISE EXCEPTION 'app_bridge_reserve_model_call: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  IF p_user IS NULL THEN RAISE EXCEPTION 'app_bridge_reserve_model_call: no user' USING ERRCODE = 'invalid_parameter_value'; END IF;
  IF p_op IS NULL OR char_length(p_op) NOT BETWEEN 3 AND 64 OR p_op !~ '^[a-z][a-z_]*(\.[A-Za-z][A-Za-z_]*)+$' THEN
    RAISE EXCEPTION 'app_bridge_reserve_model_call: invalid op' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_cap IS NULL OR p_cap < 1 THEN RAISE EXCEPTION 'app_bridge_reserve_model_call: invalid cap' USING ERRCODE = 'invalid_parameter_value'; END IF;
  SELECT a.id, a.name INTO aid, nm FROM public.app_installs i JOIN public.apps a ON a.id = i.app_id AND a.account_id = acct WHERE i.id = p_install AND i.account_id = acct;
  IF aid IS NULL THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('app_bridge_reserve:' || acct::text || ':' || aid::text || ':' || p_op, 0));
  -- The owner's figure, read under the lock: it wins over the argument, which is only the default for an app with no row. Other ops keep the argument.
  lim := p_cap;
  IF p_op = 'model.call' THEN
    SELECT l.daily_calls INTO lim FROM public.app_model_limits l WHERE l.account_id = acct AND l.app_id = aid;
    IF lim IS NULL THEN lim := p_cap; END IF;
  END IF;
  SELECT count(*)::integer INTO n FROM public.app_bridge_calls c
    WHERE c.account_id = acct AND c.app_id = aid AND c.op = p_op AND c.phase = 'dispatched' AND c.at > now() - interval '24 hours';
  IF n >= lim THEN RETURN NULL; END IF;
  INSERT INTO public.app_bridge_calls (account_id, user_id, app_id, install_id, app_name, bundle_sha256, op, phase, outcome)
  VALUES (acct, p_user, aid, p_install, nm, p_bundle, p_op, 'dispatched', 'started') RETURNING id INTO rid;
  RETURN rid;
END $$;
REVOKE ALL ON FUNCTION app_bridge_reserve_model_call(uuid, uuid, text, text, integer) FROM PUBLIC;
ALTER FUNCTION app_bridge_reserve_model_call(uuid, uuid, text, text, integer) OWNER TO app_bridge_definer;
GRANT EXECUTE ON FUNCTION app_bridge_reserve_model_call(uuid, uuid, text, text, integer) TO app_user, platform_ops;
REVOKE CREATE ON SCHEMA public FROM app_bridge_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE app_bridge_definer FROM CURRENT_USER;
  END IF;
END
$$;

-- ---- the account purge (1185) must empty the new table ----------------------------------------------------------------------------------------------
-- Restated whole from 1185's body (no migration between 1185 and this one changes it), with app_model_limits added before apps (its foreign key cascades, but the purge names every account_id table). It has an account_id column, so the inventory test fails for a table the purge does not name; account_purger gets its account_id read, DELETE and the two account_purge_* policies on it.
-- The owner and ACL of the function stay as 1185 left them (CREATE OR REPLACE keeps both).
CREATE OR REPLACE FUNCTION account_purge_tables()
RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$ SELECT ARRAY[
    'aap_provisioner_tokens', 'account_features', 'account_interview_settings', 'account_notices', 'account_runner_concurrency', 'account_surfaces',
    'action_approvals', 'aap_instances', 'action_rules', 'agent_run_idempotency_keys', 'api_tokens', 'app_audit', 'app_backends', 'app_blob_refs',
    'app_bridge_calls', 'app_relay_calls', 'app_install_secrets', 'app_installs', 'app_model_limits', 'app_versions', 'approval_envelopes', 'apps', 'ask_routes', 'assistant_conversation_holds',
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

GRANT SELECT (account_id) ON app_model_limits TO account_purger;
GRANT DELETE ON app_model_limits TO account_purger;
CREATE POLICY account_purge_select ON app_model_limits FOR SELECT TO account_purger USING (account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid);
CREATE POLICY account_purge_delete ON app_model_limits FOR DELETE TO account_purger USING (account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid);
