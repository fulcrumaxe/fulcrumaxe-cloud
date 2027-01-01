/**
 * The one rule for which error codes may appear in a log line or a stored error class. A code is kept only
 * when it is one of:
 *   - OUR code: a literal in OWN_ERROR_CODES (the codes our own classes throw; errorCodes.test.ts scans the
 *     tree and fails when a thrown literal is missing here),
 *   - a 5-character SQLSTATE (pg's `23505`),
 *   - a Node `ERR_*` code, or a POSIX errno (`ECONNRESET`),
 *   - a code on the short STRIPE_ERROR_CODES list.
 * Anything else becomes `other`. Upstream services put their own words in `code` and `reason` (a repository
 * or owner name is a valid-looking snake_case word), so an open "looks like a code" pattern is not a rule.
 */

/** Stored in place of a code that is not on the allowlist, and when an error carries no code at all. */
export const OTHER_ERROR_CODE = "other";

/** The class the database function writes once the per-hour cap on distinct classes is reached. */
export const OVERFLOW_ERROR_CODE = "error_overflow";

/** Codes our own classes throw (ApiError and its subclasses, DenyError reasons) plus the two reserved ones. */
export const OWN_ERROR_CODES: readonly string[] = [
  OTHER_ERROR_CODE,
  OVERFLOW_ERROR_CODE,
  "accept_required",
  "already_decided",
  "already_answered",
  "already_running",
  "already_subscribed",
  "forge_closed",
  "ambiguous_credentials",
  "apply_failed",
  "ask_no_run",
  "ask_receipt_mismatch",
  "runner_gone",
  "run_moved_on",
  "raise_over_budget",
  "raise_unavailable",
  "raise_conflict",
  "raise_stale",
  "raise_weekly",
  "ask_moved_on",
  "code_not_found",
  "code_gone",
  "code_unavailable",
  "invalid_pop",
  "slow_down",
  "runner_limit",
  "key_registered",
  "token_bound_elsewhere",
  // D#845 MC-4: quote and create a Hetzner Cloud server (the failure codes stamped on a failed row are the same words).
  "token_limit",
  // D#845 MC-9b2: the state carry's runner routes.
  "carry_refused",
  "carry_fetched",
  "carry_unreadable",
  "chunk_hash_mismatch",
  "machine_kek_unset",
  "not_configured",
  "not_connected",
  "credential_invalid",
  "price_changed",
  "price_unavailable",
  "unknown_size",
  "create_failed",
  "cleanup_failed",
  // D#845 MC-7: delete a server.
  "projects_placed",
  "server_creating",
  "project_removal_unavailable",
  "project_not_on_server",
  "server_deleting",
  "delete_failed",
  "credential_changed",
  "server_not_in_token_project",
  "credential_in_use",
  "leases_not_failed",
  "registration_timeout",
  // D#845 MC-7b: reboot, keep and delete an orphan.
  "not_an_orphan",
  "server_not_rebootable",
  "server_gone",
  // D#845 MC-6a1: park a server.
  "machine_offline",
  "park_in_progress",
  "park_too_late",
  "park_not_failed",
  "no_park",
  "server_not_parkable",
  "power_on_timeout",
  "machine_parking",
  // Bug 16: a start for a machine whose runner never listed the engine session capability.
  "machine_cannot_start",
  // D#601 memory sync: a restore for a machine whose runner never listed mem_restore_v1.
  "runner_cannot_restore",
  // D#845 MC-6b1: start a parked server.
  "unpark_in_progress",
  "unpark_not_failed",
  "no_unpark",
  "server_not_parked",
  "server_not_startable",
  "snapshot_missing",
  // D#587: SSH keys managed in the app; every server is made with one.
  "invalid_ssh_key",
  "ssh_key_exists",
  "ssh_key_limit",
  "ssh_key_in_use",
  "ssh_key_not_found",
  "server_key_missing",
  "ssh_key_missing",
  "hetzner_unauthorized",
  "hetzner_forbidden",
  "hetzner_resource_limit_exceeded",
  "hetzner_resource_unavailable",
  "hetzner_placement_error",
  "hetzner_rate_limit_exceeded",
  "hetzner_uniqueness_error",
  "hetzner_invalid_input",
  "hetzner_server_error",
  "server_outcome_unknown",
  "create_lock_lost",
  "workspaces_not_set",
  "workspaces_details_needed",
  "tailscale_key_invalid",
  "public_address_not_yet",
  "tunnel_not_set",
  "public_address_failed",
  "public_address_elsewhere",
  "hetzner_refused",
  "hetzner_protected",
  "public_address_full",
  "public_address_account_full",
  "public_address_daily_limit",
  "public_address_unnamed",
  "address_not_waiting",
  "address_retry_soon",
  "address_busy",
  "address_refused_wait",
  "address_refused_limit",
  "address_no_more",
  "licence_bought",
  "licence_ended",
  "licence_ends",
  "licence_service_setup",
  "licence_too_large",
  "installations_full",
  "licence_free_place",
  "licence_service_busy",
  "licence_service_refused",
  "licence_service_unavailable",
  "licence_taken_back",
  "licence_text_changed",
  "licence_needed",
  "payment_uncertain",
  "payment_held",
  "licence_people",
  "licence_servers",
  "address_no_certificate",
  "address_old_certificates",
  "owner_code_invalid",
  "server_too_small",
  "server_wrong_kind",
  "hetzner_unavailable",
  "hetzner_not_found",
  "hetzner_locked",
  // D#587 S3a: Scaleway Elastic Metal answers, one per `ScalewayCode` (SCALEWAY_ANSWER).
  "scaleway_unauthorized",
  "scaleway_forbidden",
  "scaleway_not_found",
  "scaleway_conflict",
  "scaleway_rate_limited",
  "scaleway_quota",
  "scaleway_out_of_stock",
  "scaleway_invalid_input",
  "scaleway_unavailable",
  "scaleway_outcome_unknown",
  "busy",
  "denied",
  "consumed",
  "author_check_unavailable",
  "billing_not_configured",
  "checkout_in_progress",
  "code_repo_not_public",
  "twin_exists",
  "pairing_exists",
  "twin_state",
  "runner_offline",
  "runner_not_found",
  "runner_cannot_create",
  "runner_not_yours",
  "github_account_unknown",
  "github_account_mismatch",
  "twin_create_live",
  "repo_unnamed",
  "default_branch_empty",
  "twin_no_pr",
  "twin_pr_changed",
  "twin_pr_blocked",
  "twin_checks_unread",
  "twin_checks_failed",
  "twin_checks_pending",
  "twin_no_checks",
  "twin_rules_changed",
  "two_repo_refused",
  "twin_merge_audit_failed",
  "twin_issue_record_failed",
  "issue_not_open",
  "issue_bring_in_progress",
  "twin_not_private",
  "twin_not_ready",
  "twin_paths_changed",
  "twin_repo_not_public",
  "code_repo_renamed",
  "content_changed",
  "cross_site_refused",
  "decision_answers_unavailable",
  "invalid_key",
  "clone_failed",
  "empty_agent_output",
  "report_block_missing",
  "invalid_spec_output",
  "light_answer_missing",
  "light_answer_too_large",
  "light_spec_empty",
  "light_private_unclassified",
  "light_change_marks_missing",
  "light_no_browser_point",
  "light_split_flag_missing",
  "planned_prs_too_large",
  "planned_split_missing",
  "planned_split_unflagged",
  "follow_up_too_large",
  "follow_up_spec_failed",
  "follow_up_not_feasible",
  "spec_too_large",
  "item_halted",
  "stopped_by_person",
  "parent_halted",
  "parent_ended",
  "publish_failed",
  "no_anchor_run",
  "no_spec",
  "not_respecced",
  "parent_not_approved",
  "parent_has_children",
  "stack_parent_no_pull_request",
  "stack_parent_merged_no_record",
  "stack_parent_closed",
  "stack_parent_merged_off_main",
  "stack_parent_branch_unusable",
  "stack_parent_head_moved",
  "stack_parent_unreadable",
  "stack_parent_publish_refused",
  "stack_base_unavailable",
  "stack_runtime_unsupported",
  "parent_splits",
  "parent_no_envelope",
  "person_required",
  "respec_needs_approval",
  "sub_item_approval_unavailable",
  "follow_up_items_unavailable",
  "wrong_round",
  "start_stale",
  "estimate_changed",
  "reversal_unavailable",
  "not_retryable",
  "finish_retry_limit",
  "no_installation",
  "repo_gone",
  "endpoint_limit_reached",
  "environment_failed",
  "escalate",
  "external_requires_human",
  "github_app_not_configured",
  "github_unavailable",
  "idempotency_in_progress",
  "idempotency_key_required",
  "idempotency_key_reused",
  "idempotency_not_supported",
  "import_running",
  "installation_not_writable",
  "insufficient_role",
  "insufficient_scope",
  "install_first",
  "install_pr_blocked",
  "install_pr_changed",
  "install_pr_files_differ",
  "internal_error",
  "invalid_choice",
  "invalid_cursor",
  "invalid_filter",
  "invalid_input",
  "invalid_model_key",
  "invalid_note",
  "invalid_plan",
  "invalid_request",
  "invalid_resurface_date",
  "invalid_return_url",
  "invalid_token",
  "invalid_window",
  "link_already_redeemed",
  "link_unavailable",
  "model_key_required",
  "never_imported",
  "no_billing_account",
  // D#845 ON-22a: engine quantity on the subscription.
  "no_subscription",
  "engine_quantity_in_use",
  // PH-4.10n: the plan's Stripe price differs from the shown price.
  "plan_price_updating",
  "invalid_quantity",
  "payment_pending",
  "plan_required",
  "engine_quantity",
  "engine_plan_unavailable",
  "account_held",
  "no_repo",
  "not_applicable",
  "not_approvable",
  "action_not_available",
  // D#694 B6-5: Remove from queue on a pull request that is not in the merge queue.
  "not_in_queue",
  "not_cancellable",
  "not_supported",
  "not_found",
  // Product surfaces (D#893): a call to a product area the account does not have, refused before any work is done.
  "surface_off",
  // D#6: a verification run asked for something its restricted session may not do.
  "verify_refused",
  "not_pausable",
  "not_paused",
  "not_reorderable",
  "issue_not_offered",
  "issue_busy",
  "issue_not_listed_yet",
  "issue_visibility_changed",
  "issue_text_refused",
  "github_refused",
  "export_too_large",
  "deletion_pending",
  "billing_unconfirmed",
  "deletion_changed",
  "no_deletion_pending",
  "public_servers_exist",
  "confirmation_mismatch",
  "payload_too_large",
  "payment_not_settled",
  "plan_data_unavailable",
  "plan_holder_only",
  "plan_import_unavailable",
  "plan_source_too_large",
  "preview_cap_not_confirmed",
  "preview_capacity",
  "preview_exists",
  "preview_install_limit",
  "preview_unavailable",
  "preview_used",
  "public_default_branch_not_main",
  "rate_limited",
  "reauth_required",
  "repo_not_connected",
  "retry_environment",
  "retry_has_verdict",
  "run_actions_unavailable",
  "run_not_retryable",
  "session_required",
  "setup_already_paid",
  "sitekit_prices_provisional",
  "stream_limit",
  "subscription_not_paying",
  // Ruling 135: a hosted plan with no price id configured (HostedPlanUnavailableError in @fx/billing).
  "hosted_plan_unavailable",
  "sync_already_active",
  "sync_not_active",
  // G2 (Ruling 152): Stripe could not calculate tax; checkout is refused, never opened untaxed.
  "tax_unavailable",
  "tokens_not_available",
  "unauthenticated",
  "unknown_role",
  "unsupported_media_type",
  "untrusted_author",
  "validation_failed",
  "vercel_connection_not_configured",
  "vercel_sign_in_not_configured",
  "watch_ended",
  "watch_limit",
  // DenyError reasons (packages/api/src/errors.ts DENY_REASONS), thrown through a variable, so the scan cannot see them.
  "account_not_active",
  "model_connection_not_ok",
  "model_credits_exhausted",
  "per_spawn_cap_exceeded",
  "work_item_cap_exceeded",
  "envelope_exceeded",
  "model_budget_exceeded",
  // The assistant (D#597 CC-5c): a conversation at its cap, a model with no price, no model key, and no cap in the plan data.
  "budget_reached",
  "assistant_unpriced",
  "assistant_no_key",
  "assistant_unconfigured",
  "assistant_hold_refused",
  "compute_cap_exceeded",
  // The runner's daily run limit (the admit refusal of RunnerTarget; also the code of the waiting fact a review parked for it leaves).
  "runner_daily_limit",
  // The post-merge tester (D#749): its figures are missing, its run figure is above its own daily cap, or a row waits on that cap (reported once per repository per day).
  "deploy_verify_unconfigured",
  "deploy_verify_run_over_daily",
  "deploy_verify_daily_cap",
  "deploy_verify_daily_count",
  // Run handoff (D#599 HO-2a): the refusals of POST /runs/{id}/handoff and its cancel, thrown through a variable (the runner-cloud service's code), so the scan cannot see them.
  "run_not_movable",
  "already_on_that_side",
  "handoff_in_progress",
  "handoff_committed",
  "handoff_unavailable",
  "runner_update_required",
  "no_runner_online",
  "no_runner_mode",
  "public_repo",
  "repo_visibility_unknown",
  // D#845 C-A1: the setup's layout check (packages/runner-cloud setupLayout.ts), thrown through a variable.
  "layout_collision",
  "repo_tree_unknown",
  "repo_not_new",
  "repo_new_unknown",
  "target_not_ready",
  "refused_spend",
  "forbidden",
  "invalid_message",
  // Model-call streaming (D#597 CC-5a): the provider's stream ended with an error event, and a provider shape with no streaming path.
  "stream_error",
  // A gateway model id with no priced mapping (D#597 CC-5b): refused before any call.
  "unpriced_model",
  "unsupported_provider",
  // A streamed tool_use block dropped for a bad shape (D#597 CC-5a): reported with a fixed reason, never the model's words.
  "tool_call_rejected",
  // Non-ApiError reasons that the sync-failure tag has always reported.
  "mint_failed",
  "mint_timeout",
  // Reconciler report codes (D#454 H2b): the installation job's breaker and orphan findings.
  "breaker_tripped",
  "orphan_installation",
  // D#454 H2b2: a kind whose App identity did not check out, a breaker release a run used, and a listed-but-deleted installation.
  "app_identity_mismatch",
  "breaker_released",
  "deleted_but_listed",
  // The installation job's App registration check: an event or permission missing or too low, or a `GET /app` answer that did not say. The line's `branch` names the App kind and the item.
  "app_subscription_drift",
  "app_subscription_unreadable",
  // Local runner (D#6): a sandbox grant the settings file refuses.
  "sandbox_grant_refused",
  // Local runner (D#6 R7b): the runner's own floor check refused a signed job's sandbox allowances, or a launch met an allowance past the floor.
  "sandbox_allowance_forbidden",
  "engine_required",
  // Local runner (PH-4.10x): a job whose claim-time binding is missing or names another runner, account, run or purpose, or has expired.
  "job_binding_invalid",
  // Local runner (D#6): a job segment name that is not a plain word.
  "bad_segment",
  // Local runner (D#6): the daemon ledger is held by another process.
  "ledger_locked",
  // Local runner (D#6 RUNNER-CWD-1a): a program launch directory the runner refuses (not fresh, empty, owned and private, or not inside its launch root).
  "launch_dir_refused",
  // Local runner (D#6 R4a-3): the git path (mirror, workspace, push) failed, or refused a ref or a run it will not push.
  "mirror_failed",
  "mirror_dir_insecure",
  "workspace_failed",
  "push_failed",
  "push_ref_refused",
  // Cloud runner notices (D#6 R2b-3h): a notice that could not be written for a run, and a tick whose list came back full.
  "runner_notice_failed",
  "runner_notice_backlog",
  // Claim verifier (D#483): a run that succeeded but left no answer to record, by cause.
  "verify_result_missing",
  "verify_result_refused",
  "verify_result_unread",
  // Platform invariant sweep (D#597 CC-8): one code per rule, reported once per new alert.
  "invariant_stage_not_moved",
  "invariant_no_activity",
  "invariant_usage_not_recorded",
  // Runner prompt variant (D#6 R4d-1): a run was started for a repository whose execution mode changed since the prompt was built.
  "execution_mode_changed",
  // Decision-step refusals (D#7 DP8-f2): the codes a refused or failed resume leaves on the item, each with a fixed card sentence.
  "work_item_not_resumable",
  "prompt_not_retained",
  "principal_not_authorised",
  "fix_round_context_missing",
  "spec_unavailable",
  "resume_pause_expired",
  "resume_failed",
  "start_refused",
  "child_orphaned",
  "parent_closed",
  "key_not_in_approved_spec",
  // Per-item placement (D#599 PL-2): a run was refused before its row was written (the target's precheck, or the repo's stored cloud-verified consent being stale).
  "run_precheck_refused",
  "verified_consent_stale",
  // Runner review workspace (D#6 R4d-4a): the job issuer refused a review job with no valid stored head, or whose prompt names another commit.
  "review_without_head",
  "review_sha_prompt_mismatch",
  // Spec file list (D#6 R4d-5a): a Spec offered without a readable list of the files it allows, and a runner build refused because the stored Spec has none.
  "invalid_file_scope",
  "spec_has_no_file_list",
  // Planned PRs (D#483 S5-b2b): a Spec offered with a Planned PRs table that cannot be read.
  "invalid_planned_prs",
  // Re-spec (D#6 R4d-5b): the project manager's list could not be read, the Spec already has one, and the Spec moved on while the list was made.
  "respec_list_unreadable",
  // First Spec (SPEC-REFUSED-SILENT): the project manager's list could not be read even after the one automatic retry.
  "spec_list_unreadable",
  "spec_has_file_list",
  "spec_changed",
  // Spec version pin on follow-on runs (D#6 R4d-5c): a follow-on run of a runner repo whose parent has no Spec version, and an explicit version that is not the parent's.
  "no_spec_version",
  "spec_version_mismatch",
  // Runner sandbox allowances (D#6 R7a): the job issuer refused to sign a job whose approved allowance set no longer clears the floor.
  "sandbox_allowances_invalid",
  // D#600 CX-5c: the job issuer could not read the item's excludes, so it signed no job (a job never goes out without the list it should carry).
  "excludes_unreadable",
  "conflict_round_invalid",
  // The claim reply that would carry a signed job is over what a hosted function can send, so the job issuer issued none.
  "job_too_large",
  // R4a-3b continuation pushes: a fix round's branch is gone (at prepare or before the push), or its push was rejected because the branch moved.
  "continuation_branch_missing",
  "push_rejected",
  "turn_limit",
  // Local runner (D#6 R4a-3 fix round 3): the copy of the workspace's git files was refused, or git is older than the minimum.
  "snapshot_refused",
  "git_version_unsupported",
  // Local runner (D#6 R4a-2b): `fx-runner run` refused to start. No pinned job-signing keys for the cloud address, a damaged job ledger,
  // a mirrors directory that overlaps a runner directory, and a registration for a credential mode that has no local key file yet.
  "job_keyring_missing",
  "ledger_closed",
  "mirrors_root_overlap",
  "api_key_not_configured",
  "context_spill_unwritable",
  // The shell sandbox could not start a Bash call under the job's rules; the run ended before the agent began.
  "sandbox_unusable",
  // The cloud has no git ticket key (503 not_configured on the git ticket route); the run ended before the agent began.
  "git_ticket_unavailable",
  // D#749 V2b: a browser job was claimed on a machine whose Chrome or Claude in Chrome extension is not connected; the run ended before the agent began.
  "browser_not_connected",
  // Bug 135 part 2: a researcher job reached a runner whose web access is off; the run ended before anything started.
  "researcher_web_off",
  // D#6 R5b-3: the key file holds something that is not a key, or is a link, or belongs to another user or is open to other users.
  "api_key_format",
  "api_key_unsafe",
  // D#597 CC-7a-1: the assistant link and its token file (no token stored, an unsafe file, an expired or revoked token, a refused tool name, a link that did not complete or expired).
  "assistant_token_missing",
  "assistant_token_unsafe",
  "assistant_relink",
  "assistant_tool_refused",
  "assistant_link_failed",
  "assistant_link_expired",
  // D#597 CC-7a-2: a read tool's answers (another repo's id, or an unknown one, is "not found"; any other refusal is a fixed read failure).
  "assistant_not_found",
  "assistant_read_failed",
  // R4a-7 watch and take-over: the person's `fx-runner attach --take-over` was not confirmed, is already under way, was not answered by the
  // daemon in time, or the pane command was started for a run that was not handed over.
  "take_over_cancelled",
  "take_over_in_progress",
  "take_over_timeout",
  "take_over_not_handed",
  // Local runner (D#6 R4a-4): `fx-runner logs` (a run id that is not a uuid, no local log for the run) and `fx-runner service` (a platform with
  // no service manager here, a unit file this command did not write, a path it will not put into a unit).
  "run_id_invalid",
  "run_log_missing",
  "service_unsupported",
  "service_unit_foreign",
  "service_path_unsupported",
  // R4a-5 sandbox probe (D#6, C16): why `fx-runner doctor` finds the machine's sandbox unusable.
  "bwrap_missing",
  "socat_missing",
  "userns_disabled",
  "apparmor_userns_restricted",
  "probe_failed_other",
  // D#587 B-5a part 3: a runner set to the microVM engine that cannot start it (protocol 25).
  "microvm_no_kvm",
  "microvm_helper_missing",
  "microvm_helper_not_ready",
  "microvm_helper_out_of_date",
  // D#587 B-5b-3b: how a run in a microVM can end without a result (protocol 27).
  "vm_admission_refused",
  "vm_boot_failed",
  "vm_egress_unavailable",
  "vm_token_delivery_failed",
  "vm_workspace_failed",
  "vm_teardown_incomplete",
  // Cloud-verified runner git ticket (D#6 R5a-2b): the ticket route refused a run that is not cloud-verified.
  "not_cloud_verified",
  // D#598 P1f-2: the public-push token and report routes (and the report check's own refusal code).
  "not_paired",
  "already_issued",
  "attempts_exhausted",
  "report_mismatch",
  // GitHub proxy, runner path (D#6 R5a-2c): why a request that carried a git ticket was refused. The ticket itself, the lease, the policy and the
  // upstream each have their own code; none is ever a claim, a header or body text.
  "runner_path_not_configured",
  "ticket_invalid",
  "push_too_large",
  "lease_stale",
  "lease_ended",
  "runner_revoked",
  "clone_limited",
  "clone_bytes_limited",
  "runner_path_refused",
  "runner_query_refused",
  "runner_repo_mismatch",
  "runner_content_encoding",
  "runner_inflate_refused",
  "runner_upload_pack_unparsable",
  "runner_lease_unresolved",
  "runner_policy_denied",
  "runner_mint_failed",
  "runner_upstream_unavailable",
  "runner_upstream_timeout",
  // GitHub proxy route, in front of both paths: no credential at all (401), and a deployment without the proxy settings (503).
  "missing_credentials",
  "gh_proxy_not_configured",
  // Cloud runner approval (D#6 R2b-4a): a run approved by someone whose runner cannot take its repo, and a runner-run dial saved over a newer version.
  "runner_not_for_repo",
  "dial_changed",
  // Build concurrency (D#483 S5-c2): a raise without its accepted cost preview, a preview that changed, a lost version race, and a busy account lock.
  "preview_required",
  "preview_stale",
  "setting_changed",
  "setting_busy",
  // Verify stage (D#6 V1): the closed reasons a verification row ends unverified, and the refusals of its settings and row writes.
  "no_browser",
  "chrome_not_connected",
  "wrong_account",
  "sign_in_refused",
  "deploy_failed",
  "deployment_unreachable",
  "commit_not_deployed",
  "envelope_rejected",
  "hollow_pass",
  "journey_blocked",
  "journeys_missing",
  "run_failed",
  "verify_disabled",
  "account_unverifiable",
  "no_visible_journeys",
  "sign_in_expired",
  "verify_base_url_invalid",
  "verify_base_url_required",
  "verify_setting_invalid",
  "verify_row_invalid",
  "verify_bug_item_not_attached",
  // D#6 P5: a post-merge check whose result the database will never take; the row ended without it.
  "verify_result_not_saved",
  // D#6 P5: a failed check whose bug item the database would not take; the result is kept.
  "verify_bug_item_not_filed",
  // Item pull request branch binding (D#599 PL-2b-2): the proxy and the ticket route refused a branch the run is not bound to.
  "runner_branch_unbound",
  "ticket_branch_unbound",
  // Paired public repo, executor push routing (D#598 P1c): why a change was not sent. (push_failed is listed above.)
  "bad_input",
  "pairing_self",
  "pairing_changed",
  "base_diverged",
  "no_changes",
  "scan_refused",
  "private_path_change",
  "scan_identity_mismatch",
  "rule_files_not_private",
  "private_read_failed",
  "base_not_ancestor",
  "base_unavailable",
  "base_not_on_default",
  "base_not_on_parent",
  "merge_in_change",
  "public_unavailable",
  "public_tip_moved",
  "app_not_installed",
  "app_not_found",
  "app_taken_down",
  "app_not_configured",
  "no_pending_version",
  // Forge apps bridge (D#473 FA-05a): the closed set of refusals an app's call can get.
  "version_not_approved",
  "op_not_allowed",
  "scope_not_approved",
  "forbidden_role",
  "workspace_paused",
  "audit_unavailable",
  // Forge apps relay (D#473 FA-14): the closed set a `backend.fetch` call can end in (`machine_offline` and `rate_limited` are listed elsewhere).
  "backend_not_installed",
  "backend_unavailable",
  "backend_crashed",
  "relay_timeout",
  "relay_queue_full",
  "body_too_large",
  "response_too_large",
  "code_repo_installation_not_owned",
  "token_scope_mismatch",
  // Fix round base sync (FIXROUND-BASE-SYNC)
  "base_sync_conflict",
  "base_sync_unavailable",
  "republish_base_missing",
  "republish_stacked_unsupported",
  "republish_stack_parent_ended",
  "republish_stack_parent_closed",
  "republish_stack_parent_open",
  "republish_stack_parent_off_main",
  "republish_stack_parent_no_pull_request",
  "stacked_merged_off_main",
  "session_overwritten",
  "republish_branch_moved",
  "republish_failed",
  "republish_no_change",
  "republish_replace_no_change",
  "republish_replace_failed",
  "republish_replace_tip_moved",
  "republish_tip_moved",
  "republish_pr_closed",
  "republish_pr_merged",
  "republish_pairing_off",
  // D#598 P1g-3a: a Keep that lost to a round already under way, and a token refused because the row changed after the grant.
  "updated_after_keep",
  "branch_managed_by_person",
  "update_lease_changed",
  // A check that failed only in test files the change did not touch (no fix round is started).
  "check_failed_outside_change",
  // A check the runner did not run because the run changed files outside the Spec's list (no fix round is started).
  "check_not_run_out_of_scope",
  // A check the runner could not start a sandbox for: a build, a fix round, a person's fix round.
  "check_not_run_sandbox",
  "check_not_run_sandbox_fix",
  "check_not_run_sandbox_changes",
  "fix_cannot_in_code",
  "public_branch_moved",
  "base_synced",
  "pull_request_unreadable",
  "base_unreadable",
  "merge_conflict_foreign",
  "merge_conflict_runner",
  "merge_refused",
  "branch_exists",
  "pr_failed",
  "unsafe_git_config",
  // Autonomy settings (D#7 DP10b): an answer-window setting saved over a newer version.
  "ask_setting_changed",
  // Discovery frequency (D#483 S5-g1): a setting saved over a newer version.
  "discovery_changed",
  // Plan update merge setting (D#598 P5c-a): a setting saved over a newer version.
  "plan_writeback_changed",
  // Setup requests (D#598 P8a): the same step requested twice while open, and a decision on a request already closed the other way.
  "setup_request_exists",
  "setup_request_closed",
  "setup_request_not_markable",
  "setup_request_head_changed",
  // Approval rules (D#7 AAP-a2): a rule set saved over a newer version, and a rollback to a version the scope never had.
  "action_rules_changed",
  "action_rules_version_not_found",
  // Stripe subscription reconcile (D#845): the mirror differed from Stripe and was repaired.
  "stripe_mirror_drift",
  // Sandbox reaper (D#2 SANDBOX-REAPER-1b): the alert codes the reconcile jobs report.
  "sandbox_cap_exceeded",
  "sandbox_total_high",
  "sandbox_orphan_found",
  "sandbox_snapshots_not_deleted",
  "sandbox_unsettled_stale",
  "sandbox_name_mismatch",
  "sandbox_reap_mode_invalid",
  "sandbox_reap_unconfigured",
  // Sandbox reaper (D#2 SANDBOX-REAPER-2): an executor run met a reaper claim on its sandbox; the start is retried after a wait.
  "sandbox_reaping",
  // Project survey (D#845 ON-10b1): the survey prompt refused an owner, name or commit that is not a GitHub identifier.
  "survey_prompt_input",
  // Project survey (D#845 ON-10e1): a public repo's survey on a runner that does not list survey_public_v1; the person updates fx-runner.
  "survey_needs_runner_update",
  // Project survey (D#845 ON-10e2a): a public repo's survey needs the person's explicit consent; none was given.
  "public_survey_consent_required",
  // Sandbox reaper (D#2 SANDBOX-REAPER-2b): the database mode setting could not be read, so the reap passes ran as off.
  "sandbox_reap_mode_unreadable",
  // Sandbox inventory failures (D#6): why a daily inventory pass ended without writing, by failure class instead of `other`.
  "sandbox_inventory_credentials",
  "sandbox_inventory_denied",
  "sandbox_inventory_not_found",
  "sandbox_inventory_rate_limited",
  "sandbox_inventory_provider_error",
  "sandbox_inventory_rejected",
  "sandbox_inventory_no_answer",
  "sandbox_inventory_bad_answer",
  "sandbox_inventory_write_failed",
  "sandbox_inventory_budget_exhausted",
  // Memory store (D#601 MEM-1, MEM-2): the codes MemoryInputError carries, and the reasons the proposal intake refuses with. (invalid_message is listed above.)
  "invalid_transition",
  "secret_detected",
  "memory_full",
  "conflict",
  // Memory review queue (D#601 MEM-4a1): a batch that mixes sources, and one that holds a card its caller has not opened.
  "mixed_sources",
  "must_open_first",
  "over_run_limit",
  "invalid_proposal",
  "account_scope_person_only",
  "role_scope_person_only",
  "scope_unresolved",
  "duplicate",
  "pending_full",
  // Agent-proposed role lessons (D#601 MEM-9): intake refusals, the approval that lacks a second repository, a batch that holds a role entry, and a failed deferred pass.
  "role_mismatch",
  "item_not_terminal",
  "role_full",
  // Memory sync (D#601): a file whose words a person rejected in the last 90 days. A runner-facing reason only; it never reaches a screen.
  "previously_rejected",
  "needs_second_repo",
  "role_batch_refused",
  "role_intake_failed",
  // Visual QA live probe (labs): the account has no AI Gateway key connected (or the key is another kind), and the gateway could not be reached.
  "needs_gateway_key",
  "probe_failed",
  // Desktop wallpapers (D#955 PR1): the generate, list, image and delete routes.
  "invalid_prompt",
  "key_rejected",
  "credits_exhausted",
  "zdr_unavailable",
  "wallpaper_zdr_unconfirmed",
  "wallpaper_busy",
  "wallpaper_library_full",
  "wallpaper_timeout",
  "wallpaper_refused",
  "wallpaper_image_invalid",
  "wallpaper_storage_failed",
  "wallpaper_failed",
  // Wallpaper gateway failure classes (live bug 77), each its own user sentence; and the ModelCallError codes the failure line names.
  "wallpaper_gateway_busy",
  "wallpaper_gateway_error",
  "wallpaper_gateway_rejected",
  "wallpaper_unreachable",
  "wallpaper_bad_reply",
  "http_error",
  "fetch_failed",
  "subscription_credential",
  "no_training_provider",
  "timeout",
  // Desktop wallpapers (D#955 PR2): the "Surprise me" prompt step.
  "prompt_step_failed",
  // Proposal inbox refusals (D#483 S3-L2a): thrown through a variable by ProposalRefusedApiError, so the scan cannot see them.
  "not_new",
  "not_rejected",
  "not_approved",
  "work_started",
  "owned_by_internal_loop",
  "work_item_wrong_repo",
  "work_item_wrong_stage",
  // Envelope on an approval (D#483 S5-e1): the three the routes throw, and the four the envelope setter's definer refuses with (passed through a variable).
  "amount_required",
  "over_account_budget",
  "envelope_below_first_run",
  "envelope_already_set",
  "envelope_scope",
  "envelope_repo_mismatch",
  "envelope_taken",
  // Context rules (D#600 CX-5a): a pin or exclude path the store refuses, a pin set over the repository budget, and the pin budget check failing closed on GitHub.
  "invalid_path",
  "pins_exceed_budget",
  "tree_truncated",
  "tree_unavailable",
  // A role or item context budget outside its range (D#600 CX-12); the message states the bound.
  "budget_out_of_range",
  // Context rule writes (D#600 CX-9a): the pin ceiling, the exclude cap, a removal that brings pins back over budget, and the repository's rule lock timing out.
  "pins_exceed_ceiling",
  "excludes_exceed_cap",
  "exclude_readds_pins",
  "context_rules_busy",
  // Merge queue ordered-resource check (D#519 MQ5-a): the stop, the unknown wait's fact, and the stop when the wait is spent.
  "ordered_resource_out_of_order",
  "ordered_resource_unknown",
  "ordered_resource_unreadable",
  // A pull request adds a file whose path is past the glob matcher's bound under a configured ordered resource: the stop (D#483 S5-j2f).
  "ordered_resource_path_too_long",
  // The merge gate's order check (D#483 S5-j2a2): a pull request that changes files the base branch changed since its review, and a runner_local item that cannot attest migration order.
  "overlap_unreviewed",
  // A runner_local order held for an overlap that carries no verdict to start a round from (D#483 S5-j2e-RUNNER).
  "overlap_facts_missing",
  "ordered_resource_waiting",
  "merge_hold_expired",
  // D#845 ON-10e2b: the merge gate held a merge only because the repository is not clearly private.
  "public_repo_clamp",
  // The receipt behind a merge by policy (D#7 DW-R4): the write failed, or no review run is on the merged head. The merge itself stands.
  "merge_receipt_failed",
  "merge_receipt_no_run",
  // TWO-LANE-QUEUE: GitHub refused the jump to the front of the merge queue; the pull request was queued at the back instead.
  "merge_queue_jump_refused",
  "runner_ordered_unsupported",
  // Cloud Gate 1 (D#6 CLOUD-POSTS-FX-GATE1 PR 1c): the merge gate's stop for an fx-gate1 that our App did not post.
  "gate1_status_foreign",
  // Merge queue renumber round (D#519 MQ5-b2): the stop when the round changed paths outside the renamed files and their references.
  "renumber_out_of_scope",
  // Plan write-back merge decision (D#598 P5c-b): the three reasons a plan update waits for a person.
  "ready_human_merges",
  "writeback_content_mismatch",
  "writeback_pr_mismatch",
  "writeback_check_unfinished",
  "writeback_merge_dial_ask",
  // Engine bridge commands: why a command to a connected engine is refused or cannot be changed.
  "operate_off",
  "engine_not_connected",
  "halted",
  "too_many_pending",
  "too_many",
  "already_cancelled",
  "expired",
  "already_delivered",
  // Try again on a failed engine stop (D#845 ON-13c4a): the stop already changed, or the system cause that stopped it no longer holds. (not_retryable is listed above.)
  "nothing_to_retry",
  "cause_gone",
  // A system start whose job expired undelivered is issued again while its cause holds, at most three times (D#587 bug 16).
  "engine_start_reissued",
  // Engine bridge connect and disconnect (D#845 ON-BR-2): why a runner cannot be asked, and a folder the person was not offered.
  "bridge_pending",
  "bridge_not_connected",
  "runner_too_old",
  "runner_choice_needed",
  "root_not_offered",
  // Engine bridge decisions: an answer to a decision that was not asked. (already_answered is listed above.)
  "not_asked",
  // Confirming a project (D#845 ON-7a): a deadlock between two changes to one machine (409, try again).
  "placement_busy",
  // Removing a project (D#845 ON-16a1): an install or engine update is still out (409), and the same repo cannot go back on a machine that still has to finish removing it (409).
  "setup_running",
  "removal_pending",
  // Operate on a public repo waits for the decide rule for work from strangers (D#845 S-8): 409 from the settings write and the project confirm.
  "operate_public_pending",
  // A personal GitHub identity is refused on a public repo (D#845 ON-19a, 409).
  "personal_identity_public_repo",
  // The GitHub account signed in on the serving machine is not the caller's (409), and GitHub refused that machine's token (401); D#845 ON-19b1.
  "personal_identity_other_person",
  "github_personal_invalid",
  // A project on a personal GitHub identity is refused a token or a start once its placed machine no longer shows the person who agreed (409); D#845 ON-19b1.
  "personal_identity_changed",
  // The plan draft and Approve (D#845 ON-11a): a stale edit, a plan that cannot be approved, and a public-repo plan not yet read in full.
  "draft_conflict",
  "plan_invalid",
  "plan_not_reviewed",
  // Interview sessions service: the codes its error classes carry.
  "stale_rev",
  "session_not_active",
  "interview_limit",
  // The interview's turn ledger (PI-2b): a settle for a hold that is unknown, another session's or already settled.
  "interview_hold_refused",
  // The interview's finish (D#291 PI-5a): a required section still empty, and a deployment with no usable template bundle.
  "finish_incomplete",
  "interview_unconfigured",
  // PI-5b: a member started an interview while the owner/admin switch is off.
  "interview_members_disabled",
  // ON-12a: a setup-linked start by a member, a second live interview for one setup, and a finish after the setup moved on.
  "interview_setup_forbidden",
  "interview_exists",
  "setup_moved",
  // FU-383: Start for a new project, refused by what the repository is.
  "plan_has_draft",
  "setup_past_plan",
  "project_not_new",
  "project_placed",
  "another_setup_live",
  "setup_exists",
  // PI-4b: the interview's model check. Each is a refusal or a failure the route answers with plain words; none carries a prompt, an answer or a key.
  "interview_unpriced",
  "account_day_limit",
  "too_many_requests",
  "turn_in_flight",
  "empty_reply",
  "interview_model_unavailable",
  // The interview repo-signal read (D#291 PI-6): a read refused before any byte is fetched.
  "signal_read_refused",
  // Receipt review (D#7): a press on a receipt that is not class 2.
  "not_reviewable",
  // Close (D#1013): the reason is longer than the limit, or holds a character that cannot be stored; nothing is written.
  "invalid_reason",
  // Envelope edits and the weekly auto-start envelope (D#483 S5-e2): the one new code the routes throw.
  "confirmation_required",
];

