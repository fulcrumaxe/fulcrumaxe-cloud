-- D#6 (M4): what buying a licence needs remembered.
--
--   machine_checkouts          one row per Checkout Session our server made for a licence: the account, the kind, the price and the number of people offered at that moment. The webhook finds the account
--                              through this row, never through anything the payment provider sends back. `payment_intent_id` and `licence_id` are written when the payment arrives.
--   machine_payment_reversals  a payment that was refunded in full or disputed, by payment intent. Kept so that a payment told about AFTER its refund makes no licence. It names no account.
--   machine_payment_disputes   one row per dispute, by the provider's dispute id: which payment, and whether it is open, won or lost. It names no account. It tells a replayed event from a new dispute,
--                              and a licence is not given again (1281's regrant) while any dispute of that purchase is open or lost: a trigger below refuses it.
--
-- platform_ops writes all three (the checkout and the webhook); no account reads either. Licences are still written only by 1281's functions.
-- Expand-only: three new tables, one trigger on machine_licences, account_purge_tables() restated with 'machine_checkouts' added before 'machine_licences', which its rows name.
-- Rollback: drop the trigger and its function, drop the three tables and restate account_purge_tables() as 1280 left it.

CREATE TABLE machine_checkouts (
  session_id         text PRIMARY KEY,
  account_id         uuid NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  kind               text NOT NULL CONSTRAINT machine_checkouts_kind_check CHECK (kind IN ('personal', 'business')),
  price_id           text NOT NULL,
  people_included    integer NOT NULL CONSTRAINT machine_checkouts_people_check CHECK (people_included >= 1),
  payment_intent_id  text NULL,
  licence_id         uuid NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (account_id, licence_id) REFERENCES machine_licences (account_id, id)
);
CREATE INDEX machine_checkouts_account_idx ON machine_checkouts (account_id, created_at);
CREATE UNIQUE INDEX machine_checkouts_payment_intent_idx ON machine_checkouts (payment_intent_id) WHERE payment_intent_id IS NOT NULL;

CREATE TABLE machine_payment_reversals (
  payment_intent_id  text NOT NULL,
  cause              text NOT NULL CONSTRAINT machine_payment_reversals_cause_check CHECK (cause IN ('refund', 'dispute')),
  created_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (payment_intent_id, cause)
);

CREATE TABLE machine_payment_disputes (
  dispute_id         text PRIMARY KEY,
  payment_intent_id  text NOT NULL,
  status             text NOT NULL CONSTRAINT machine_payment_disputes_status_check CHECK (status IN ('open', 'won', 'lost')),
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX machine_payment_disputes_intent_idx ON machine_payment_disputes (payment_intent_id);

ALTER TABLE machine_payment_disputes ENABLE ROW LEVEL SECURITY;
ALTER TABLE machine_payment_disputes FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_ops_full_access ON machine_payment_disputes TO platform_ops USING (true) WITH CHECK (true);
REVOKE ALL ON machine_payment_disputes FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE (status) ON machine_payment_disputes TO platform_ops;
SELECT verify_attach_guard('machine_payment_disputes');

ALTER TABLE machine_checkouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE machine_checkouts FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_ops_full_access ON machine_checkouts TO platform_ops USING (true) WITH CHECK (true);
ALTER TABLE machine_payment_reversals ENABLE ROW LEVEL SECURITY;
ALTER TABLE machine_payment_reversals FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_ops_full_access ON machine_payment_reversals TO platform_ops USING (true) WITH CHECK (true);

REVOKE ALL ON machine_checkouts, machine_payment_reversals FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE (payment_intent_id, licence_id) ON machine_checkouts TO platform_ops;
GRANT SELECT, INSERT ON machine_payment_reversals TO platform_ops;

-- A purchase is never part of a verification run: both tables get the guard every table has (1244).
SELECT verify_attach_guard('machine_checkouts');
SELECT verify_attach_guard('machine_payment_reversals');

-- A licence given in another's place (1281's regrant) is refused while a dispute of that purchase is open or was lost. The trigger runs as the regrant function's owner, which reads only the columns named
-- here. The lock is the webhook's lock for that payment, so a dispute that arrives at the same moment either is seen here or finds the new licence and takes it back.
GRANT SELECT (licence_id, payment_intent_id) ON machine_checkouts TO machine_licence_writer;
CREATE POLICY machine_licence_writer_reads ON machine_checkouts FOR SELECT TO machine_licence_writer USING (true);
GRANT SELECT (payment_intent_id, status) ON machine_payment_disputes TO machine_licence_writer;
CREATE POLICY machine_licence_writer_reads ON machine_payment_disputes FOR SELECT TO machine_licence_writer USING (true);

CREATE FUNCTION machine_licence_no_open_dispute() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_intent text;
BEGIN
  SELECT c.payment_intent_id INTO v_intent FROM public.machine_checkouts c WHERE c.licence_id = NEW.replaces_id;
  IF v_intent IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('machine_payment:' || v_intent));
    IF EXISTS (SELECT 1 FROM public.machine_payment_disputes d WHERE d.payment_intent_id = v_intent AND d.status <> 'won') THEN
      RAISE EXCEPTION 'machine_licence_regrant: a dispute of that purchase is still open or was lost' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER machine_licences_no_open_dispute BEFORE INSERT ON machine_licences
  FOR EACH ROW WHEN (NEW.replaces_id IS NOT NULL) EXECUTE FUNCTION machine_licence_no_open_dispute();

-- account_purge (1185): 1280's list (the newest) restated whole. The grants and row policies 1185's loop would have made are added here.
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
    'machine_park_jobs', 'machine_snapshots', 'machine_usage_daily', 'managed_servers', 'machine_checkouts', 'machine_licences', 'machine_provider_credentials', 'memory_entry_local_deletes', 'memory_sync_notices', 'memory_entry_evidence',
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

GRANT SELECT (account_id) ON machine_checkouts TO account_purger;
GRANT DELETE ON machine_checkouts TO account_purger;
CREATE POLICY account_purge_select ON machine_checkouts FOR SELECT TO account_purger
  USING (account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid);
CREATE POLICY account_purge_delete ON machine_checkouts FOR DELETE TO account_purger
  USING (account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid);
