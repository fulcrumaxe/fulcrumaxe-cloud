-- D#587 bug 159 (12-16), narrowing 1228: 1228 re-pinned every triaged or needs_human child with no live run, which also moved a triaged child that had
-- started (only ended runs) and broke R11 (0920/0922: a started child keeps the version it is pinned to). This restores R11 for started triaged children:
-- a triaged child moves only if it never ran (no run but a cancelled one); a needs_human (stopped) child moves if it has no live run. Only the R6 re-pin WHERE
-- changes from 1228; pins stay forward-only.
CREATE OR REPLACE FUNCTION planned_pr_children_create(p_parent uuid, p_spec_version_id uuid)
RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  acct  uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  tbl   jsonb;
  newv  integer;
  n     integer;
  par   record;
  made  integer;
BEGIN
  IF acct IS NULL OR NOT public.account_is_active(acct) THEN
    RAISE EXCEPTION 'planned_pr_children_create: no active account in context' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_parent IS NULL OR p_spec_version_id IS NULL THEN
    RAISE EXCEPTION 'planned_pr_children_create: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- The version must be this item's own, in this tenant, and not erased: the only table read is the approved version's.
  SELECT s.frontmatter -> 'planned_prs', s.version INTO tbl, newv FROM public.spec_versions s
   WHERE s.id = p_spec_version_id AND s.account_id = acct AND s.work_item_id = p_parent AND s.erased_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'planned_pr_children_create: the Spec version is not this work item''s' USING ERRCODE = 'no_data_found';
  END IF;
  IF tbl IS NULL THEN
    RETURN 0;
  END IF;
  IF jsonb_typeof(tbl) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'planned_prs_invalid' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  n := jsonb_array_length(tbl);
  IF n < 2 THEN
    RETURN 0;
  END IF;
  IF n > 12
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(tbl) e
                 WHERE NOT coalesce(jsonb_typeof(e) = 'object' AND jsonb_typeof(e -> 'key') = 'string' AND jsonb_typeof(e -> 'title') = 'string'
                                    AND (e ->> 'key') ~ '^[a-z0-9-]{1,32}$' AND (e ->> 'key') !~ '^(fix|check)-'
                                    AND char_length(e ->> 'title') BETWEEN 1 AND 120 AND (e ->> 'title') !~ '[[:cntrl:]|`]', false))
     OR (SELECT count(DISTINCT e ->> 'key') FROM jsonb_array_elements(tbl) e) <> n THEN
    RAISE EXCEPTION 'planned_prs_invalid' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  SELECT w.repo_id, w.kind, w.provenance INTO par FROM public.work_items w WHERE w.id = p_parent AND w.account_id = acct;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'work item not found' USING ERRCODE = 'no_data_found';
  END IF;
  INSERT INTO public.work_items (account_id, repo_id, kind, provenance, title, parent_id, planned_pr_key, planned_pr_spec_version_id)
  SELECT acct, par.repo_id, par.kind, par.provenance, e.v ->> 'title', p_parent, e.v ->> 'key', p_spec_version_id
    FROM jsonb_array_elements(tbl) WITH ORDINALITY AS e (v, ord) ORDER BY e.ord
  ON CONFLICT (account_id, parent_id, planned_pr_key) WHERE planned_pr_key IS NOT NULL DO NOTHING;
  GET DIAGNOSTICS made = ROW_COUNT;
  -- R6 (bug 159: or a stopped child with no live run): a triaged child that never started and whose key is in this version moves to it. A started child, and a child whose key left the table, keep the version they have.
  UPDATE public.work_items c SET planned_pr_spec_version_id = p_spec_version_id
   WHERE c.account_id = acct AND c.parent_id = p_parent AND c.planned_pr_key IS NOT NULL
     AND c.planned_pr_key IN (SELECT e ->> 'key' FROM jsonb_array_elements(tbl) e)
     AND EXISTS (SELECT 1 FROM public.spec_versions o WHERE o.account_id = acct AND o.id = c.planned_pr_spec_version_id AND o.work_item_id = p_parent AND o.version < newv)
     AND ((c.stage = 'triaged' AND NOT EXISTS (SELECT 1 FROM public.agent_runs r WHERE r.account_id = acct AND r.work_item_id = c.id AND r.status <> 'cancelled'))
          OR (c.stage = 'needs_human' AND NOT EXISTS (SELECT 1 FROM public.agent_runs r WHERE r.account_id = acct AND r.work_item_id = c.id AND r.status NOT IN ('succeeded', 'failed', 'timed_out', 'killed_spend', 'refused_spend', 'cancelled'))))
     AND NOT EXISTS (SELECT 1 FROM public.run_action_requests q WHERE q.account_id = acct AND q.kind = 'advance_work_item' AND q.target_id = c.id AND q.state IN ('accepted', 'claimed'));
  RETURN made;
END $$;

