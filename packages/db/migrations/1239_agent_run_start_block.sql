-- 1239: two more things refuse a new agent run, checked inside its create transaction (0750's shape).
--
--   stopped_by_person  a person answered the item's spending question (or, for a planned PR, its parent's) with anything but raising the limit, and no person has
--                      started the work again since.
--   parent_halted      a planned PR whose parent is halted (cancelled), and no person has started the piece since.
--   parent_ended       a planned PR whose parent is closed or closed unmerged, or is merged while the piece has built nothing, and no person has started the piece since.
--                      A piece that has built something keeps its reviews and fix rounds under a merged parent.
--
-- A merged item is never refused (verification and undo of merged work must run).
--
-- WHOSE START. Nothing on the agent_runs row says whether a person or the product asked. What says it is the record of a person's press, made after the thing that
-- blocks: the audit row run_action_request writes for every request (audit_log is never purged, unlike run_action_requests), and a run handoff, which only a person
-- asks for. Not every such row is a press. The writers, by kind:
--   a person:  the product's routes (approve, re-spec, amend, Continue, Retry, a correction), an answer to a question (its resume_decision request may be filed by
--              the reconcile, actor 'system'), and "Mark done" on a setup request;
--   the dial:  run_action_request_by_dial (0901), actor 'policy';
--   a pass filing in a person's name, each marked in its own transaction: the released-pieces pass and the dial's retry ('child_launch.released'), the setup-request
--              check and the reversal's rebuild ('run_action.automatic', run_action_mark_automatic below).
-- packages/db/test/run-action-writers.test.ts fails when a new caller of run_action_request is not on one of these lists.
--
-- RACE. The lock order is the item (0750 already holds it), its parent, then the item's spending questions, all FOR SHARE. Answering a question updates its row and
-- halting or merging a parent updates its row, so either the run commits first, or this waits and reads what was committed.
--
-- NOT CHECKED: a run with no work item; the publication of a finished run ('plane_publish'); a record of work, which has no execution mode and no repository to
-- dispatch to (the Spec anchor).
--
-- The refusal is SQLSTATE HX409, which every creator already turns into "no run was made"; the message is the reason.

DO $$
DECLARE
  n text := 'work_item_start_definer';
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

GRANT USAGE ON SCHEMA public TO work_item_start_definer;
-- The UPDATE grants are only what FOR SHARE needs; each UPDATE policy's WITH CHECK is false, so the role can lock a row and change none.
GRANT SELECT (id, account_id, stage, planned_pr_key, follow_up_id, parent_id, halted_at, updated_at), UPDATE (updated_at) ON work_items TO work_item_start_definer;
GRANT SELECT (id, account_id, work_item_id, decision_type, state, answered_option, answered_at), UPDATE (state) ON decision_asks TO work_item_start_definer;
GRANT SELECT (account_id, actor, action, payload, created_at) ON audit_log TO work_item_start_definer;
-- One insert: the mark that a request was filed by the product and not pressed (run_action_mark_automatic).
GRANT INSERT (account_id, actor, action, payload, created_at) ON audit_log TO work_item_start_definer;
GRANT SELECT (account_id, item_id, created_at) ON run_handoffs TO work_item_start_definer;
GRANT SELECT (account_id, work_item_id, to_stage, created_at) ON work_item_transitions TO work_item_start_definer;
GRANT SELECT (id, account_id, work_item_id, role, status) ON agent_runs TO work_item_start_definer;

CREATE POLICY work_item_start_definer_select ON work_items FOR SELECT TO work_item_start_definer USING (true);
CREATE POLICY work_item_start_definer_lock ON work_items FOR UPDATE TO work_item_start_definer USING (true) WITH CHECK (false);
CREATE POLICY work_item_start_definer_select ON decision_asks FOR SELECT TO work_item_start_definer USING (true);
CREATE POLICY work_item_start_definer_lock ON decision_asks FOR UPDATE TO work_item_start_definer USING (true) WITH CHECK (false);
CREATE POLICY work_item_start_definer_select ON audit_log FOR SELECT TO work_item_start_definer USING (action IN ('run_action.requested', 'run_action.automatic', 'child_launch.released', 'child_launch.dial'));
CREATE POLICY work_item_start_definer_mark ON audit_log FOR INSERT TO work_item_start_definer
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid AND actor = 'policy' AND action = 'run_action.automatic');
CREATE POLICY work_item_start_definer_select ON run_handoffs FOR SELECT TO work_item_start_definer USING (true);
CREATE POLICY work_item_start_definer_select ON work_item_transitions FOR SELECT TO work_item_start_definer USING (true);
CREATE POLICY work_item_start_definer_select ON agent_runs FOR SELECT TO work_item_start_definer USING (true);

