-- D#587 PR B: "Apply engine updates automatically", a per-project setting, off by default. Numbered 1206 (claimed in migration-claims.md); re-check against main's highest right before merging.
--
--   engine_update_auto_apply  one row per project that has ever had the setting touched: enabled (false until a person turns it on), who set it last (the audit actor of every automatic merge) and when.
--                             No row means off. Turning it off is an UPDATE to enabled = false, so the person who set it and when stay on record. Row security on account_id and an active account; app_user reads;
--                             only an owner or admin on a session (engine_bridge_may_configure(), 1027) may insert or update, and set_by must be that signed-in person (the automatic merge's audit actor cannot be named by anyone else). The write check also joins account_members for that same person as owner or admin, in the policy text itself (partners-isolation guard: a policy naming app.user_id must show its membership join). The row goes with its project (ON DELETE CASCADE) and with the account (purge).
--   account_purge_tables() is restated (1200's list, the newest, plus this table; same attributes) and account_purger gets the grants and the two row policies 1185 gave every other table.
--   No audit function is touched: a change is recorded as 'engine_bridge.settings_changed' (kind auto_update_on / auto_update_off), an automatic merge as 'engine_command.issued' (kind auto_update_merge).
-- Expand-only. Rollback: DROP TABLE engine_update_auto_apply; restate account_purge_tables() from 1200.

CREATE TABLE engine_update_auto_apply (
  account_id uuid        NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  repo_id    uuid        NOT NULL,
  enabled    boolean     NOT NULL DEFAULT false,
  set_by     uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, repo_id),
  FOREIGN KEY (account_id, repo_id) REFERENCES repos (account_id, id) ON DELETE CASCADE
);

ALTER TABLE engine_update_auto_apply ENABLE ROW LEVEL SECURITY;
ALTER TABLE engine_update_auto_apply FORCE ROW LEVEL SECURITY;
REVOKE ALL ON engine_update_auto_apply FROM PUBLIC;

CREATE POLICY tenant_select ON engine_update_auto_apply FOR SELECT TO app_user
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
         AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid)));
CREATE POLICY configure_insert ON engine_update_auto_apply FOR INSERT TO app_user
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid AND (SELECT engine_bridge_may_configure())
              AND set_by = NULLIF(current_setting('app.user_id', true), '')::uuid
              AND EXISTS (SELECT 1 FROM account_members m WHERE m.account_id = engine_update_auto_apply.account_id
                          AND m.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND m.role IN ('owner', 'admin')));
CREATE POLICY configure_update ON engine_update_auto_apply FOR UPDATE TO app_user
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid AND (SELECT engine_bridge_may_configure()))
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid AND (SELECT engine_bridge_may_configure())
              AND set_by = NULLIF(current_setting('app.user_id', true), '')::uuid
              AND EXISTS (SELECT 1 FROM account_members m WHERE m.account_id = engine_update_auto_apply.account_id
                          AND m.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND m.role IN ('owner', 'admin')));

GRANT SELECT ON engine_update_auto_apply TO app_user;
GRANT INSERT (account_id, repo_id, enabled, set_by) ON engine_update_auto_apply TO app_user;
GRANT UPDATE (enabled, set_by, updated_at) ON engine_update_auto_apply TO app_user;

-- ---- the purge (1200's list with this table added; same attributes) ---------------------------------------------------------------------------------------------------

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
  FOREACH t IN ARRAY ARRAY['engine_update_auto_apply'] LOOP
    EXECUTE format('GRANT SELECT (account_id) ON public.%I TO account_purger', t);
    EXECUTE format('GRANT DELETE ON public.%I TO account_purger', t);
    EXECUTE format('CREATE POLICY account_purge_select ON public.%I FOR SELECT TO account_purger USING (%s)', t, own);
    EXECUTE format('CREATE POLICY account_purge_delete ON public.%I FOR DELETE TO account_purger USING (%s)', t, own);
  END LOOP;
END
$$;
