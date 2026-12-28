-- In a PAIRED repository (public code, private working copy) a planned PR part waits until the parts it needs are merged AND the private default branch holds that merged work.
--
-- 0944 (D#598 P3d) let a part with one open dependency start at once, stacked on that dependency's open pull request. In a paired repository that does not work: the public pull
-- request is opened against the public main with only the part's own change, so its checks run without the work it needs. This narrows the rule for paired repositories only;
-- every other repository keeps stacking.
--
-- A merged public change reaches the private default branch later, with a push of its own, so "merged" is not enough: the part is built from private main. The arrival is a fact
-- about GitHub that SQL cannot derive, so the worker reads it and stamps it once on the dependency's push record (private_arrived_at). It only ever goes from empty to a time.
--
--   planned_pr_dep_awaits_arrival(item)      the item's change was published to the repository's paired public one and no arrival is recorded yet.
--   planned_pr_child_open_deps(child)        (replaced) a merged dependency of a paired child stays open until it has arrived. Every caller (the blocker, the launch, the
--                                            card) reads this one function, so nothing starts a part early by
--                                            itself. A person still may, from its card, which shows the wait as a warning.
--   planned_pr_child_stack_target(child)     (replaced, on 1232's version) a child of a paired repository has no stack target.
--   planned_pr_child_hold(child, after)      what a person should be told about a part that is not moving: 'part_closed' (a part it needs was closed without a merge),
--                                            'part_not_arrived' (merged more than `after` ago and still not in the private repository), or NULL. Derived; nothing is stored.
--
-- CREATE OR REPLACE keeps each signature, owner, SECURITY INVOKER and grants. app_user already holds SELECT and UPDATE on plane_pushes and SELECT on repo_pairing.

ALTER TABLE plane_pushes ADD COLUMN private_arrived_at timestamptz;

CREATE FUNCTION planned_pr_dep_awaits_arrival(p_item uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.plane_pushes p
      JOIN public.repo_pairing g ON g.account_id = p.account_id AND g.repo_id = p.repo_id AND lower(g.code_repo) = lower(p.code_repo)
     WHERE p.account_id = NULLIF(current_setting('app.account_id', true), '')::uuid AND p.work_item_id = p_item
       AND p.pr_number IS NOT NULL AND p.head_sha IS NOT NULL AND p.tip_sha IS NOT NULL
       AND p.state NOT IN ('pr_closed', 'scope_refused') AND p.private_arrived_at IS NULL
  )
$$;

CREATE OR REPLACE FUNCTION planned_pr_child_open_deps(p_child uuid)
RETURNS text[]
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  c    record;
  out  text[];
BEGIN
  SELECT w.parent_id, w.planned_pr_key, w.planned_pr_spec_version_id INTO c FROM public.work_items w WHERE w.id = p_child AND w.account_id = acct;
  IF NOT FOUND OR c.planned_pr_key IS NULL OR c.parent_id IS NULL OR c.planned_pr_spec_version_id IS NULL THEN
    RETURN ARRAY[]::text[];
  END IF;
  SELECT coalesce(array_agg(d.dep ORDER BY d.ord), ARRAY[]::text[]) INTO out
    FROM (
      SELECT dd.dep, dd.ord
        FROM public.spec_versions s,
             LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(s.frontmatter -> 'planned_prs') = 'array' THEN s.frontmatter -> 'planned_prs' ELSE '[]'::jsonb END) AS e,
             LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(e -> 'depends_on') = 'array' THEN e -> 'depends_on' ELSE '[]'::jsonb END) WITH ORDINALITY AS dd (dep, ord)
       WHERE s.id = c.planned_pr_spec_version_id AND s.account_id = acct AND s.work_item_id = c.parent_id AND (e ->> 'key') = c.planned_pr_key
    ) d
   WHERE NOT EXISTS (SELECT 1 FROM public.work_items sib WHERE sib.account_id = acct AND sib.parent_id = c.parent_id AND sib.planned_pr_key = d.dep AND sib.stage = 'merged'
                        AND NOT public.planned_pr_dep_awaits_arrival(sib.id));
  RETURN out;