/** Stripe's documented error codes that our billing paths can meet. A short literal list, not a pattern. */
export const STRIPE_ERROR_CODES: readonly string[] = [
  "amount_too_large",
  "amount_too_small",
  "api_key_expired",
  "authentication_required",
  "card_declined",
  "customer_tax_location_invalid",
  "email_invalid",
  "expired_card",
  "idempotency_key_in_use",
  "incorrect_cvc",
  "incorrect_number",
  "insufficient_funds",
  "invoice_not_editable",
  "lock_timeout",
  "parameter_invalid_empty",
  "parameter_invalid_integer",
  "parameter_missing",
  "parameter_unknown",
  "payment_intent_unexpected_state",
  "processing_error",
  "rate_limit",
  "resource_already_exists",
  "resource_missing",
  "secret_key_required",
  "setup_intent_unexpected_state",
  "testmode_charges_only",
  "token_already_used",
  "url_invalid",
];

/**
 * The codes a browser may report through `POST /api/rum` (H1c). A signed-in caller picks one of these and one of
 * CLIENT_WINDOW_IDS; nothing else is accepted. They are listed here, not matched by a `client.` prefix, so a
 * caller can never mint a code of its own.
 */
export const CLIENT_ERROR_CODES: readonly string[] = [
  "client.render_failed",
  "client.request_failed",
  "client.request_timeout",
  "client.script_error",
  "client.unhandled_rejection",
];