-- The spending questions of one item: the lock above and the read below both use it.
CREATE INDEX decision_asks_spend_by_item ON decision_asks (account_id, work_item_id) WHERE decision_type = 'spend_past_envelope';

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_auth_members m
      WHERE m.roleid = 'work_item_start_definer'::regrole AND m.member = current_user::regrole AND m.admin_option
    ) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on work_item_start_definer; cannot ALTER FUNCTION ... OWNER TO work_item_start_definer';
    END IF;
    GRANT work_item_start_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO work_item_start_definer;

-- NULL, or why the product may not start a run on this item. p_lock takes the share locks (the create path); a read for a screen or a sweep takes none.
-- Each statement reads a fresh snapshot (volatile, read committed), so a read after a lock wait sees what the writer committed.
CREATE FUNCTION work_item_start_block_of(p_account_id uuid, p_work_item_id uuid, p_lock boolean)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  i      record;
  p      record;
  piece  boolean;
  ids    uuid[];
  reason text;
  since  timestamptz;
BEGIN
  SELECT w.stage, w.planned_pr_key, w.follow_up_id, w.parent_id INTO i FROM public.work_items w WHERE w.id = p_work_item_id AND w.account_id = p_account_id;
  IF NOT FOUND OR i.stage = 'merged' THEN
    RETURN NULL;
  END IF;
  piece := i.planned_pr_key IS NOT NULL AND i.follow_up_id IS NULL AND i.parent_id IS NOT NULL;
  ids := CASE WHEN piece THEN ARRAY[p_work_item_id, i.parent_id] ELSE ARRAY[p_work_item_id] END;

  IF piece THEN
    IF p_lock THEN
      PERFORM 1 FROM public.work_items w WHERE w.id = i.parent_id AND w.account_id = p_account_id FOR SHARE;
    END IF;
    SELECT w.stage, w.halted_at, w.updated_at INTO p FROM public.work_items w WHERE w.id = i.parent_id AND w.account_id = p_account_id;
    IF p.halted_at IS NOT NULL THEN
      reason := 'parent_halted';
      since := p.halted_at;
    ELSIF p.stage IN ('closed', 'closed_unmerged') OR (p.stage = 'merged' AND NOT EXISTS (
        SELECT 1 FROM public.agent_runs r WHERE r.account_id = p_account_id AND r.work_item_id = p_work_item_id AND r.role = 'executor' AND r.status = 'succeeded')) THEN
      reason := 'parent_ended';
      since := COALESCE((SELECT max(t.created_at) FROM public.work_item_transitions t WHERE t.account_id = p_account_id AND t.work_item_id = i.parent_id AND t.to_stage = p.stage), p.updated_at);
    END IF;
    -- Only a press on the piece itself starts a piece whose parent will not.
    IF reason IS NOT NULL AND NOT public.work_item_person_pressed(p_account_id, p_work_item_id, NULL, since) THEN
      RETURN reason;
    END IF;
  END IF;

  IF p_lock THEN
    PERFORM 1 FROM public.decision_asks a WHERE a.account_id = p_account_id AND a.work_item_id = ANY (ids) AND a.decision_type = 'spend_past_envelope' FOR SHARE;
  END IF;
  SELECT max(a.answered_at) INTO since FROM public.decision_asks a
   WHERE a.account_id = p_account_id AND a.work_item_id = ANY (ids) AND a.decision_type = 'spend_past_envelope' AND a.state = 'answered' AND a.answered_option <> 'raise_limit';
  IF since IS NOT NULL AND NOT public.work_item_person_pressed(p_account_id, p_work_item_id, CASE WHEN piece THEN i.parent_id END, since) THEN
    RETURN 'stopped_by_person';
  END IF;
  RETURN NULL;
