-- D#6 (M4): following up licence checkouts.
--
--   machine_checkouts          gains `ended_as` (how a session that made no licence ended: never asked about again) and `checked_at` (when the regular check last looked).
--   machine_checkout_accounts  one row per account that pressed Buy: a short lease, so one request of an account talks to the payment provider at a time without holding a database transaction, and the
--                              number of presses in the running hour.
--   machine_payment_problems   a payment that arrived and made no licence, or a session whose state the provider does not tell (it blocks the account until `resolved_at` is set). Ids only. It outlives the account (no foreign key, not purged), so the money is not forgotten. `told_at` is when our operator
--                              was told; `resolved_at` is set by the person who has dealt with it.
--
-- The check runs as the reconcile job `machine_checkout_check`, every 15 minutes.
-- Expand-only: two new tables, two new columns, account_purge_tables() restated with 'machine_checkout_accounts' added.
-- Rollback: delete the job row, drop the two tables and the two columns, restate account_purge_tables() as 1282 left it.

ALTER TABLE machine_checkouts
  ADD COLUMN ended_as text NULL CONSTRAINT machine_checkouts_ended_check CHECK (ended_as IN ('expired', 'payment_failed', 'reversed', 'account_closed')),
  ADD COLUMN checked_at timestamptz NULL,
  ADD COLUMN unreadable_since timestamptz NULL,
  ADD COLUMN payment_pending_at timestamptz NULL;
CREATE INDEX machine_checkouts_unsettled_idx ON machine_checkouts (checked_at) WHERE licence_id IS NULL AND ended_as IS NULL;
GRANT UPDATE (ended_as, checked_at, unreadable_since, payment_pending_at) ON machine_checkouts TO platform_ops;

CREATE TABLE machine_checkout_accounts (
  account_id    uuid PRIMARY KEY REFERENCES accounts (id) ON DELETE CASCADE,
  lease         uuid NULL,
  lease_until   timestamptz NULL,
  window_start  timestamptz NOT NULL DEFAULT now(),
  presses       integer NOT NULL DEFAULT 0
);

CREATE TABLE machine_payment_problems (
  session_id         text PRIMARY KEY,
  account_id         uuid NOT NULL,
  payment_intent_id  text NULL,
  reason             text NOT NULL CONSTRAINT machine_payment_problems_reason_check CHECK (reason IN ('reversed', 'account_closed', 'unreadable')),
  created_at         timestamptz NOT NULL DEFAULT now(),
  told_at            timestamptz NULL,
  resolved_at        timestamptz NULL
);

ALTER TABLE machine_checkout_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE machine_checkout_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_ops_full_access ON machine_checkout_accounts TO platform_ops USING (true) WITH CHECK (true);
ALTER TABLE machine_payment_problems ENABLE ROW LEVEL SECURITY;
ALTER TABLE machine_payment_problems FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_ops_full_access ON machine_payment_problems TO platform_ops USING (true) WITH CHECK (true);

REVOKE ALL ON machine_checkout_accounts, machine_payment_problems FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE (lease, lease_until, window_start, presses) ON machine_checkout_accounts TO platform_ops;
-- An `unreadable` row is taken away again once the state is known, and a payment that then made no licence takes its place.
GRANT SELECT, INSERT, DELETE, UPDATE (reason, payment_intent_id, created_at, told_at, resolved_at) ON machine_payment_problems TO platform_ops;

-- A person's own purchases go into their account export: the account reads these columns of its own rows, and no provider id.
GRANT SELECT (account_id, kind, people_included, licence_id, ended_as, created_at) ON machine_checkouts TO app_user;
CREATE POLICY tenant_select ON machine_checkouts FOR SELECT TO app_user
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
         AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid)));

SELECT verify_attach_guard('machine_checkout_accounts');
SELECT verify_attach_guard('machine_payment_problems');

INSERT INTO reconcile_jobs (name, interval_seconds) VALUES ('machine_checkout_check', 900) ON CONFLICT (name) DO NOTHING;

