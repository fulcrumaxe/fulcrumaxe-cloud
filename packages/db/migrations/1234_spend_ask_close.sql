-- Spending questions that close by themselves (D#6).
--
-- A "raise the limit or stop the item" ask (spend_past_envelope) stayed open after the limit was raised and the work had moved on, quoting limits that no longer
-- held. The worker's tick now closes such a question; the rule for "nothing waits on it" is in the application (core/src/decisions/spendAskState.ts), this file
-- gives it the two narrow doors it needs.
--
--   decision_asks_withdrawn_reason_known   the CHECK gains `work_moved_on` and `limit_covered`. Only the close function below writes them, so a deploy that
--                                          still runs the previous code never meets them.
--   decision_ask_spend_open(after, limit)  SECURITY DEFINER, owned by receipt_writer, EXECUTE for receipt_writer_invoker only. The ids of the open and overdue
--                                          spending questions across accounts, in id order, at most 500, after a given id.
--   decision_ask_withdraw_spend(ask, why)  SECURITY DEFINER, same owner and grant. Closes ONE open or overdue spending question of the session's account and
--                                          writes one audit row. It can only withdraw: an answered or proceeded ask is never touched.
--   envelope_pause_ask_record              restated from 0865. One difference: when the ask remembered for (item, envelope, version) was closed by the close
--                                          function (work_moved_on, limit_covered), the memory now names the new ask, so the question can be asked anew.
--   decision_ask_withdraw                  restated from 0991. One difference: for a spending question, an executor run that never started (refused_spend,
--                                          pending, cancelled) no longer counts as newer work. A build the limit refused used to withdraw the very question
--                                          about that refusal on the next tick.
--
-- Expand-only: a wider CHECK, a partial index, two new functions, one new policy on audit_log and one on envelope_pause_asks.

ALTER TABLE decision_asks DROP CONSTRAINT decision_asks_withdrawn_reason_known;
ALTER TABLE decision_asks
  ADD CONSTRAINT decision_asks_withdrawn_reason_known
    CHECK (withdrawn_reason IS NULL OR withdrawn_reason IN ('item_closed', 'item_halted', 'superseded', 'run_moved_on', 'work_moved_on', 'limit_covered')) NOT VALID;
ALTER TABLE decision_asks VALIDATE CONSTRAINT decision_asks_withdrawn_reason_known;

CREATE INDEX decision_asks_spend_open ON decision_asks (id) WHERE decision_type = 'spend_past_envelope' AND state IN ('open', 'overdue');

-- The audit row of a closing (0913 gave receipt_writer the INSERT columns; its own policy there admits only the start gate's action).
CREATE POLICY receipt_writer_spend_ask_audit ON audit_log FOR INSERT TO receipt_writer
  WITH CHECK (action = 'decision_ask.closed' AND actor = 'system' AND account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

GRANT SELECT (state, answered_option) ON decision_asks TO envelope_definer;
GRANT SELECT (ask_id), UPDATE (ask_id) ON envelope_pause_asks TO envelope_definer;
CREATE POLICY envelope_definer_update ON envelope_pause_asks FOR UPDATE TO envelope_definer
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid)
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

-- Ownership bracket (0826's shape) for the two receipt_writer functions and the restated sweep.
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_auth_members m
      WHERE m.roleid = 'receipt_writer'::regrole AND m.member = current_user::regrole AND m.admin_option
    ) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on receipt_writer; cannot create or replace its functions';
    END IF;
    GRANT receipt_writer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO receipt_writer;

CREATE FUNCTION decision_ask_spend_open(p_after uuid, p_limit integer)
RETURNS TABLE (o_account_id uuid, o_ask_id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'ask_spend_open_bad_limit: the limit is 1 to 500' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
  SELECT a.account_id, a.id FROM public.decision_asks a
   WHERE a.decision_type = 'spend_past_envelope' AND a.state IN ('open', 'overdue')
     AND a.id > COALESCE(p_after, '00000000-0000-0000-0000-000000000000'::uuid)
   ORDER BY a.id
   LIMIT p_limit;
END;
$$;

CREATE FUNCTION decision_ask_withdraw_spend(p_ask_id uuid, p_reason text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_tenant  uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  v_account uuid;
  v_item    uuid;
BEGIN
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'ask_no_tenant: app.account_id is not set' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_ask_id IS NULL OR p_reason IS NULL OR p_reason NOT IN ('work_moved_on', 'limit_covered', 'superseded') THEN
    RAISE EXCEPTION 'decision_ask_withdraw_spend: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- The same compare-and-set on the state that a person's answer uses: exactly one of the two wins.
  UPDATE public.decision_asks
     SET state = 'withdrawn', withdrawn_reason = p_reason
   WHERE id = p_ask_id AND account_id = v_tenant AND decision_type = 'spend_past_envelope' AND state IN ('open', 'overdue')
  RETURNING account_id, work_item_id INTO v_account, v_item;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  INSERT INTO public.audit_log (account_id, actor, action, payload, created_at)
  VALUES (v_account, 'system', 'decision_ask.closed',
          jsonb_build_object('ask_id', p_ask_id, 'work_item_id', v_item, 'decision_type', 'spend_past_envelope', 'reason', p_reason),
          clock_timestamp());
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION decision_ask_spend_open(uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION decision_ask_withdraw_spend(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION decision_ask_spend_open(uuid, integer) TO receipt_writer_invoker;
GRANT EXECUTE ON FUNCTION decision_ask_withdraw_spend(uuid, text) TO receipt_writer_invoker;
ALTER FUNCTION decision_ask_spend_open(uuid, integer) OWNER TO receipt_writer;
ALTER FUNCTION decision_ask_withdraw_spend(uuid, text) OWNER TO receipt_writer;

-- 0991's body; only the two "newer executor run" tests change. For a spending question such a run must have started (not refused, pending, cancelled or paused), after the
-- question was asked, with no refused start of the item still unmet: what waits for money keeps its question.
CREATE OR REPLACE FUNCTION decision_ask_withdraw(p_limit integer)
RETURNS TABLE (o_ask_id uuid, o_reason text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'ask_withdraw_bad_limit: the limit is 1 to 500' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
  WITH due AS (
    SELECT a.id AS due_id,
           CASE WHEN w.stage IN ('merged', 'closed_unmerged', 'closed') THEN 'item_closed'
                WHEN w.halted_at IS NOT NULL THEN 'item_halted'
                WHEN EXISTS (
                  SELECT 1 FROM public.agent_runs r2
                   WHERE r2.account_id = a.account_id AND r2.work_item_id = a.work_item_id AND r2.role = 'executor'
                     AND (a.decision_type <> 'spend_past_envelope' OR (
                       r2.status NOT IN ('refused_spend', 'pending', 'cancelled', 'paused') AND r2.created_at > a.raised_at
                       AND NOT EXISTS (
                         SELECT 1 FROM public.agent_runs f
                          WHERE f.account_id = a.account_id AND f.work_item_id = a.work_item_id AND f.status = 'refused_spend'
                            AND NOT EXISTS (SELECT 1 FROM public.agent_runs l
                                             WHERE l.account_id = a.account_id AND l.work_item_id = a.work_item_id AND l.role = f.role AND l.created_at > f.created_at
                                               AND l.status NOT IN ('refused_spend', 'pending', 'cancelled', 'paused')))))
                     AND r2.created_at > COALESCE(
                       (SELECT r1.created_at FROM public.agent_runs r1 WHERE r1.account_id = a.account_id AND r1.id = a.run_id),
                       a.raised_at)) THEN 'superseded'
                ELSE 'run_moved_on' END AS due_why
      FROM public.decision_asks a
      JOIN public.work_items w ON w.account_id = a.account_id AND w.id = a.work_item_id
     WHERE a.state IN ('open', 'overdue')
       AND (
         w.stage IN ('merged', 'closed_unmerged', 'closed')
         OR w.halted_at IS NOT NULL
         OR EXISTS (
           SELECT 1 FROM public.agent_runs r2
            WHERE r2.account_id = a.account_id AND r2.work_item_id = a.work_item_id AND r2.role = 'executor'
              AND (a.decision_type <> 'spend_past_envelope' OR (
                r2.status NOT IN ('refused_spend', 'pending', 'cancelled', 'paused') AND r2.created_at > a.raised_at
                AND NOT EXISTS (
                  SELECT 1 FROM public.agent_runs f
                   WHERE f.account_id = a.account_id AND f.work_item_id = a.work_item_id AND f.status = 'refused_spend'
                     AND NOT EXISTS (SELECT 1 FROM public.agent_runs l
                                      WHERE l.account_id = a.account_id AND l.work_item_id = a.work_item_id AND l.role = f.role AND l.created_at > f.created_at
                                        AND l.status NOT IN ('refused_spend', 'pending', 'cancelled', 'paused')))))
              AND r2.created_at > COALESCE(
                (SELECT r1.created_at FROM public.agent_runs r1 WHERE r1.account_id = a.account_id AND r1.id = a.run_id),
                a.raised_at))
         -- A member-plan ask waits only while its run does: pending, unapproved and unclaimed. Any other state of the run (approved elsewhere, claimed, cancelled,
         -- finished, gone) leaves nobody who can answer it.
         OR (a.decision_type = 'runner_run_on_member_plan' AND a.run_id IS NOT NULL AND NOT EXISTS (
           SELECT 1 FROM public.agent_runs m
            WHERE m.account_id = a.account_id AND m.id = a.run_id AND m.status = 'pending' AND m.approved_by IS NULL AND m.runner_id IS NULL))
       )
     ORDER BY a.raised_at, a.id
     LIMIT p_limit
       FOR UPDATE OF a SKIP LOCKED
  ),
  moved AS (
    UPDATE public.decision_asks d
       SET state = 'withdrawn', withdrawn_reason = due.due_why
      FROM due
     WHERE d.id = due.due_id AND d.state IN ('open', 'overdue')
  )
  -- Every row in `due` is locked FOR UPDATE above, so the rows listed here are exactly the rows moved (see 0826 for why the UPDATE has no RETURNING).
  SELECT due.due_id, due.due_why FROM due;
END;
$$;

REVOKE CREATE ON SCHEMA public FROM receipt_writer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE receipt_writer FROM CURRENT_USER;
  END IF;
END
$$;

-- Ownership bracket (0865's shape) for envelope_definer's own function.
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_auth_members m
      WHERE m.roleid = 'envelope_definer'::regrole AND m.member = current_user::regrole AND m.admin_option
    ) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on envelope_definer; cannot replace its function';
    END IF;
    GRANT envelope_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO envelope_definer;

-- 0865's body; only the ON CONFLICT clause changes: the memory row moves to the new question when the old one was closed (any withdrawal) or answered with "raise" or
-- "keep the limit". An open question, a "stop" or "deny" answer and a rule's deny receipt are never replaced.
CREATE OR REPLACE FUNCTION envelope_pause_ask_record(p_work_item_id uuid, p_envelope_id uuid, p_version integer, p_ask_id uuid)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  item_envelope uuid;
  n integer;
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'envelope_pause_ask_record: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF acct IS NULL OR NOT public.account_is_active(acct) THEN
    RAISE EXCEPTION 'envelope_pause_ask_record: not permitted' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_work_item_id IS NULL OR p_envelope_id IS NULL OR p_ask_id IS NULL OR p_version IS NULL OR p_version < 1 THEN
    RAISE EXCEPTION 'envelope_pause_ask_record: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT w.envelope_id INTO item_envelope FROM public.work_items w WHERE w.id = p_work_item_id AND w.account_id = acct;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'work item not found' USING ERRCODE = 'no_data_found';
  END IF;
  IF item_envelope IS DISTINCT FROM p_envelope_id THEN
    RAISE EXCEPTION 'envelope_mismatch' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.approval_envelopes v WHERE v.account_id = acct AND v.id = p_envelope_id AND v.version = p_version) THEN
    RAISE EXCEPTION 'envelope not found' USING ERRCODE = 'no_data_found';
  END IF;
  -- The memory exists only beside the ask it stands for: a real spend_past_envelope ask on this item.
  IF NOT EXISTS (SELECT 1 FROM public.decision_asks a WHERE a.account_id = acct AND a.id = p_ask_id AND a.work_item_id = p_work_item_id AND a.decision_type = 'spend_past_envelope') THEN
    RAISE EXCEPTION 'no_such_ask' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;

  INSERT INTO public.envelope_pause_asks AS m (account_id, work_item_id, envelope_id, envelope_version, ask_id)
  VALUES (acct, p_work_item_id, p_envelope_id, p_version, p_ask_id)
  ON CONFLICT (account_id, work_item_id, envelope_id, envelope_version) DO UPDATE SET ask_id = EXCLUDED.ask_id
    WHERE EXISTS (SELECT 1 FROM public.decision_asks o WHERE o.account_id = acct AND o.id = m.ask_id AND (o.state = 'withdrawn' OR (o.state = 'answered' AND o.answered_option = 'raise_limit')));
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n = 1;
END $$;

REVOKE CREATE ON SCHEMA public FROM envelope_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE envelope_definer FROM CURRENT_USER;
  END IF;
END
$$;
