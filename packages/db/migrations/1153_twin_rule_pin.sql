-- FU-413 (PH-4.10ak): pin the approved rule files of a private twin.
--
-- A twin publish (since #1456) reads its scan rules (the private-name rule file and the plan-figure rule file) from the last published version, and refuses a range that changed one, until a person approves the
-- change. Nothing could approve it. This is the approval, and the pin the signed publish job then carries.
--
--   1. repo_twins.approved_rule_files   jsonb, the sha of each rule file a person approved: {"identifier": {"path": ..., "sha": <40 hex>}, "plan_data": {...}}. Bound to the path it was approved at, so a rule file moved to
--                                       another path is unpinned again. NULL, or a slot missing, is UNPINNED: a twin that has never had a change approved keeps #1456's rule (the rule file at the head must be the one at the
--                                       published base), which is the strictest one there is. The first approval is what pins; the sha is of a git object, never content.
--      repo_twins.rules_approved_by / _at   who approved last, and when.
--      repo_twins.rule_change           jsonb, what the runner saw when it refused a range for a changed rule file: {"identifier": {"path", "old", "new"}, "plan_data": {...}, "base", "head"} (git shas only; "old" is the
--                                       sha at the published base, or null when the file was not there). It is what the card shows and what an approval is held to.
--      A revived twin (twin_record on a removed row) keeps these; a stale pin can only refuse a publish, never let one through, so it fails closed.
--   2. twin_publish_rule_change_record (machine_jobs_owner)  the runner's own report of a refused range, in the report's own transaction and BEFORE the failed step is recorded (the failed step ends the job and refuses the
--                                       twin). It checks the shape, binds each slot to the twin's CURRENT rule path, takes base and head from the signed job and writes rule_change. EXECUTE for app_user alone (the runner's session).
--   3. twin_rules_approve (repo_twins_owner)  an owner or admin of the session's active account approves the pending change. The caller names the shas it was shown; any difference from the pending ones (the runner saw a
--                                       newer change, the path moved) answers 'changed' and writes nothing. It pins them, clears the pending change and the refusal (the twin is ready again) and writes one audit row, 'twin.rules_approved'.
--   4. repo_twins_owner_audit is restated: 1118's list plus 'twin.rules_approved'.
--   5. twin_publish_push_grant (1110, restated in 1115) is restated: the pins the job was signed with must equal the twin's live approved pins, or no credential is handed out ('set_changed', as for the private set).
--
-- Depends on 1097 (repo_twins and its owner role), 1110 (twin_publish_job_lock) and 1115 (the push grant it restates), so it is held back with them. Numbered 1153 by the Team Lead.
-- Rollback: DROP FUNCTION twin_rules_approve(uuid, text, text), twin_publish_rule_change_record(uuid, uuid, jsonb); restore 1118's audit policy; DROP COLUMN the four columns.

ALTER TABLE repo_twins
  ADD COLUMN approved_rule_files jsonb CONSTRAINT repo_twins_approved_rule_files_check
    CHECK (approved_rule_files IS NULL OR (jsonb_typeof(approved_rule_files) = 'object' AND octet_length(approved_rule_files::text) <= 1024 AND (approved_rule_files - 'identifier' - 'plan_data') = '{}'::jsonb)),
  ADD COLUMN rules_approved_by uuid REFERENCES users (id) ON DELETE SET NULL,
  ADD COLUMN rules_approved_at timestamptz,
  ADD COLUMN rule_change jsonb CONSTRAINT repo_twins_rule_change_check
    CHECK (rule_change IS NULL OR (jsonb_typeof(rule_change) = 'object' AND octet_length(rule_change::text) <= 2048 AND (rule_change - 'identifier' - 'plan_data' - 'base' - 'head') = '{}'::jsonb));

-- Column-scoped, as 1150: app_user reads the table (RLS) and writes none of it. Only the two definers' owners write these columns, and only these.
GRANT UPDATE (approved_rule_files, rules_approved_by, rules_approved_at, rule_change) ON repo_twins TO repo_twins_owner;

DROP POLICY repo_twins_owner_audit ON audit_log;
CREATE POLICY repo_twins_owner_audit ON audit_log FOR INSERT TO repo_twins_owner
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
              AND action IN ('twin.created', 'twin.paused', 'twin.resumed', 'twin.removed', 'twin.connected', 'twin.paths_changed', 'twin.install_paths_added', 'twin.refused', 'twin.merged', 'twin.issue_brought', 'twin.rules_approved'));

