-- A follow-up of an item a person has closed starts nothing by itself.
--
-- 1239 refuses a new run for a planned PR whose parent will not be built. It left follow-ups out, so closing the item a follow-up came from stopped its
-- approval and its fix rounds but not its reviews, and not its merge: the merge check and the taking back of a queued pull request both ask this function.
--
-- work_item_start_block_of is restated. A follow-up has two items behind it: the one it was noted on (work_item_follow_ups.work_item_id, which can be a
-- planned PR) and the one it hangs from (parent_id, the whole). It answers parent_ended when a person closed either of them, or either's pull request was
-- closed without merging, until a person presses something on the follow-up itself. An item the system closed (a split item or a part that is complete) or
-- one that merged stops nothing. A person's close is told by its transition: source_ref 'close:' (Close) or 'withdraw:' (an approval taken back).
-- Everything about planned PRs is as before (1239's body).
--
-- Expand-only: the function's owner also reads three columns of work_item_follow_ups and work_item_transitions.source_ref.

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_auth_members m
      WHERE m.roleid = 'work_item_start_definer'::regrole AND m.member = current_user::regrole AND m.admin_option
    ) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on work_item_start_definer; cannot CREATE OR REPLACE FUNCTION work_item_start_block_of';
    END IF;
    GRANT work_item_start_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;

GRANT SELECT (id, account_id, work_item_id) ON work_item_follow_ups TO work_item_start_definer;
GRANT SELECT (source_ref) ON work_item_transitions TO work_item_start_definer;
CREATE POLICY work_item_start_definer_select ON work_item_follow_ups FOR SELECT TO work_item_start_definer USING (true);

CREATE OR REPLACE FUNCTION work_item_start_block_of(p_account_id uuid, p_work_item_id uuid, p_lock boolean)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  i      record;
  p      record;
  piece  boolean;
  follow boolean;
  ids    uuid[];
  reason text;
  since  timestamptz;
BEGIN
  SELECT w.stage, w.planned_pr_key, w.follow_up_id, w.parent_id INTO i FROM public.work_items w WHERE w.id = p_work_item_id AND w.account_id = p_account_id;
  IF NOT FOUND OR i.stage = 'merged' THEN
    RETURN NULL;
  END IF;
  piece := i.planned_pr_key IS NOT NULL AND i.follow_up_id IS NULL AND i.parent_id IS NOT NULL;
  follow := i.planned_pr_key IS NOT NULL AND i.follow_up_id IS NOT NULL AND i.parent_id IS NOT NULL;
  ids := CASE WHEN piece THEN ARRAY[p_work_item_id, i.parent_id] ELSE ARRAY[p_work_item_id] END;

  IF follow THEN
    ids := ARRAY[i.parent_id, (SELECT f.work_item_id FROM public.work_item_follow_ups f WHERE f.id = i.follow_up_id AND f.account_id = p_account_id)];
    IF p_lock THEN
      PERFORM 1 FROM public.work_items w WHERE w.id = ANY (ids) AND w.account_id = p_account_id ORDER BY w.id FOR SHARE;
    END IF;
    -- The newest moment a person ended one of the two; NULL when neither was ended by a person.
    SELECT max(COALESCE(t.created_at, w.updated_at)) INTO since
      FROM public.work_items w
      LEFT JOIN LATERAL (SELECT x.created_at, x.source_ref FROM public.work_item_transitions x
                          WHERE x.account_id = p_account_id AND x.work_item_id = w.id AND x.to_stage = w.stage ORDER BY x.created_at DESC LIMIT 1) t ON true
     WHERE w.account_id = p_account_id AND w.id = ANY (ids)
       AND (w.stage = 'closed_unmerged' OR (w.stage = 'closed' AND (starts_with(t.source_ref, 'close:') OR starts_with(t.source_ref, 'withdraw:'))));
    IF since IS NOT NULL AND NOT public.work_item_person_pressed(p_account_id, p_work_item_id, NULL, since) THEN
      RETURN 'parent_ended';
    END IF;
    since := NULL;
    ids := ARRAY[p_work_item_id];
  ELSIF piece THEN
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

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE work_item_start_definer FROM CURRENT_USER;
  END IF;
END
$$;
