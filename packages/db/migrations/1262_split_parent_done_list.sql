-- A split item (one Spec, several planned pull requests) stays at `spec_ready` while its parts are built. Once every planned part has merged and nothing of the family is
-- left open, the sweep closes it. This is the sweep's list across accounts of the items worth looking at: at `spec_ready`, with at least one merged planned part and no
-- part or follow-up item still going. It names (account, item, created_at) and nothing else; whether the item really is done (the approved Spec's parts, follow-ups,
-- runs) is read one item at a time under its own tenant (packages/core work-items/splitComplete.ts).
--
-- A role of its own, as the other listers have: planned_pr_child_lister's row policy shows it only triaged parts, and widening that would widen its two lists.
-- split_parent_lister is NOLOGIN, owns this one function and reads only the columns below.
--
-- A part counts only when its merge reached the default branch, so a move to `merged` now keeps that fact on its own transition row. NULL (every move made before this
-- column, and every other move) is "not known", and nothing assumes it did.
--
-- Additive: one nullable column, one role, one function, its grants and policies. Rolling the code back leaves a column nothing writes and a function nothing calls.
-- Neon shape: packages/db/neon-shape.d/1262_split_parent_done_list.conf.

ALTER TABLE work_item_transitions ADD COLUMN merged_into_default boolean;

DO $$
DECLARE
  n text := 'split_parent_lister';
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

GRANT USAGE ON SCHEMA public TO split_parent_lister;
GRANT SELECT (id, account_id, stage, parent_id, planned_pr_key, follow_up_id, created_at) ON work_items TO split_parent_lister;
GRANT SELECT (id, deleted_at, status) ON accounts TO split_parent_lister;
CREATE POLICY split_parent_lister_select ON work_items FOR SELECT TO split_parent_lister USING (stage = 'spec_ready' OR parent_id IS NOT NULL);
CREATE POLICY split_parent_lister_select ON accounts FOR SELECT TO split_parent_lister USING (deleted_at IS NULL AND status = 'active');

-- The migration role holds the new role only to hand the function over.
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'split_parent_lister'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on split_parent_lister; cannot ALTER FUNCTION ... OWNER TO it';
    END IF;
    GRANT split_parent_lister TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO split_parent_lister;

CREATE FUNCTION split_parent_done_list_due(p_limit integer, p_after_created_at timestamptz DEFAULT NULL, p_after_id uuid DEFAULT NULL)
RETURNS TABLE (account_id uuid, parent_id uuid, created_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'split_parent_done_list_due: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 200 OR (p_after_created_at IS NULL) <> (p_after_id IS NULL) THEN
    RAISE EXCEPTION 'split_parent_done_list_due: bad argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
  SELECT w.account_id, w.id, date_trunc('milliseconds', w.created_at)
    FROM public.work_items w
    JOIN public.accounts a ON a.id = w.account_id AND a.deleted_at IS NULL AND a.status = 'active'
   WHERE w.stage = 'spec_ready' AND w.planned_pr_key IS NULL
     AND EXISTS (SELECT 1 FROM public.work_items c WHERE c.account_id = w.account_id AND c.parent_id = w.id AND c.planned_pr_key IS NOT NULL AND c.follow_up_id IS NULL AND c.stage IN ('merged', 'closed'))
     AND NOT EXISTS (SELECT 1 FROM public.work_items c WHERE c.account_id = w.account_id AND c.parent_id = w.id AND c.stage NOT IN ('merged', 'closed_unmerged', 'closed'))
     AND (p_after_created_at IS NULL OR (date_trunc('milliseconds', w.created_at), w.id) > (p_after_created_at, p_after_id))
   ORDER BY date_trunc('milliseconds', w.created_at), w.id
   LIMIT p_limit;
END $$;

REVOKE ALL ON FUNCTION split_parent_done_list_due(integer, timestamptz, uuid) FROM PUBLIC;
ALTER FUNCTION split_parent_done_list_due(integer, timestamptz, uuid) OWNER TO split_parent_lister;
-- EXECUTE is granted after the transfer: changing an owner rewrites the ACL entries that named the old one.
GRANT EXECUTE ON FUNCTION split_parent_done_list_due(integer, timestamptz, uuid) TO receipt_writer_invoker;
REVOKE CREATE ON SCHEMA public FROM split_parent_lister;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE split_parent_lister FROM CURRENT_USER;
  END IF;
END
$$;
