-- Forge workspace apps FA-17: the publish side of the marketplace. Nothing calls these functions from a route yet and `app_market` is off in production, so this changes no live behaviour.
--
--   publisher_terms_acceptances(account, terms_version, accepted_by, accepted_at)   who accepted which version of the publisher terms.
--   app_listings(account, app, name, backend_kind, created_at)                      one row per listed app. Its created_at is the clock of the one-new-listing-a-week rule; the row outlives its
--                                                                                   app (app_id is set NULL), so deleting and re-making an app does not reset that clock.
--   app_submissions(listing, version, bundle_sha256, state, check_report, ...)      one row per submitted version: pending, then (FA-18, staff) approved or rejected, or withdrawn by the account.
--
--   app_market_terms_accept(version, user)                 records the acceptance (idempotent). The CURRENT version is the caller's (PUBLISHER_TERMS_VERSION in @fx/app-manifest), the database stores what it is told.
--   app_market_version_source(version)                     the account's version: manifest, files and hash, for the automated check (the check runs in the worker, on the stored bytes).
--   app_market_submit(version, terms, domains, report, user)
--                                                          the listing's backend kind is DERIVED here from the stored version's own manifest (no backend block: none; a node22 backend block: d), never an
--                                                          argument. refuses: backend_kind_not_listable (a manifest that declares a `backend_kind` other than none or d, or a backend that is not node22: tiers A, B, C or unknown), manifest_invalid, report_mismatch, terms_not_accepted, too_many_pending (3 pending, counted live over EVERY pending submission of the account, whether or not its app still exists),
--                                                          listing_rate_limited (a NEW listing within 7 days of the account's last one), already_submitted. A new version of an existing listing is not a new listing.
--   app_export_publisher_terms(), app_export_listings(), app_export_submissions()
--                                                          the account export's reads of the three tables (check_report and the bundle digest excluded; the digest is on the version); same pattern as 1179's app_export_*.
--   app_market_withdraw(submission, user)                  pending -> withdrawn: the person's own way out of a pending submission (it frees the slot).
-- The plan check ("an active paid plan") is the worker's and is the same one the FA-10 publish route uses (customAppLimitFor > 0); nothing about plans is read here.
-- States: pending is entered by app_market_submit; it leaves by withdraw (the account), approve or reject (staff, FA-18). If staff never act it stays pending and counts toward the 3.
--
--   account_purge_tables() is restated (1215's list, the newest on main, plus the three tables) and account_purger gets the grants and row policies 1185 gave every other table.
-- Numbered 1217 by the Team Lead. It reads only 1164's tables, accounts and account_members, so it does not depend on 1214 to 1216. Its account_purge_tables() is re-based on 1215's list (the newest on main,
-- twin_create_requests included); a later restatement must start from this one (the later restatement wins whole).
-- Expand-only. Rollback: DROP the seven functions, DROP TABLE app_submissions, app_listings, publisher_terms_acceptances, DROP POLICY app_market_use on apps, app_versions, account_members, DROP ROLE app_market_definer; restate account_purge_tables() from 1215.

DO $$
DECLARE
  n text := 'app_market_definer';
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

CREATE TABLE publisher_terms_acceptances (
  account_id    uuid        NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  terms_version text        NOT NULL CHECK (terms_version ~ '^[a-z0-9][a-z0-9.-]{0,63}$'),
  accepted_by   uuid        NOT NULL,
  accepted_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, terms_version)
);

CREATE TABLE app_listings (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   uuid        NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  app_id       uuid        REFERENCES apps (id) ON DELETE SET NULL,
  name         text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  backend_kind text        NOT NULL CHECK (backend_kind IN ('none', 'd')),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX app_listings_one_per_app ON app_listings (app_id) WHERE app_id IS NOT NULL;
CREATE INDEX app_listings_account_idx ON app_listings (account_id, created_at DESC);

CREATE TABLE app_submissions (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      uuid        NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  listing_id      uuid        NOT NULL REFERENCES app_listings (id) ON DELETE CASCADE,
  version_id      uuid        NOT NULL,
  bundle_sha256   text        NOT NULL CHECK (bundle_sha256 ~ '^[0-9a-f]{64}$'),
  state           text        NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'approved', 'rejected', 'withdrawn')),
  terms_version   text        NOT NULL,
  publisher_domains text[]    NOT NULL DEFAULT '{}' CHECK (cardinality(publisher_domains) <= 10),
  check_report    jsonb       NOT NULL CHECK (jsonb_typeof(check_report) = 'object'),
  submitted_by    uuid        NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  decided_at      timestamptz,
  CONSTRAINT app_submissions_decided_together CHECK ((state = 'pending') = (decided_at IS NULL))
);
CREATE UNIQUE INDEX app_submissions_one_pending_per_version ON app_submissions (version_id) WHERE state = 'pending';
CREATE INDEX app_submissions_account_idx ON app_submissions (account_id, state);

