-- D#587 bug 163 (12-16): a planned PR child that waits on a sibling was left at Triaged for good when the sibling merged, in an account whose weekly auto-start limit is
-- not confirmed. 0920's lister (planned_pr_child_list_due) names a child only while that limit is above 0, and the dial's definer refuses without it, so the sweep never
-- saw the child. A person's "Approve the Spec and build" starts the children that can start at that moment (split-parent-children.ts) but not the ones that were held.
--
-- This adds the other half of the list: the children of accounts WITHOUT a confirmed weekly limit (the two listers never name the same child). The sweep takes each one
-- through a person's own approval path in the name of the person who approved the parent, which re-checks every launch rule (planned_pr_child_blocker). Names
-- (account, child, created_at) and nothing else. Same role, shape and grants as 0920's lister; no new role and no new column grant (follow_up_id was granted in 0962).
-- Additive: new functions only (plus the audit INSERT policy of dial_start_definer, which gains one action). Rolling the code back leaves a function nothing calls. Neon shape: packages/db/neon-shape.d/1231_planned_pr_child_list_released.conf.

CREATE FUNCTION planned_pr_child_list_released(p_limit integer, p_after_created_at timestamptz DEFAULT NULL, p_after_id uuid DEFAULT NULL)
RETURNS TABLE (account_id uuid, child_id uuid, created_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'planned_pr_child_list_released: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 200 OR (p_after_created_at IS NULL) <> (p_after_id IS NULL) THEN
    RAISE EXCEPTION 'planned_pr_child_list_released: bad argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
  SELECT w.account_id, w.id, date_trunc('milliseconds', w.created_at)
    FROM public.work_items w
    JOIN public.accounts a ON a.id = w.account_id AND a.deleted_at IS NULL AND a.status = 'active'
   WHERE w.planned_pr_key IS NOT NULL AND w.parent_id IS NOT NULL AND w.follow_up_id IS NULL AND w.stage = 'triaged'
     AND NOT EXISTS (SELECT 1 FROM public.agent_runs r WHERE r.account_id = w.account_id AND r.work_item_id = w.id AND r.status <> 'cancelled')
     AND NOT EXISTS (SELECT 1 FROM public.run_action_requests q WHERE q.account_id = w.account_id AND q.kind = 'advance_work_item' AND q.target_id = w.id AND q.state IN ('accepted', 'claimed'))
     AND coalesce((SELECT e.amount_usd FROM public.approval_envelopes e
           WHERE e.account_id = w.account_id AND e.scope = 'weekly_autostart' ORDER BY e.version DESC LIMIT 1) > 0, false) = false
     AND (p_after_created_at IS NULL OR (date_trunc('milliseconds', w.created_at), w.id) > (p_after_created_at, p_after_id))
   ORDER BY date_trunc('milliseconds', w.created_at), w.id
   LIMIT p_limit;
END $$;

REVOKE ALL ON FUNCTION planned_pr_child_list_released(integer, timestamptz, uuid) FROM PUBLIC;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'planned_pr_child_lister'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on planned_pr_child_lister; cannot ALTER FUNCTION ... OWNER TO it';
    END IF;
    GRANT planned_pr_child_lister TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO planned_pr_child_lister;
ALTER FUNCTION planned_pr_child_list_released(integer, timestamptz, uuid) OWNER TO planned_pr_child_lister;
-- EXECUTE is granted after the transfer: changing an owner rewrites the ACL entries that named the old one.
GRANT EXECUTE ON FUNCTION planned_pr_child_list_released(integer, timestamptz, uuid) TO receipt_writer_invoker;
REVOKE CREATE ON SCHEMA public FROM planned_pr_child_lister;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE planned_pr_child_lister FROM CURRENT_USER;
  END IF;
END
$$;

-- ---- the audit row of a sweep's start in a person's name -----------------------------------------------------------------------------------------
-- The sweep starts a released child through the approving person's own approval path, so the request and the receipt name that person. This writes the record that an
-- automated pass did it on their behalf, the same shape as 0920's `child_launch.dial` row (actor `policy`, `on_behalf_of`). It is called in the SAME transaction as the
-- launch, under the person's session, and only for a request that really is that person's advance request for this child. EXECUTE for receipt_writer_invoker only.
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'dial_start_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on dial_start_definer; cannot ALTER FUNCTION ... OWNER TO it';
    END IF;
    GRANT dial_start_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO dial_start_definer;

DROP POLICY dial_start_definer_audit ON audit_log;
CREATE POLICY dial_start_definer_audit ON audit_log FOR INSERT TO dial_start_definer
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid AND actor = 'policy'
              AND action IN ('proposal.approved', 'run_action.requested', 'child_launch.dial', 'child_launch.released'));

CREATE FUNCTION child_launch_release_audit(p_child uuid, p_action_id uuid)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  acct   uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  usr    uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
  c      record;
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'child_launch_release_audit: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF acct IS NULL OR usr IS NULL OR NOT public.account_is_active(acct) OR NULLIF(current_setting('app.token_id', true), '') IS NOT NULL
     OR NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = acct AND m.user_id = usr AND m.role IN ('owner', 'admin')) THEN
    RAISE EXCEPTION 'child_launch_release_audit: not permitted' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_child IS NULL OR p_action_id IS NULL THEN
    RAISE EXCEPTION 'child_launch_release_audit: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT w.parent_id, w.planned_pr_key INTO c FROM public.work_items w WHERE w.id = p_child AND w.account_id = acct;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'work item not found' USING ERRCODE = 'no_data_found';
  END IF;
  IF c.planned_pr_key IS NULL OR c.parent_id IS NULL THEN
    RAISE EXCEPTION 'not_a_child' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.run_action_requests q
                  WHERE q.id = p_action_id AND q.account_id = acct AND q.kind = 'advance_work_item' AND q.target_id = p_child AND q.requested_by = 'session:' || usr::text) THEN
    RAISE EXCEPTION 'no_such_request' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  INSERT INTO public.audit_log (account_id, actor, action, payload, created_at)
  VALUES (acct, 'policy', 'child_launch.released',
          jsonb_build_object('parent_id', c.parent_id, 'child_id', p_child, 'key', c.planned_pr_key, 'action_id', p_action_id, 'on_behalf_of', usr, 'automated', true),
          clock_timestamp());
END $$;

REVOKE ALL ON FUNCTION child_launch_release_audit(uuid, uuid) FROM PUBLIC;
ALTER FUNCTION child_launch_release_audit(uuid, uuid) OWNER TO dial_start_definer;
GRANT EXECUTE ON FUNCTION child_launch_release_audit(uuid, uuid) TO receipt_writer_invoker;
REVOKE CREATE ON SCHEMA public FROM dial_start_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE dial_start_definer FROM CURRENT_USER;
  END IF;
END
$$;
