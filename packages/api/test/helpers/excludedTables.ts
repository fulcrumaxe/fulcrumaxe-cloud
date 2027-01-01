/**
 * PH-3.13 H6a: tables that hold an account's rows (or the sign-in user rows) and are deliberately NOT in the export.
 * A table is here for one of these reasons: it holds a credential, token, hash or key; it is a queue, lease, counter,
 * idempotency or rate-limit row (machinery, nothing a person typed); it is a runner, engine, machine or sandbox internal;
 * it is a copy of provider state (Stripe, GitHub) we can rebuild; it is partner or staff data of another party; or it holds
 * another person's address (invitations, `users.email`; the members entry reads only `users.github_login`). This is a first
 * cut for the privacy review (D#454 Q10), not a verdict: moving a table out of here is one manifest entry plus its columns.
 *
 * `account-export.pg.test.ts` fails when a table with an `account_id` column is in neither list, and when a name
 * here no longer exists, so a new table cannot ship unclassified and this list cannot rot.
 */
export const EXCLUDED_TABLES: readonly string[] = [
  // machine_checkout_accounts (D#6): the Buy button's lease and hourly press count, machinery nothing a person typed. The purchases themselves are exported (`machine_checkouts`).
  // machine_payment_problems (D#6): the operator's own list of payments that made no licence and sessions the provider does not tell of, with provider ids; it is our follow-up, kept past the account.
  // machine_purged_sessions (D#6): session and account id of a checkout still unfinished when its account was purged. It only exists once there is no account left to export.
  // engine_update_auto_apply (D#587 B): one on/off switch per project and who set it, a setting of the engine bridge rather than something a person wrote; it comes back off by default and is one click to set again.
  // twin_create_requests (D#845): the record of one private-twin create on a person's machine (the job, the machine, the steps and codes it reported), machinery; the twin it makes is exported as a twin.
  // account_wallpaper_attempts (D#955): the generation guard rows (counters and a lease), machinery nothing a person typed. The wallpapers table is exported as metadata only (no bytea, no digest).
  "twin_create_requests", "twin_two_repo_checks", "account_wallpaper_attempts", "twin_leak_findings", "aap_instances", "aap_provisioner_tokens", "account_features", "account_interview_settings", "account_notices",
  "account_runner_concurrency", "account_surfaces", "action_approvals", "agent_run_idempotency_keys",
  "api_tokens", "app_audit", "app_backends", "app_bridge_calls", "app_install_secrets", "app_model_limits", "app_relay_calls", "billing_tax_notice_episodes", "app_blob_refs", "approval_envelopes",
  "ask_routes", "assistant_conversation_holds", "assistant_conversations", "assistant_link_codes", "attestations",
  "board_listings", "board_repo_settings", "branch_cleanups", "build_concurrency_settings", "capacity_queue",
  "claim_attestations", "claim_fundings", "claims", "context_budget_overrides", "context_rules",
  "decision_ask_settings", "decision_asks", "decision_receipts", "discovery_analyses", "receipt_reviews",
  "discovery_runs", "discovery_settings", "discussion_counters", "domain_events",
  "engine_agent_usage", "engine_agents", "engine_asks", "engine_bridge_repos", "engine_bridge_settings",
  "engine_commands", "engine_decision_answers", "engine_decisions", "engine_events", "engine_gate_receipts",
  "engine_lanes", "engine_notify_prefs", "engine_operate_queue", "engine_plan_chunks", "engine_plan_snapshots",
  "engine_repo_controls", "engine_repo_quota", "engine_runner_bridges", "engine_session_gaps",
  "engine_session_leases", "engine_sessions", "engine_update_auto_apply", "engine_updates", "engine_watch_leases", "env_builds",
  "env_secret_access", "env_secret_refs", "env_versions", "envelope_margin_settings", "envelope_pause_asks",
  "envelope_run_charges", "follow_up_settings", "head_refreshes", "idempotency_keys", "installation_pending_claims",
  "interview_session_holds", "interview_turns", "invitations", "machine_checkout_accounts", "machine_cleanups", "machine_payment_problems", "machine_purged_sessions",
  "machine_commands", "machine_jobs", "machine_login_requests", "machine_orphan_snapshots", "machine_park_jobs",
  "machine_provider_credentials", "machine_snapshots", "machine_usage_daily", "managed_servers", 
  "memory_entry_evidence", "memory_entry_local_deletes", "memory_entry_opens", "memory_sync_notices", "merge_conflict_rounds", "merge_queue_entries", "notify_deliveries",
  "onboarding_previews", "onboarding_tracks", "parked_work_items", "partner_escalations", "plan_imports",
  "plan_notice_acks", "plan_writeback_merges", "plan_writeback_receipts",
  "plan_writeback_settings", "plan_writebacks", "plane_merge_orders", "plane_parity_checks", "plane_push_attempts",
  "plane_pushes", "platform_audit", "platform_invariant_alerts", "platform_ref_pushes", "pr_slot_reconciles",
  "project_placements", "project_seeded_rows", "project_setups", "proposal_claims",
  "proposal_evidence", "proposal_intake_events", "repo_context_maps", "repo_context_settings",
  "repo_github_identity", "repo_instruction_files", "repo_local_review_optins", "repo_merge_leases", "repo_pairing",
  "repo_runner_sandbox_allowances", "repo_twins", "reversal_compensations", "run_action_requests",
  "run_checks", "run_context_figure", "run_context_inputs", "run_context_item_sources", "run_context_ledger",
  "run_handoffs", "run_log_readers", "run_receipt_counts", "runner_capabilities", "runner_capacity",
  "runner_claim_stamps", "runner_device_attempts", "runner_device_codes", "runner_facts", "runner_git_first_clones",
  "runner_git_full_clones", "runner_git_upload_pack_bytes", "runner_link_facts", "runner_plan_asks",
  "runner_plan_consents", "runner_provisioning_tokens", "runner_registration_codes", "runner_request_nonces",
  "runner_run_usage", "runner_sandbox_reports", "runner_sandbox_status", "runner_sandboxes", "runner_settings",
  "runners", "sandbox_commands", "sandbox_inventory", "sandbox_leftover_snapshots", "sandbox_reaps", "setup_requests", "site_versions",
  "sitekit_checkout_sessions", "sitekit_entitlements", "sitekit_previews", "sites", "spec_corrections",
  "spend_reservations", "staff_audit_log", "start_gate", "state_carries", "state_carry_chunks",
  "stream_leases", "stripe_webhook_events", "support_access_log", "support_grants", "sync_passes", "task_claims",
  "twin_issue_imports", "twin_parity_checks", "users", "vercel_connections", "vercel_oauth_states", "verify_batches", "verify_changes",
  "verify_deploy_orders", "verify_rows","verify_settings", "webhook_deliveries", "webhook_endpoints",
  "work_item_approvals", "work_item_corrections", "work_item_criteria_verifications", "work_item_deps",
  "work_item_driver_event_details", "work_item_driver_events", "work_item_follow_ups", "work_item_supersedes",
  "work_item_transitions",
];

/**
 * Why the app tables that stay out are out (the other three, `apps`, `app_versions` and `app_installs`, are exported through
 * definer functions: migration 1179 and the `viaFunction` entries in the manifest).
 */
export const APP_EXCLUDED_REASONS: Readonly<Record<string, string>> = {
  app_install_secrets: "sealed secret values (bytea ciphertext): a credential, never exported",
  app_bridge_calls: "per-call outcome rows of the app bridge, kept 90 days (machinery, nothing a person typed)",
  app_backends: "runner-side desired state and generation of an app's backend: machine state rebuilt from the install",
  app_audit: "owner-action log of the catalogue (detail jsonb not vetted for export); the app records themselves are in the export, this log is not",
  app_model_limits: "the owner's model-call figures for an app (four numbers, bounded by ceilings): set again after a restore, like the engine bridge switches",
  app_blob_refs: "file listing duplicated in app_versions.files; bytes live in shared app_blobs",
};