ALTER TABLE publisher_terms_acceptances ENABLE ROW LEVEL SECURITY;
ALTER TABLE publisher_terms_acceptances FORCE ROW LEVEL SECURITY;
ALTER TABLE app_listings ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_listings FORCE ROW LEVEL SECURITY;
ALTER TABLE app_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_submissions FORCE ROW LEVEL SECURITY;
REVOKE ALL ON publisher_terms_acceptances, app_listings, app_submissions FROM PUBLIC;

GRANT USAGE ON SCHEMA public TO app_market_definer;
GRANT SELECT, INSERT ON publisher_terms_acceptances TO app_market_definer;
GRANT SELECT, INSERT, UPDATE ON app_listings, app_submissions TO app_market_definer;
GRANT SELECT (id, account_id, name) ON apps TO app_market_definer;
GRANT SELECT (id, account_id, app_id, bundle_sha256, manifest, files) ON app_versions TO app_market_definer;
GRANT SELECT (account_id, user_id) ON account_members TO app_market_definer;
CREATE POLICY app_market_use ON publisher_terms_acceptances FOR ALL TO app_market_definer USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid) WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY app_market_use ON app_listings FOR ALL TO app_market_definer USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid) WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY app_market_use ON app_submissions FOR ALL TO app_market_definer USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid) WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY app_market_use ON apps FOR SELECT TO app_market_definer USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY app_market_use ON app_versions FOR SELECT TO app_market_definer USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY app_market_use ON account_members FOR SELECT TO app_market_definer USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

DO $$
DECLARE
  r text;
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    FOREACH r IN ARRAY ARRAY['app_market_definer'] LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = r::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
        RAISE EXCEPTION 'current_user has no ADMIN option on %; cannot ALTER FUNCTION ... OWNER TO it', r;
      END IF;
      EXECUTE format('GRANT %I TO CURRENT_USER WITH INHERIT TRUE, SET TRUE', r);
    END LOOP;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO app_market_definer;

CREATE FUNCTION app_market_terms_accept(p_terms text, p_user uuid)
RETURNS timestamptz
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  at   timestamptz;
BEGIN
  IF session_user = 'platform_ops' OR acct IS NULL THEN RAISE EXCEPTION 'app_market_terms_accept: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = p_user) THEN RAISE EXCEPTION 'not_a_member'; END IF;
  INSERT INTO public.publisher_terms_acceptances (account_id, terms_version, accepted_by) VALUES (acct, p_terms, p_user) ON CONFLICT DO NOTHING;
  SELECT t.accepted_at INTO at FROM public.publisher_terms_acceptances t WHERE t.account_id = acct AND t.terms_version = p_terms;
  RETURN at;
END $$;