-- ---- twin_rules_approve (repo_twins_owner) --------------------------------------------------------------------------------------------------------------

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'repo_twins_owner'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on repo_twins_owner; cannot ALTER FUNCTION ... OWNER TO repo_twins_owner';
    END IF;
    GRANT repo_twins_owner TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO repo_twins_owner;

-- o_result: ok | not_found | bad_state (the twin is not refused for a changed rule file, or nothing is pending) | changed (the shas the caller was shown are not the pending ones, or the rule path moved).
-- p_identifier and p_plan_data are the shas the person approved, per slot; a slot that is pending needs its sha and a slot that is not pending takes none.
CREATE FUNCTION twin_rules_approve(p_twin uuid, p_identifier text, p_plan_data text) RETURNS TABLE (o_result text)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  usr  uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
  v    public.repo_twins%ROWTYPE;
  slot text;
  given text;
  pending jsonb;
  pinned jsonb;
  shas jsonb := '{}'::jsonb;
BEGIN
  IF acct IS NULL OR usr IS NULL OR NOT EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = acct AND a.deleted_at IS NULL) OR NOT public.account_is_active(acct)
     OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL
     OR NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = usr AND m.role IN ('owner', 'admin')) THEN
    RAISE EXCEPTION 'twin_rules_approve: caller is not an owner or admin of an active account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_twin IS NULL OR (p_identifier IS NULL AND p_plan_data IS NULL) OR (p_identifier IS NOT NULL AND p_identifier !~ '^[0-9a-f]{40}$') OR (p_plan_data IS NOT NULL AND p_plan_data !~ '^[0-9a-f]{40}$') THEN
    RAISE EXCEPTION 'twin_rules_approve: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO v FROM public.repo_twins t WHERE t.id = p_twin AND t.account_id = acct FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'; RETURN;
  END IF;
  IF v.state <> 'refused' OR v.failure_code IS DISTINCT FROM 'scan_refused' OR v.failure_reason IS DISTINCT FROM 'rule_file_changed' OR v.rule_change IS NULL
     OR (v.rule_change - 'base' - 'head') = '{}'::jsonb THEN
    RETURN QUERY SELECT 'bad_state'; RETURN;
  END IF;
  pinned := COALESCE(v.approved_rule_files, '{}'::jsonb);
  FOREACH slot IN ARRAY ARRAY['identifier', 'plan_data'] LOOP
    given := CASE slot WHEN 'identifier' THEN p_identifier ELSE p_plan_data END;
    pending := v.rule_change -> slot;
    IF pending IS NULL THEN
      IF given IS NOT NULL THEN RETURN QUERY SELECT 'changed'; RETURN; END IF;
      CONTINUE;
    END IF;
    -- The pending change names the path it was seen at; it must still be the twin's rule path for that slot, and the sha the caller saw must be the sha the runner saw.
    IF given IS DISTINCT FROM (pending ->> 'new')
       OR (pending ->> 'path') IS DISTINCT FROM (CASE slot WHEN 'identifier' THEN v.identifier_rules_path ELSE v.plan_data_rules_path END) THEN
      RETURN QUERY SELECT 'changed'; RETURN;
    END IF;
    pinned := pinned || jsonb_build_object(slot, jsonb_build_object('path', pending ->> 'path', 'sha', given));
    shas := shas || jsonb_build_object(slot, jsonb_build_object('old', pending -> 'old', 'new', given));
  END LOOP;
  UPDATE public.repo_twins SET approved_rule_files = pinned, rules_approved_by = usr, rules_approved_at = now(), rule_change = NULL,
         state = 'ready', failure_code = NULL, failure_reason = NULL, failure_at = NULL, updated_at = now()
   WHERE id = v.id AND account_id = acct;
  INSERT INTO public.audit_log (account_id, actor, action, payload, created_at)
  VALUES (acct, usr::text, 'twin.rules_approved', jsonb_build_object('twin_id', v.id, 'public_repo_id', v.public_repo_id, 'private_repo_id', v.private_repo_id, 'files', shas), clock_timestamp());
  RETURN QUERY SELECT 'ok';
END;
$$;

REVOKE ALL ON FUNCTION twin_rules_approve(uuid, text, text) FROM PUBLIC;
ALTER FUNCTION twin_rules_approve(uuid, text, text) OWNER TO repo_twins_owner;
-- EXECUTE after the transfer (a transfer rewrites the ACL entries that named the old owner).
GRANT EXECUTE ON FUNCTION twin_rules_approve(uuid, text, text) TO app_user;