/** The one class an anonymous browser report is stored under: the caller chooses nothing. */
export const CLIENT_ANONYMOUS_CODE = "client.anonymous";

/** The workspace windows a signed-in report may name (the app directory names under apps/workspace, and `shell` for the shell's own scripts). */
export const CLIENT_WINDOW_IDS: readonly string[] = [
  "account",
  "activation",
  "agents",
  "budget-billing",
  "custom-apps",
  "developer",
  "kanban",
  "memory",
  "model-key",
  "needs-you",
  "onboarding",
  "pipeline",
  "project-interview",
  "repos",
  "roles",
  "runners",
  "runs",
  "shell",
  "site-review",
  "team",
  "themes",
  "vercel",
];

const LITERAL_CODES: ReadonlySet<string> = new Set([...OWN_ERROR_CODES, ...STRIPE_ERROR_CODES, ...CLIENT_ERROR_CODES, CLIENT_ANONYMOUS_CODE]);
// Every real SQLSTATE has a digit in it (the class is two characters, the subclass three, '000' for the general case).
const SQLSTATE = /^(?=.*[0-9])[0-9A-Z]{5}$/;
const NODE_ERR = /^ERR_[A-Z0-9_]{1,60}$/;
const ERRNO = /^E[A-Z]{1,20}$/;