CREATE FUNCTION app_market_version_source(p_version uuid)
RETURNS TABLE (o_app uuid, o_sha text, o_manifest jsonb, o_files jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
BEGIN
  IF session_user = 'platform_ops' OR acct IS NULL THEN RAISE EXCEPTION 'app_market_version_source: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  RETURN QUERY SELECT v.app_id, v.bundle_sha256, v.manifest, v.files FROM public.app_versions v WHERE v.id = p_version AND v.account_id = acct;
END $$;

CREATE FUNCTION app_market_backend_kind(p_manifest jsonb)
RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE
    WHEN jsonb_typeof(p_manifest) IS DISTINCT FROM 'object' THEN 'unknown'
    WHEN p_manifest ? 'backend_kind' AND p_manifest -> 'backend_kind' NOT IN ('"none"'::jsonb, '"d"'::jsonb) THEN 'unknown'
    WHEN NOT (p_manifest ? 'backend') THEN 'none'
    WHEN jsonb_typeof(p_manifest -> 'backend') = 'object' AND p_manifest -> 'backend' -> 'runtime' = '"node22"'::jsonb THEN 'd'
    ELSE 'unknown'
  END
$$;

CREATE FUNCTION app_market_submit(p_version uuid, p_terms text, p_domains text[], p_report jsonb, p_user uuid)
RETURNS TABLE (o_submission uuid, o_listing uuid, o_new_listing boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  v    record;
  kind text;
  nm   text;
  lid  uuid;
  made boolean := false;
  sid  uuid;
BEGIN
  IF session_user = 'platform_ops' OR acct IS NULL THEN RAISE EXCEPTION 'app_market_submit: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  -- The counts below must see rows committed while this call waited for the lock.
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION 'app_market_submit requires READ COMMITTED isolation' USING ERRCODE = 'invalid_transaction_state';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('app_market:' || acct::text, 0));
  IF NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = p_user) THEN RAISE EXCEPTION 'not_a_member'; END IF;
  SELECT x.app_id, x.bundle_sha256, x.manifest INTO v FROM public.app_versions x WHERE x.id = p_version AND x.account_id = acct;
  IF NOT FOUND THEN RAISE EXCEPTION 'version_not_found'; END IF;
  -- The kind comes from the stored manifest and nothing the caller sends. Anything that is not exactly none or d is not listable in this release.
  kind := public.app_market_backend_kind(v.manifest);
  IF kind NOT IN ('none', 'd') THEN RAISE EXCEPTION 'backend_kind_not_listable'; END IF;
  IF jsonb_typeof(p_report) IS DISTINCT FROM 'object' OR p_report ->> 'bundle_sha256' IS DISTINCT FROM v.bundle_sha256 THEN RAISE EXCEPTION 'report_mismatch'; END IF;
  IF p_report -> 'manifest_valid' IS DISTINCT FROM 'true'::jsonb THEN RAISE EXCEPTION 'manifest_invalid'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.publisher_terms_acceptances t WHERE t.account_id = acct AND t.terms_version = p_terms) THEN RAISE EXCEPTION 'terms_not_accepted'; END IF;
  SELECT a.name INTO nm FROM public.apps a WHERE a.id = v.app_id AND a.account_id = acct;
  SELECT l.id INTO lid FROM public.app_listings l WHERE l.app_id = v.app_id AND l.account_id = acct;
  IF lid IS NULL AND EXISTS (SELECT 1 FROM public.app_listings l WHERE l.account_id = acct AND l.created_at > now() - interval '7 days') THEN RAISE EXCEPTION 'listing_rate_limited'; END IF;
  IF (SELECT count(*) FROM public.app_submissions s WHERE s.account_id = acct AND s.state = 'pending') >= 3 THEN RAISE EXCEPTION 'too_many_pending'; END IF;
  IF EXISTS (SELECT 1 FROM public.app_submissions s WHERE s.version_id = p_version AND s.state = 'pending') THEN RAISE EXCEPTION 'already_submitted'; END IF;
  IF lid IS NULL THEN
    INSERT INTO public.app_listings (account_id, app_id, name, backend_kind) VALUES (acct, v.app_id, nm, kind) RETURNING app_listings.id INTO lid;
    made := true;
  ELSE
    UPDATE public.app_listings SET backend_kind = kind, name = nm WHERE id = lid;
  END IF;
  INSERT INTO public.app_submissions (account_id, listing_id, version_id, bundle_sha256, terms_version, publisher_domains, check_report, submitted_by)
  VALUES (acct, lid, p_version, v.bundle_sha256, p_terms, COALESCE(p_domains, '{}'), p_report, p_user) RETURNING app_submissions.id INTO sid;
  RETURN QUERY SELECT sid, lid, made;
END $$;

CREATE FUNCTION app_market_withdraw(p_submission uuid, p_user uuid)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
BEGIN
  IF session_user = 'platform_ops' OR acct IS NULL THEN RAISE EXCEPTION 'app_market_withdraw: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = p_user) THEN RAISE EXCEPTION 'not_a_member'; END IF;
  UPDATE public.app_submissions SET state = 'withdrawn', decided_at = now() WHERE id = p_submission AND account_id = acct AND state = 'pending';
  IF NOT FOUND THEN RAISE EXCEPTION 'submission_not_pending'; END IF;
END $$;

