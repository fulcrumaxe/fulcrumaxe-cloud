-- A spending-limit question without a run can be answered.
--
-- The question "raise the limit, or stop this item" can be due before the item has had any run: its first round of seats does not fit the limit as a whole, so
-- nothing is started and no run is written. decision_ask_answer (0797) refused every ask without a run, so such a question could not be asked usefully.
--
-- The one change: `spend_past_envelope` may be answered with no run. Every other type without a run is still refused (`ask_no_run`). For the run-less answer the
-- receipt is tied to the ask by its work item instead of by a run. All other checks are as before, and so are the owner and the grants (CREATE OR REPLACE keeps
-- both; the columns read here were granted to receipt_writer by 0797, 0826 and 0913).

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_auth_members m
      WHERE m.roleid = 'receipt_writer'::regrole AND m.member = current_user::regrole AND m.admin_option
    ) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on receipt_writer; cannot replace a function it owns';
    END IF;
    GRANT receipt_writer TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO receipt_writer;
SET LOCAL ROLE receipt_writer;

CREATE OR REPLACE FUNCTION decision_ask_answer(
  p_ask_id     uuid,
  p_choice     text,
  p_receipt_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_tenant  uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  v_token   text := NULLIF(current_setting('app.token_id', true), '');
  v_user    uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
  v_role    text;
  v_ask     record;
BEGIN
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'ask_no_tenant: app.account_id is not set' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_token IS NOT NULL OR v_user IS NULL THEN
    RAISE EXCEPTION 'ask_session_required: only a signed-in person can answer an ask' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT m.role INTO v_role FROM public.account_members m WHERE m.account_id = v_tenant AND m.user_id = v_user;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ask_session_required: the user is not a member of this account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'ask_forbidden: answering an ask needs the owner or admin role' USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT a.id, a.decision_type, a.options, a.run_id, a.work_item_id INTO v_ask
    FROM public.decision_asks a WHERE a.id = p_ask_id AND a.account_id = v_tenant;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ask_not_found: no such ask in this account' USING ERRCODE = 'no_data_found';
  END IF;
  IF p_choice IS NULL OR (p_choice <> 'deny'
     AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_ask.options) o WHERE o ->> 'id' = p_choice)) THEN
    RAISE EXCEPTION 'ask_bad_choice: the choice is not one of the ask''s options' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_ask.run_id IS NULL AND v_ask.decision_type <> 'spend_past_envelope' THEN
    RAISE EXCEPTION 'ask_no_run: the ask was raised without a run' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF p_receipt_id IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM public.decision_receipts r
        WHERE r.id = p_receipt_id AND r.account_id = v_tenant
          AND r.decision_type = v_ask.decision_type AND r.chosen = p_choice
          AND r.run_id IS NOT DISTINCT FROM v_ask.run_id AND (v_ask.run_id IS NOT NULL OR r.work_item_id = v_ask.work_item_id)
          AND r.actor = v_user::text)
     OR EXISTS (
       SELECT 1 FROM public.decision_asks o WHERE o.receipt_id = p_receipt_id AND o.id <> p_ask_id) THEN
    RAISE EXCEPTION 'ask_receipt_mismatch: the receipt is not this person''s receipt for this ask' USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  UPDATE public.decision_asks
     SET state = 'answered', answered_option = p_choice, answered_by = v_user, answered_at = now(), receipt_id = p_receipt_id
   WHERE id = p_ask_id AND account_id = v_tenant AND state IN ('open', 'overdue');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ask_already_answered: the ask is no longer open' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END;
$$;

RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM receipt_writer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE receipt_writer FROM CURRENT_USER;
  END IF;
END
$$;