END;
$$;

-- No principal is read: run_action_request lets a token ask for a cancel only, so each of these kinds was asked for by a person.
-- Whether a person pressed something that starts work on the item after p_since. p_parent_id, when given, adds a person's approval of the parent (a stop recorded on
-- the parent's question is lifted by approving the parent again).
CREATE FUNCTION work_item_person_pressed(p_account_id uuid, p_work_item_id uuid, p_parent_id uuid, p_since timestamptz)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.audit_log q
     WHERE q.account_id = p_account_id AND q.action = 'run_action.requested' AND q.created_at > p_since
       -- Not a press: the dial's own request (actor 'policy', 0901), and a request a pass filed in a person's name and marked so.
       AND q.actor IS DISTINCT FROM 'policy'
       AND NOT EXISTS (SELECT 1 FROM public.audit_log x WHERE x.account_id = p_account_id AND x.action IN ('child_launch.released', 'run_action.automatic') AND x.payload ->> 'action_id' = q.payload ->> 'action_id')
       AND (
         (
              (q.payload ->> 'kind' IN ('advance_work_item', 'respec_work_item', 'amend_spec_work_item') AND q.payload ->> 'target_id' IN (p_work_item_id::text, p_parent_id::text))
           OR (q.payload ->> 'kind' = 'continue_work_item' AND q.payload ->> 'target_id' = p_work_item_id::text)
           OR (q.payload ->> 'kind' = 'retry_run' AND EXISTS (SELECT 1 FROM public.agent_runs r WHERE r.account_id = p_account_id AND r.work_item_id = p_work_item_id AND r.id::text = q.payload ->> 'target_id')))
         -- A person's answer to another question about this item. The request may be the reconcile's (principal 'system'): the answer is still the person's.
         OR (q.payload ->> 'kind' = 'resume_decision' AND EXISTS (
              SELECT 1 FROM public.decision_asks a WHERE a.account_id = p_account_id AND a.id::text = q.payload ->> 'target_id' AND a.work_item_id = p_work_item_id
                 AND a.state = 'answered' AND a.answered_at > p_since))
       )
  ) OR EXISTS (SELECT 1 FROM public.run_handoffs h WHERE h.account_id = p_account_id AND h.item_id = p_work_item_id AND h.created_at > p_since)
$$;

-- The read for a sweep or a screen: the caller's own tenant only, no locks.
CREATE FUNCTION work_item_start_block(p_work_item_id uuid)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
BEGIN
  IF session_user = 'platform_ops' OR acct IS NULL THEN
    RAISE EXCEPTION 'work_item_start_block: not permitted' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN public.work_item_start_block_of(acct, p_work_item_id, false);
END;
$$;

