-- A person's spend limit goes with the item to its root.
--
-- Approving a proposal makes a work item and limits it (work_items.envelope_id). Triage then makes a root work item for the discussion and retires
-- the approved one with retire_superseded_work_item (0851). The limit stayed behind, so the root ran with none and a split later gave it a
-- different one.
--
-- retire_superseded_work_item is restated: in the same block that retires the old item, a root with no limit of its own takes the old item's. The
-- old item keeps it too, so what its runs spent still counts against it (the sum is over every item that draws on the envelope). Everything else in
-- the body is 0851's.
--
-- Only an amount set for this work goes along (scope item or batch). The weekly auto-start allowance of an item the app started by itself is not
-- one: it stays where it is, so a split of that work gets a limit of its own as before and nothing raises the week's figure through the root.
--
-- The role gains SELECT and UPDATE of work_items.envelope_id and SELECT of approval_envelopes (id, account_id, scope), the latter under a row
-- policy for the account in context. Its other row policies are 0851's.
--
-- 0865's guard on that column is restated with one more way through: the role above, on an UPDATE of an item that has no limit. It holds the
-- column for one function only, the one below, which takes the value from the item it is retiring into that very root.
--
-- An item retired before this migration whose root has no limit yet (it sat between triage and the split) gets it here, once. A root that was
-- already split has a limit and is left as it is.
--
-- Expand-only: no table, column or function signature changes.

GRANT SELECT (envelope_id), UPDATE (envelope_id) ON work_items TO work_item_retirer;
GRANT SELECT (id, account_id, scope) ON approval_envelopes TO work_item_retirer;
CREATE POLICY work_item_retirer_select ON approval_envelopes FOR SELECT TO work_item_retirer
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

CREATE OR REPLACE FUNCTION work_items_envelope_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.envelope_id IS NULL THEN RETURN NEW; END IF;
  ELSIF NEW.envelope_id IS NOT DISTINCT FROM OLD.envelope_id THEN
    RETURN NEW;
  ELSIF current_user = 'work_item_retirer' AND OLD.envelope_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF current_user <> 'envelope_definer' AND NOT COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = current_user), false) THEN
    RAISE EXCEPTION '%: envelope_id is written only by work_item_set_envelope', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;

-- The guard is off for this one statement only, inside the migration's own transaction. The three tables force row security, so the backfill
-- lifts it for this statement and puts it back: an owner that does not bypass row security would otherwise change no row and say nothing.
ALTER TABLE work_items DISABLE TRIGGER work_items_envelope_guard;
ALTER TABLE work_items NO FORCE ROW LEVEL SECURITY;
ALTER TABLE work_item_supersedes NO FORCE ROW LEVEL SECURITY;
ALTER TABLE approval_envelopes NO FORCE ROW LEVEL SECURITY;
UPDATE work_items r SET envelope_id = o.envelope_id, updated_at = now()
  FROM work_item_supersedes s JOIN work_items o ON o.account_id = s.account_id AND o.id = s.old_work_item_id
 WHERE r.account_id = s.account_id AND r.id = s.root_work_item_id
   AND r.envelope_id IS NULL AND r.stage NOT IN ('merged', 'closed', 'closed_unmerged')
   AND EXISTS (SELECT 1 FROM approval_envelopes e WHERE e.account_id = o.account_id AND e.id = o.envelope_id AND e.scope IN ('item', 'batch'));
ALTER TABLE work_items ENABLE TRIGGER work_items_envelope_guard;
ALTER TABLE work_items FORCE ROW LEVEL SECURITY;
ALTER TABLE work_item_supersedes FORCE ROW LEVEL SECURITY;
ALTER TABLE approval_envelopes FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_auth_members m
      WHERE m.roleid = 'work_item_retirer'::regrole AND m.member = current_user::regrole AND m.admin_option
    ) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on work_item_retirer; cannot CREATE OR REPLACE FUNCTION retire_superseded_work_item';
    END IF;
    GRANT work_item_retirer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION retire_superseded_work_item(p_old_work_item_id uuid, p_root_work_item_id uuid)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  acct      uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  old_stage text;
  old_repo  uuid;
  old_halted boolean;
  old_envelope uuid;
  root_repo uuid;
  recorded  uuid;
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'retire_superseded_work_item: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF acct IS NULL OR NOT public.account_is_active(acct) THEN
    RAISE EXCEPTION 'retire_superseded_work_item: not permitted' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_old_work_item_id IS NULL OR p_root_work_item_id IS NULL OR p_old_work_item_id = p_root_work_item_id THEN
    RAISE EXCEPTION 'retire_superseded_work_item: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT w.stage, w.repo_id, w.halted_at IS NOT NULL, w.envelope_id INTO old_stage, old_repo, old_halted, old_envelope
    FROM public.work_items w WHERE w.id = p_old_work_item_id AND w.account_id = acct FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'old_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  -- The row policy shows this role only the caller's own account, so a root in another account is simply not found.
  SELECT w.repo_id INTO root_repo FROM public.work_items w WHERE w.id = p_root_work_item_id AND w.account_id = acct;
  IF NOT FOUND OR root_repo IS NULL OR old_repo IS NULL OR root_repo <> old_repo THEN
    RAISE EXCEPTION 'root_mismatch' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;

  SELECT s.root_work_item_id INTO recorded FROM public.work_item_supersedes s WHERE s.account_id = acct AND s.old_work_item_id = p_old_work_item_id;
  IF FOUND THEN
    IF recorded = p_root_work_item_id THEN
      RETURN 'already';
    END IF;
    RAISE EXCEPTION 'superseded_by_other' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;

  IF old_halted THEN
    RETURN 'halted';
  END IF;
  IF old_stage <> 'triaged' THEN
    RAISE EXCEPTION 'old_not_retirable' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;

  -- The history row is for the history screen and is not the proof. A row with this exact key may already exist (the unique key is
  -- account, item, to_stage, ref, and the ref is free text for a writer that is not this function); it stands, and the record below is
  -- what counts.
  INSERT INTO public.work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref)
    VALUES (acct, p_old_work_item_id, 'triaged', 'closed', now(), 'control_plane', 'superseded:' || p_root_work_item_id::text)
    ON CONFLICT DO NOTHING;
  UPDATE public.work_items SET stage = 'closed', updated_at = now() WHERE id = p_old_work_item_id AND account_id = acct;
  -- The limit goes with the work. A root that already has one keeps it.
  IF EXISTS (SELECT 1 FROM public.approval_envelopes e WHERE e.account_id = acct AND e.id = old_envelope AND e.scope IN ('item', 'batch')) THEN
    UPDATE public.work_items SET envelope_id = old_envelope, updated_at = now() WHERE id = p_root_work_item_id AND account_id = acct AND envelope_id IS NULL;
  END IF;
  INSERT INTO public.work_item_supersedes (account_id, old_work_item_id, root_work_item_id) VALUES (acct, p_old_work_item_id, p_root_work_item_id);
  RETURN 'retired';
END $$;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE work_item_retirer FROM CURRENT_USER;
  END IF;
END
$$;