-- The account export (read only), in 1179's pattern: the session's account is the scope (never an argument; unset or platform_ops is refused). check_report is machine output staff triage from and stays out.
CREATE FUNCTION app_export_publisher_terms()
RETURNS TABLE (account_id uuid, terms_version text, accepted_by uuid, accepted_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
BEGIN
  IF session_user = 'platform_ops' OR acct IS NULL THEN RAISE EXCEPTION 'app_export_publisher_terms: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  RETURN QUERY SELECT t.account_id, t.terms_version, t.accepted_by, t.accepted_at FROM public.publisher_terms_acceptances t WHERE t.account_id = acct ORDER BY t.terms_version;
END $$;

CREATE FUNCTION app_export_listings()
RETURNS TABLE (id uuid, account_id uuid, app_id uuid, name text, backend_kind text, created_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
BEGIN
  IF session_user = 'platform_ops' OR acct IS NULL THEN RAISE EXCEPTION 'app_export_listings: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  RETURN QUERY SELECT l.id, l.account_id, l.app_id, l.name, l.backend_kind, l.created_at FROM public.app_listings l WHERE l.account_id = acct ORDER BY l.id;
END $$;

CREATE FUNCTION app_export_submissions()
RETURNS TABLE (id uuid, account_id uuid, listing_id uuid, version_id uuid, state text, terms_version text, publisher_domains text[], submitted_by uuid, created_at timestamptz, decided_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
BEGIN
  IF session_user = 'platform_ops' OR acct IS NULL THEN RAISE EXCEPTION 'app_export_submissions: no account is set' USING ERRCODE = 'invalid_parameter_value'; END IF;
  RETURN QUERY SELECT s.id, s.account_id, s.listing_id, s.version_id, s.state, s.terms_version, s.publisher_domains, s.submitted_by, s.created_at, s.decided_at
    FROM public.app_submissions s WHERE s.account_id = acct ORDER BY s.id;
END $$;

REVOKE ALL ON FUNCTION app_market_backend_kind(jsonb), app_market_terms_accept(text, uuid), app_market_version_source(uuid), app_market_submit(uuid, text, text[], jsonb, uuid), app_market_withdraw(uuid, uuid), app_export_publisher_terms(), app_export_listings(), app_export_submissions() FROM PUBLIC;
ALTER FUNCTION app_market_terms_accept(text, uuid) OWNER TO app_market_definer;
ALTER FUNCTION app_market_version_source(uuid) OWNER TO app_market_definer;
ALTER FUNCTION app_market_submit(uuid, text, text[], jsonb, uuid) OWNER TO app_market_definer;
ALTER FUNCTION app_market_withdraw(uuid, uuid) OWNER TO app_market_definer;
ALTER FUNCTION app_market_backend_kind(jsonb) OWNER TO app_market_definer;
ALTER FUNCTION app_export_publisher_terms() OWNER TO app_market_definer;
ALTER FUNCTION app_export_listings() OWNER TO app_market_definer;
ALTER FUNCTION app_export_submissions() OWNER TO app_market_definer;
GRANT EXECUTE ON FUNCTION app_market_backend_kind(jsonb) TO app_market_definer;
GRANT EXECUTE ON FUNCTION app_market_terms_accept(text, uuid), app_market_version_source(uuid), app_market_submit(uuid, text, text[], jsonb, uuid), app_market_withdraw(uuid, uuid), app_export_publisher_terms(), app_export_listings(), app_export_submissions() TO app_user;
REVOKE CREATE ON SCHEMA public FROM app_market_definer;
DO $$
DECLARE
  r text;
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    FOREACH r IN ARRAY ARRAY['app_market_definer'] LOOP
      EXECUTE format('REVOKE %I FROM CURRENT_USER', r);
    END LOOP;
  END IF;
END
$$;

-- ---- the purge (1215's list, the newest, with the three tables added before `apps`: the listings' app_id is SET NULL, so they are emptied first; same attributes) ------------------------

CREATE OR REPLACE FUNCTION account_purge_tables()
RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$ SELECT ARRAY[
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
  FOREACH t IN ARRAY ARRAY['publisher_terms_acceptances', 'app_listings', 'app_submissions'] LOOP
    EXECUTE format('GRANT SELECT (account_id) ON public.%I TO account_purger', t);
    EXECUTE format('GRANT DELETE ON public.%I TO account_purger', t);
    EXECUTE format('CREATE POLICY account_purge_select ON public.%I FOR SELECT TO account_purger USING (%s)', t, own);
    EXECUTE format('CREATE POLICY account_purge_delete ON public.%I FOR DELETE TO account_purger USING (%s)', t, own);
  END LOOP;
END
$$;