REVOKE CREATE ON SCHEMA public FROM repo_twins_owner;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE repo_twins_owner FROM CURRENT_USER;
  END IF;
END
$$;

-- ---- twin_publish_rule_change_record (machine_jobs_owner) -----------------------------------------------------------------------------------------------

DO $$
DECLARE
  owner_name text := (SELECT pg_get_userbyid(p.proowner) FROM pg_proc p WHERE p.oid = 'public.twin_publish_job_lock(uuid, uuid)'::regprocedure);
  super boolean := (SELECT rolsuper FROM pg_roles WHERE rolname = current_user);
BEGIN
  IF owner_name IS DISTINCT FROM 'machine_jobs_owner' THEN
    RAISE EXCEPTION 'twin_publish_job_lock is owned by %, not machine_jobs_owner', owner_name;
  END IF;
  IF NOT super THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = owner_name::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on %; cannot create twin_publish_rule_change_record', owner_name;
    END IF;
    EXECUTE format('GRANT %I TO CURRENT_USER WITH INHERIT TRUE, SET TRUE', owner_name);
  END IF;
  EXECUTE format('GRANT CREATE ON SCHEMA public TO %I', owner_name);
  EXECUTE format('GRANT UPDATE (rule_change) ON repo_twins TO %I', owner_name);
  EXECUTE format('GRANT SELECT (approved_rule_files) ON repo_twins TO %I', owner_name);

  -- The runner's report that it refused a range because a declared rule file is not the one approved (or, unpinned, not the one at the published base). The runner's own delivered, current job of this setup (the job lock),
  -- before the failed step is reported: a failed step ends the job and refuses the twin. p_change is {"identifier": {"path", "old", "new"}, "plan_data": {...}}: only those two slots, at least one, each path the twin's CURRENT
  -- rule path for the slot, "old" a git sha or null, "new" a git sha different from it. Base and head are the signed job's, never the runner's word. Nothing of a file's content is in here.
  -- Answers ok | not_found | superseded | not_active (the lock's) | invalid.
  CREATE FUNCTION public.twin_publish_rule_change_record(p_setup uuid, p_job uuid, p_change jsonb) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $f$
  DECLARE
    acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
    l record;
    v_twin uuid;
    v_identifier_path text;
    v_plan_path text;
    slot text;
    one jsonb;
    out jsonb := '{}'::jsonb;
    v_base text;
    v_head text;
    v_path text;
  BEGIN
    IF p_change IS NULL OR jsonb_typeof(p_change) <> 'object' OR p_change = '{}'::jsonb OR (p_change - 'identifier' - 'plan_data') <> '{}'::jsonb OR octet_length(p_change::text) > 1024 THEN RETURN 'invalid'; END IF;
    SELECT * INTO l FROM public.twin_publish_job_lock(p_setup, p_job);
    IF l.o_result <> 'ok' THEN RETURN l.o_result; END IF;
    SELECT x.id, x.identifier_rules_path, x.plan_data_rules_path INTO v_twin, v_identifier_path, v_plan_path FROM public.repo_twins x WHERE x.id = l.o_twin AND x.account_id = acct FOR UPDATE;
    IF NOT FOUND THEN RETURN 'not_found'; END IF;
    SELECT x.job #>> '{job,args,private,base}', x.job #>> '{job,args,private,head}' INTO v_base, v_head FROM public.machine_jobs x WHERE x.id = p_job AND x.account_id = acct;
    IF v_base IS NULL OR v_head IS NULL OR v_base !~ '^[0-9a-f]{40}$' OR v_head !~ '^[0-9a-f]{40}$' THEN RETURN 'invalid'; END IF;
    FOREACH slot IN ARRAY ARRAY['identifier', 'plan_data'] LOOP
      one := p_change -> slot;
      IF one IS NULL THEN CONTINUE; END IF;
      v_path := CASE slot WHEN 'identifier' THEN v_identifier_path ELSE v_plan_path END;
      IF jsonb_typeof(one) <> 'object' OR (one - 'path' - 'old' - 'new') <> '{}'::jsonb OR NOT (one ? 'path' AND one ? 'old' AND one ? 'new')
         OR jsonb_typeof(one -> 'path') <> 'string' OR (one ->> 'path') IS DISTINCT FROM v_path
         OR jsonb_typeof(one -> 'new') <> 'string' OR (one ->> 'new') !~ '^[0-9a-f]{40}$'
         OR (jsonb_typeof(one -> 'old') <> 'null' AND (jsonb_typeof(one -> 'old') <> 'string' OR (one ->> 'old') !~ '^[0-9a-f]{40}$'))
         OR (one ->> 'old') IS NOT DISTINCT FROM (one ->> 'new') THEN
        RETURN 'invalid';
      END IF;
      out := out || jsonb_build_object(slot, jsonb_build_object('path', one ->> 'path', 'old', one -> 'old', 'new', one ->> 'new'));
    END LOOP;
    UPDATE public.repo_twins SET rule_change = out || jsonb_build_object('base', v_base, 'head', v_head) WHERE id = v_twin AND account_id = acct;
    RETURN 'ok';
  END;
  $f$;

  -- 1115's twin_publish_push_grant, restated with one more fence, held like the private set (`set_changed`): the pins the job was SIGNED with must be exactly the twin's live approved pins now (a slot counts only while the twin's rule path
  -- is still the path it was approved at; a job with no pins matches a twin with none). The runner already holds each pinned rule file at the push's head to its signed sha, so this makes the signed sha the approved one at the moment the
  -- credential is handed out: a pin that moved, was never approved or no longer applies mints nothing. The database never sees a git object, so the head's own sha is the runner's check; this one is the cloud's. Everything else is 1115's.
  CREATE OR REPLACE FUNCTION public.twin_publish_push_grant(p_setup uuid, p_job uuid) RETURNS TABLE (o_result text, o_repo_id uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $f$
  DECLARE
    acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
    l record;
  BEGIN
    SELECT * INTO l FROM public.twin_publish_job_lock(p_setup, p_job);
    IF l.o_result <> 'ok' THEN RETURN QUERY SELECT l.o_result, NULL::uuid; RETURN; END IF;
    IF COALESCE(l.o_last_seq, -1) < 2 THEN RETURN QUERY SELECT 'not_ready', NULL::uuid; RETURN; END IF;
    IF l.o_pushed THEN RETURN QUERY SELECT 'already_issued', NULL::uuid; RETURN; END IF;
    IF EXISTS (SELECT 1 FROM public.machine_jobs x WHERE x.id = p_job AND x.account_id = acct AND x.job #>> '{job,args,replaces_head}' IS NOT NULL)
       AND NOT EXISTS (SELECT 1 FROM public.repo_twins t WHERE t.id = l.o_twin AND t.account_id = acct AND t.publish_pr IS NOT NULL) THEN
      RETURN QUERY SELECT 'superseded', NULL::uuid; RETURN;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.repo_twins t JOIN public.machine_jobs x ON x.id = p_job AND x.account_id = acct
       WHERE t.id = l.o_twin AND t.account_id = acct AND t.published_private_sha = x.job #>> '{job,args,private,base}'
         AND x.job #> '{job,args,private_set}' = jsonb_build_object('overlay_globs', t.overlay_globs, 'install_paths', t.install_paths, 'blob_globs', t.binary_globs, 'identifier_rules_path', t.identifier_rules_path, 'plan_data_rules_path', t.plan_data_rules_path)
         AND COALESCE(x.job #> '{job,args,rule_pins}', '{}'::jsonb) = jsonb_strip_nulls(jsonb_build_object(
               'identifier', CASE WHEN t.approved_rule_files -> 'identifier' ->> 'path' = t.identifier_rules_path THEN t.approved_rule_files -> 'identifier' ->> 'sha' END,
               'plan_data', CASE WHEN t.approved_rule_files -> 'plan_data' ->> 'path' = t.plan_data_rules_path THEN t.approved_rule_files -> 'plan_data' ->> 'sha' END))
    ) THEN
      RETURN QUERY SELECT 'set_changed', NULL::uuid; RETURN;
    END IF;
    UPDATE public.machine_jobs SET push_token_at = now() WHERE id = p_job AND account_id = acct;
    RETURN QUERY SELECT 'ok', l.o_public_repo;
  END;
  $f$;

  REVOKE ALL ON FUNCTION public.twin_publish_rule_change_record(uuid, uuid, jsonb) FROM PUBLIC;
  EXECUTE format('ALTER FUNCTION public.twin_publish_rule_change_record(uuid, uuid, jsonb) OWNER TO %I', owner_name);
  GRANT EXECUTE ON FUNCTION public.twin_publish_rule_change_record(uuid, uuid, jsonb) TO app_user;

  EXECUTE format('REVOKE CREATE ON SCHEMA public FROM %I', owner_name);
  IF NOT super THEN
    EXECUTE format('REVOKE %I FROM CURRENT_USER', owner_name);
  END IF;
END
$$;
