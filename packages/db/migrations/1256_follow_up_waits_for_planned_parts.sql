-- Planned parts first: a follow-up child does not start while the item it hangs on still has a planned part to finish, so a part's fix round is not refused because a
-- follow-up drew on the same spending limit first.
--
-- Restates 0965's follow_up_child_blocker (CREATE OR REPLACE keeps its signature, owner and grants) with one more check, `planned_parts_open`, which binds a person's
-- Approve as well as the automatic start. A planned part is finished when its item is `merged`, `closed_unmerged` or `closed`; a key of the approved Spec's
-- `planned_prs` with no item yet is not finished. Per parent: a limit that several parents share (a batch approval) is not covered.

CREATE OR REPLACE FUNCTION follow_up_child_blocker(p_child uuid, p_person boolean DEFAULT false)
RETURNS text
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  acct     uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  c        record;
  par      record;
  approved uuid;
  newest   uuid;
BEGIN
  SELECT w.parent_id, w.repo_id, w.provenance, w.stage, w.follow_up_id INTO c FROM public.work_items w WHERE w.id = p_child AND w.account_id = acct;
  IF NOT FOUND OR c.follow_up_id IS NULL THEN
    RETURN 'not_a_child';
  END IF;
  IF c.stage = 'closed' THEN
    RETURN 'child_closed';
  END IF;
  IF c.stage <> 'triaged'
     OR EXISTS (SELECT 1 FROM public.agent_runs r WHERE r.account_id = acct AND r.work_item_id = p_child
                  AND CASE WHEN p_person THEN r.status NOT IN ('succeeded', 'failed', 'timed_out', 'killed_spend', 'refused_spend', 'cancelled') ELSE r.status <> 'cancelled' END)
     OR EXISTS (SELECT 1 FROM public.run_action_requests q WHERE q.account_id = acct AND q.kind = 'advance_work_item' AND q.target_id = p_child AND q.state IN ('accepted', 'claimed')) THEN
    RETURN 'work_started';
  END IF;
  IF c.parent_id IS NULL THEN
    RETURN 'child_orphaned';
  END IF;
  SELECT w.stage, w.repo_id, w.envelope_id INTO par FROM public.work_items w WHERE w.id = c.parent_id AND w.account_id = acct;
  -- The link: the follow-up row names this child, and was recorded on the parent itself or on one of its planned PR children (the parent is the root, C29 2.4).
  IF NOT FOUND OR NOT EXISTS (
       SELECT 1 FROM public.work_item_follow_ups f
        WHERE f.account_id = acct AND f.id = c.follow_up_id AND f.child_id = p_child
          AND (f.work_item_id = c.parent_id OR EXISTS (SELECT 1 FROM public.work_items rec WHERE rec.account_id = acct AND rec.id = f.work_item_id AND rec.parent_id = c.parent_id))) THEN
    RETURN 'child_orphaned';
  END IF;
  IF par.stage = 'closed' OR par.repo_id IS DISTINCT FROM c.repo_id THEN
    RETURN 'parent_closed';
  END IF;
  SELECT a.spec_version_id INTO approved FROM public.work_item_approvals a
   WHERE a.account_id = acct AND a.work_item_id = c.parent_id ORDER BY a.created_at DESC, a.id DESC LIMIT 1;
  SELECT s.id INTO newest FROM public.spec_versions s
   WHERE s.account_id = acct AND s.work_item_id = c.parent_id AND s.erased_at IS NULL ORDER BY s.version DESC LIMIT 1;
  IF approved IS NULL OR approved IS DISTINCT FROM newest THEN
    RETURN 'respec_needs_approval';
  END IF;
  -- Planned parts first.
  IF EXISTS (SELECT 1 FROM public.work_items part
              WHERE part.account_id = acct AND part.parent_id = c.parent_id AND part.planned_pr_key IS NOT NULL AND part.follow_up_id IS NULL
                AND part.stage NOT IN ('merged', 'closed_unmerged', 'closed'))
     OR EXISTS (SELECT 1
                  FROM public.spec_versions s,
                       LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(s.frontmatter -> 'planned_prs') = 'array' THEN s.frontmatter -> 'planned_prs' ELSE '[]'::jsonb END) AS e
                 WHERE s.id = approved AND s.account_id = acct AND (e ->> 'key') IS NOT NULL
                   AND NOT EXISTS (SELECT 1 FROM public.work_items part
                                    WHERE part.account_id = acct AND part.parent_id = c.parent_id AND part.follow_up_id IS NULL AND part.planned_pr_key = e ->> 'key')) THEN
    RETURN 'planned_parts_open';
  END IF;
  IF NOT p_person AND c.provenance IS DISTINCT FROM 'internal' THEN
    RETURN 'external_needs_approval';
  END IF;
  IF NOT p_person THEN
    IF EXISTS (SELECT 1 FROM public.audit_log a WHERE a.account_id = acct AND a.action = 'follow_up.made_item' AND a.payload ->> 'child_id' = p_child::text) THEN
      RETURN 'needs_person_approval';
    END IF;
  END IF;
  IF par.envelope_id IS NULL THEN
    RETURN 'parent_no_envelope';
  END IF;
  RETURN NULL;
END $$;