END $$;

CREATE OR REPLACE FUNCTION planned_pr_child_stack_target(p_child uuid)
RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  c    record;
  deps text[];
  sib  record;
BEGIN
  SELECT w.parent_id, w.repo_id INTO c FROM public.work_items w WHERE w.id = p_child AND w.account_id = acct;
  IF NOT FOUND OR c.parent_id IS NULL THEN
    RETURN NULL;
  END IF;
  -- A runner child never stacks (the platform opens a runner's pull request against the default branch).
  IF coalesce(public.planned_pr_child_runs_on_runner(p_child), false) THEN
    RETURN NULL;
  END IF;
  -- A child of a paired repository never stacks: its public pull request would hold only its own change. It waits for the merge and for the arrival.
  IF EXISTS (SELECT 1 FROM public.repo_pairing g WHERE g.account_id = acct AND g.repo_id = c.repo_id) THEN
    RETURN NULL;
  END IF;
  deps := public.planned_pr_child_open_deps(p_child);
  IF cardinality(deps) <> 1 THEN
    RETURN NULL;
  END IF;
  SELECT s.id, s.repo_id, s.stage, s.halted_at INTO sib
    FROM public.work_items s WHERE s.account_id = acct AND s.parent_id = c.parent_id AND s.planned_pr_key = deps[1];
  IF NOT FOUND OR sib.halted_at IS NOT NULL OR sib.stage NOT IN ('pr_opened', 'changes_requested', 'review_passed') OR sib.repo_id IS DISTINCT FROM c.repo_id OR c.repo_id IS NULL THEN
    RETURN NULL;
  END IF;
  -- Linking must not make a cycle: the child may not already be in the sibling's stack.
  IF EXISTS (
    WITH RECURSIVE up(id) AS (
      SELECT sib.id
      UNION
      SELECT w.stack_parent_id FROM up u JOIN public.work_items w ON w.account_id = acct AND w.id = u.id WHERE w.stack_parent_id IS NOT NULL
    )
    SELECT 1 FROM up WHERE id = p_child
  ) THEN
    RETURN NULL;
  END IF;
  RETURN sib.id;
END $$;

CREATE FUNCTION planned_pr_child_hold(p_child uuid, p_notice_after interval)
RETURNS text
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE
           WHEN EXISTS (SELECT 1 FROM public.work_items s WHERE s.account_id = c.account_id AND s.parent_id = c.parent_id AND s.planned_pr_key = ANY (d.deps)
                          AND s.stage IN ('closed', 'closed_unmerged')) THEN 'part_closed'
           -- A dependency that is merged and still open is one whose work has not arrived.
           WHEN EXISTS (SELECT 1 FROM public.work_items s WHERE s.account_id = c.account_id AND s.parent_id = c.parent_id AND s.planned_pr_key = ANY (d.deps) AND s.stage = 'merged'
                          AND coalesce((SELECT max(t.at) FROM public.work_item_transitions t WHERE t.work_item_id = s.id AND t.to_stage = 'merged'), s.updated_at) < now() - p_notice_after) THEN 'part_not_arrived'
         END
    FROM public.work_items c
    JOIN public.work_items p ON p.account_id = c.account_id AND p.id = c.parent_id
    CROSS JOIN LATERAL (SELECT public.planned_pr_child_open_deps(c.id) AS deps) d
   WHERE c.id = p_child AND c.account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
     AND c.stage = 'triaged' AND p.stage NOT IN ('closed', 'closed_unmerged', 'merged') AND cardinality(d.deps) > 0
$$;

REVOKE ALL ON FUNCTION planned_pr_dep_awaits_arrival(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION planned_pr_child_hold(uuid, interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION planned_pr_dep_awaits_arrival(uuid) TO app_user;
GRANT EXECUTE ON FUNCTION planned_pr_child_hold(uuid, interval) TO app_user;