-- How a piece was launched, when no person launched it: 'dial' (the automatic dial), 'released' (the released-pieces pass, under its parent's approval), or NULL
-- (a person launched or restarted it, or it was never launched by the product). The sweep asks this before it restarts a piece. The caller's own tenant only.
CREATE FUNCTION work_item_machine_launch(p_work_item_id uuid)
RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  how  text;
BEGIN
  IF session_user = 'platform_ops' OR acct IS NULL THEN
    RAISE EXCEPTION 'work_item_machine_launch: not permitted' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT CASE WHEN bool_or(a.action = 'child_launch.dial') THEN 'dial' WHEN count(*) > 0 THEN 'released' END INTO how
    FROM public.audit_log a
   WHERE a.account_id = acct AND a.action IN ('child_launch.dial', 'child_launch.released') AND a.payload ->> 'child_id' = p_work_item_id::text;
  IF how IS NULL OR EXISTS (
    SELECT 1 FROM public.audit_log q
     WHERE q.account_id = acct AND q.action = 'run_action.requested' AND q.payload ->> 'target_id' = p_work_item_id::text
       AND q.payload ->> 'kind' IN ('advance_work_item', 'respec_work_item') AND q.actor IS DISTINCT FROM 'policy'
       AND NOT EXISTS (SELECT 1 FROM public.audit_log r WHERE r.account_id = acct AND r.action IN ('child_launch.released', 'run_action.automatic') AND r.payload ->> 'action_id' = q.payload ->> 'action_id')) THEN
    RETURN NULL;
  END IF;
  RETURN how;
END;
$$;

-- Records that a pass filed this request in a person's name, so it is not read as their press. In the SAME transaction as the request, under that person's session, and
-- only for a request whose own record names them. It can only make a request count for less.
CREATE FUNCTION run_action_mark_automatic(p_action_id uuid)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  usr  uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
BEGIN
  IF session_user = 'platform_ops' OR acct IS NULL OR usr IS NULL OR NOT EXISTS (
       SELECT 1 FROM public.audit_log q
        WHERE q.account_id = acct AND q.action = 'run_action.requested' AND q.actor = 'session:' || usr::text AND q.payload ->> 'action_id' = p_action_id::text) THEN
    RAISE EXCEPTION 'run_action_mark_automatic: not permitted' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO public.audit_log (account_id, actor, action, payload, created_at)
  VALUES (acct, 'policy', 'run_action.automatic', jsonb_build_object('action_id', p_action_id, 'on_behalf_of', usr), clock_timestamp());
END;
$$;

REVOKE ALL ON FUNCTION run_action_mark_automatic(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION work_item_machine_launch(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION work_item_start_block_of(uuid, uuid, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION work_item_person_pressed(uuid, uuid, uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION work_item_start_block(uuid) FROM PUBLIC;
ALTER FUNCTION work_item_start_block_of(uuid, uuid, boolean) OWNER TO work_item_start_definer;
ALTER FUNCTION work_item_person_pressed(uuid, uuid, uuid, timestamptz) OWNER TO work_item_start_definer;
ALTER FUNCTION work_item_start_block(uuid) OWNER TO work_item_start_definer;
ALTER FUNCTION work_item_machine_launch(uuid) OWNER TO work_item_start_definer;
ALTER FUNCTION run_action_mark_automatic(uuid) OWNER TO work_item_start_definer;
-- After the owner change (it rewrites the ACL entries). The create path: platform_ops inside agent_run_create, and the migration role (a direct insert).
GRANT EXECUTE ON FUNCTION work_item_start_block_of(uuid, uuid, boolean) TO platform_ops;
GRANT EXECUTE ON FUNCTION work_item_start_block_of(uuid, uuid, boolean) TO CURRENT_USER;
GRANT EXECUTE ON FUNCTION work_item_start_block(uuid) TO app_user;
GRANT EXECUTE ON FUNCTION work_item_start_block(uuid) TO receipt_writer_invoker;
GRANT EXECUTE ON FUNCTION work_item_machine_launch(uuid) TO app_user;
GRANT EXECUTE ON FUNCTION work_item_machine_launch(uuid) TO receipt_writer_invoker;
GRANT EXECUTE ON FUNCTION run_action_mark_automatic(uuid) TO app_user;
GRANT EXECUTE ON FUNCTION run_action_mark_automatic(uuid) TO receipt_writer_invoker;

REVOKE CREATE ON SCHEMA public FROM work_item_start_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE work_item_start_definer FROM CURRENT_USER;
  END IF;
END
$$;

CREATE FUNCTION agent_runs_refuse_blocked_start()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  reason text := public.work_item_start_block_of(NEW.account_id, NEW.work_item_id, true);
BEGIN
  IF reason IS NOT NULL THEN
    RAISE EXCEPTION '%', reason USING ERRCODE = 'HX409';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION agent_runs_refuse_blocked_start() FROM PUBLIC;

-- Named to fire after agent_runs_refuse_halted_item, so a halted item still says it is halted.
CREATE TRIGGER agent_runs_refuse_stopped_start
  BEFORE INSERT ON agent_runs
  FOR EACH ROW
  WHEN (NEW.work_item_id IS NOT NULL AND NEW.role <> 'plane_publish' AND (NEW.execution_mode IS NOT NULL OR NEW.dispatch_repo_id IS NOT NULL))
  EXECUTE FUNCTION agent_runs_refuse_blocked_start();