export function isAllowedErrorCode(value: unknown): value is string {
  if (typeof value !== "string") return false;
  return LITERAL_CODES.has(value) || SQLSTATE.test(value) || NODE_ERR.test(value) || ERRNO.test(value);
}

/** The code when it is on the allowlist, else `other`. Never throws, whatever the value is. */
export function errorCodeOrOther(value: unknown): string {
  return isAllowedErrorCode(value) ? value : OTHER_ERROR_CODE;
}

/** Shape of a stage or a service name: a lowercase label. The database function re-checks the same pattern. */
export const LABEL_PATTERN = /^[a-z][a-z0-9_.]{0,39}$/;

/** The label when it matches LABEL_PATTERN, else `fallback`. A value outside the pattern is replaced, never echoed. */
export function safeLabel(value: unknown, fallback: string): string {
  return typeof value === "string" && LABEL_PATTERN.test(value) ? value : fallback;
}

// A value shaped like a GitHub token, a fine-grained PAT or a JWT never passes, even when it fits a charset.
const SECRET_SHAPED = /^(gh[a-z]_|github_pat_|eyJ)/i;
const TAG_PART = /^[A-Za-z0-9_.-]{1,40}$/;

/** A short diagnostic word (a class name, a reason) for a human-readable tag: a narrow charset, never secret-shaped. */
export function safeTagPart(value: unknown): string | undefined {
  return typeof value === "string" && TAG_PART.test(value) && !SECRET_SHAPED.test(value) ? value : undefined;
}