-- account_purge (1185): 1282's list (the newest) restated whole. The grants and row policies 1185's loop would have made are added here.
CREATE OR REPLACE FUNCTION account_purge_tables()
RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$ SELECT ARRAY['sandbox_leftover_snapshots', 'verify_changes',
    'aap_provisioner_tokens', 'account_features', 'account_wallpaper_attempts', 'account_wallpapers', 'account_interview_settings', 'account_notices', 'account_runner_concurrency', 'account_surfaces',
    'action_approvals', 'aap_instances', 'action_rules', 'agent_run_idempotency_keys', 'api_tokens', 'app_audit', 'app_backends', 'app_blob_refs',
    'app_bridge_calls', 'app_relay_calls', 'app_install_secrets', 'app_submissions', 'app_listings', 'publisher_terms_acceptances', 'app_installs', 'app_model_limits', 'app_versions', 'approval_envelopes', 'apps', 'ask_routes', 'assistant_conversation_holds',
    'assistant_conversations', 'assistant_link_codes', 'attestations', 'billing_tax_notice_episodes', 'board_listings', 'board_repo_settings', 'branch_cleanups',
    'build_concurrency_settings', 'capacity_queue', 'claims', 'context_budget_overrides', 'context_rules', 'decision_ask_settings', 'decision_settings',
    'discovery_analyses', 'discovery_runs', 'discovery_settings', 'discussion_comments', 'discussion_counters', 'discussion_revisions', 'domain_events',
    'engine_agent_usage', 'engine_agents', 'engine_asks', 'engine_bridge_repos', 'engine_bridge_settings', 'engine_commands', 'engine_decision_answers',
    'engine_decisions', 'engine_events', 'engine_gate_receipts', 'engine_lanes', 'engine_notify_prefs', 'engine_operate_queue', 'engine_plan_chunks',
    'engine_plan_snapshots', 'engine_repo_controls', 'engine_repo_quota', 'engine_runner_bridges', 'engine_session_gaps', 'engine_session_leases',
    'engine_sessions', 'engine_update_auto_apply', 'engine_updates', 'engine_watch_leases', 'env_builds', 'env_secret_access', 'env_secret_refs', 'env_versions', 'envelope_margin_settings',
    'envelope_pause_asks', 'envelope_run_charges', 'follow_up_settings', 'head_refreshes', 'idempotency_keys', 'installation_pending_claims', 'interview_turns',
    'interview_session_holds', 'interview_sessions', 'invitations', 'machine_commands', 'twin_create_requests', 'machine_jobs', 'machine_login_requests', 'machine_orphan_snapshots',
    'machine_park_jobs', 'machine_snapshots', 'machine_usage_daily', 'managed_servers', 'machine_checkout_accounts', 'machine_checkouts', 'machine_licences', 'machine_provider_credentials', 'memory_entry_local_deletes', 'memory_sync_notices', 'memory_entry_evidence',
    'memory_entry_opens', 'memory_entries', 'merge_conflict_rounds', 'merge_queue_entries', 'model_connections', 'notify_deliveries', 'onboarding_previews',
    'onboarding_tracks', 'parked_work_items', 'partner_escalations', 'plan_notice_acks', 'plan_writeback_merges', 'plan_writeback_receipts',
    'plan_writeback_settings', 'plan_writebacks', 'plane_merge_orders', 'plane_parity_checks', 'plane_push_attempts', 'plane_pushes', 'platform_invariant_alerts', 'platform_ref_pushes', 'pr_slot_reconciles', 'project_drafts', 'project_placements', 'project_seeded_rows', 'project_setups',
    'proposal_claims', 'proposal_evidence', 'proposal_intake_events', 'proposals', 'plan_tasks', 'plan_milestones', 'plan_imports', 'repo_context_maps',
    'repo_context_settings', 'repo_github_identity', 'repo_instruction_files', 'repo_local_review_optins', 'repo_merge_leases', 'repo_pairing',
    'repo_runner_sandbox_allowances', 'reversal_compensations', 'receipt_reviews', 'decision_receipts', 'role_settings', 'run_action_requests', 'run_checks', 'run_context_figure',
    'run_context_inputs', 'run_context_item_sources', 'run_context_ledger', 'run_events', 'run_handoffs', 'run_limits', 'run_log_readers', 'run_receipt_counts',
    'runner_capabilities', 'runner_capacity', 'runner_claim_stamps', 'runner_device_attempts', 'runner_device_codes', 'runner_facts', 'runner_git_first_clones',
    'runner_git_full_clones', 'runner_git_upload_pack_bytes', 'runner_link_facts', 'runner_plan_asks', 'decision_asks', 'runner_plan_consents',
    'runner_provisioning_tokens', 'runner_registration_codes', 'runner_request_nonces', 'runner_run_usage', 'runner_sandbox_reports', 'runner_sandbox_status',
    'runner_sandboxes', 'runner_settings', 'sandbox_commands', 'sandbox_inventory', 'sandbox_reaps', 'setup_requests', 'site_versions',
    'sitekit_checkout_sessions', 'sitekit_entitlements', 'sitekit_previews', 'spec_corrections', 'spend_reservations', 'start_gate',
    'state_carry_chunks', 'state_carries', 'machine_cleanups', 'stream_leases', 'sync_passes', 'sites',
    'twin_issue_imports', 'twin_parity_checks', 'twin_leak_findings', 'twin_two_repo_checks', 'repo_twins', 'vercel_connections', 'vercel_oauth_states', 'verify_deploy_orders', 'verify_person_answers', 'verify_rows',
    'verify_batches', 'verify_settings', 'webhook_deliveries', 'webhook_endpoints', 'work_item_approvals', 'work_item_corrections',
    'work_item_criteria_verifications', 'work_item_deps', 'work_item_driver_event_details', 'work_item_driver_events', 'work_item_follow_ups',
    'work_item_supersedes', 'work_item_closings', 'work_item_transitions', 'agent_runs', 'runners', 'work_items', 'discussions', 'repos', 'installations', 'spec_versions',
    'account_members'
] $$;

GRANT SELECT (account_id) ON machine_checkout_accounts TO account_purger;
GRANT DELETE ON machine_checkout_accounts TO account_purger;
CREATE POLICY account_purge_select ON machine_checkout_accounts FOR SELECT TO account_purger
  USING (account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid);
CREATE POLICY account_purge_delete ON machine_checkout_accounts FOR DELETE TO account_purger
  USING (account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid);
