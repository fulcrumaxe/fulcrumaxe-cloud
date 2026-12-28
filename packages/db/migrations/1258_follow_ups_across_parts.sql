-- The follow-ups of sibling parts are compared, so the same work does not become two items.
--
-- follow_ups_record as 1257 left it, with these changes:
--   * the comparison runs over the whole family: the parent and all its parts (the anchor follow_up_child_create uses). One writer per family at a time: the advisory
--     lock it already took is now keyed on the parent, so two parts finishing together cannot both make the item.
--   * the same title (lower case, runs of white space folded, ends trimmed: title_key, as before) anywhere in the family is a duplicate, except where the other one is
--     ANOTHER part's and its item was closed without a merge: the new one is then an item as usual.
--   * each follow-up keeps the one `file` it named. One that names the same file as ANOTHER part's follow-up is kept as a note while that follow-up's item is open or was
--     merged (or is still to be made); if that item was closed without a merge, the new one is an item as usual. The note's why says which follow-up (the earliest, and
--     among those of one moment the first by title), and a person can still make an item of it. Rows from before this migration have no file, so only their titles are
--     compared.
-- Owner, grants to callers, and every other rule stay as they are.
ALTER TABLE work_item_follow_ups ADD COLUMN file text
  CONSTRAINT work_item_follow_ups_file_check CHECK (file IS NULL OR (char_length(file) BETWEEN 1 AND 200 AND file !~ '[[:cntrl:]]'));
GRANT SELECT (title, file, disposition, child_id, created_at, id), INSERT (file) ON work_item_follow_ups TO follow_ups_record_definer;
GRANT SELECT (parent_id, planned_pr_key, follow_up_id, stage) ON work_items TO follow_ups_record_definer;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT follow_ups_record_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION follow_ups_record(p_run_id uuid, p_items jsonb)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct       uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  run        record;
  item       record;
  root       uuid;
  family     uuid[];
  repo       uuid;
  on_        boolean;
  from_run   integer;
  on_parent  integer;
  e          jsonb;
  pos        integer := 0;
  t          text;
  w          text;
  k          text;
  path       text;
  other      text;
  as_item    boolean;
  seen       text[] := ARRAY[]::text[];
  n_rec      integer := 0;
  n_dup      integer := 0;
  n_cap      integer := 0;
  n_drop     integer := 0;
  made       integer;
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'follow_ups_record: not permitted' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF acct IS NULL OR NOT public.account_is_active(acct) THEN
    RAISE EXCEPTION 'follow_ups_record: not permitted' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_run_id IS NULL OR p_items IS NULL OR jsonb_typeof(p_items) IS DISTINCT FROM 'array' OR jsonb_array_length(p_items) > 10 THEN
    RAISE EXCEPTION 'follow_ups_record: bad argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- The run, re-read here: another tenant's run, a run that did not succeed, a run on no item and any other role (the debater) record nothing.
  SELECT r.role, r.status, r.work_item_id INTO run FROM public.agent_runs r WHERE r.id = p_run_id AND r.account_id = acct;
  IF NOT FOUND OR run.status IS DISTINCT FROM 'succeeded' OR run.work_item_id IS NULL
     OR run.role NOT IN ('code-reviewer', 'security-reviewer', 'acceptance-tester', 'executor') THEN
    RETURN jsonb_build_object('recorded', 0, 'duplicates', 0, 'capped', 0, 'dropped', jsonb_array_length(p_items));
  END IF;
  SELECT w2.repo_id, w2.parent_id, w2.planned_pr_key INTO item FROM public.work_items w2 WHERE w2.id = run.work_item_id AND w2.account_id = acct;
  repo := item.repo_id;
  root := CASE WHEN item.planned_pr_key IS NOT NULL AND item.parent_id IS NOT NULL THEN item.parent_id ELSE run.work_item_id END;
  -- One writer per parent and its parts at a time, so the caps and the comparison are made against rows that cannot move under them.
  PERFORM pg_advisory_xact_lock(hashtextextended('follow_ups:' || acct::text || ':' || root::text, 0));
  SELECT array_agg(x.id) INTO family FROM public.work_items x
   WHERE x.account_id = acct AND (x.id = root OR x.id = run.work_item_id OR (x.parent_id = root AND x.planned_pr_key IS NOT NULL));
  -- The setting at this moment: no row is on.
  SELECT s.children INTO on_ FROM public.follow_up_settings s
   WHERE s.account_id = acct AND s.repo_id = repo ORDER BY s.version DESC LIMIT 1;
  on_ := coalesce(on_, true);
  SELECT count(*) INTO from_run FROM public.work_item_follow_ups f WHERE f.account_id = acct AND f.source_run_id = p_run_id;
  SELECT count(*) INTO on_parent FROM public.work_item_follow_ups f WHERE f.account_id = acct AND f.work_item_id = run.work_item_id;

  FOR e IN SELECT v FROM jsonb_array_elements(p_items) AS x (v) LOOP
    pos := pos + 1;
    IF pos > 3 OR jsonb_typeof(e) IS DISTINCT FROM 'object' OR jsonb_typeof(e -> 'title') IS DISTINCT FROM 'string'
       OR jsonb_typeof(e -> 'why') IS DISTINCT FROM 'string' THEN
      n_drop := n_drop + 1;
      CONTINUE;
    END IF;
    t := btrim(e ->> 'title');
    w := btrim(e ->> 'why');
    IF char_length(e ->> 'title') > 120 OR char_length(t) < 1 OR t ~ '[[:cntrl:]]' OR char_length(e ->> 'why') > 600 OR w ~ '[[:cntrl:]]' THEN
      n_drop := n_drop + 1;
      CONTINUE;
    END IF;
    k := encode(sha256(convert_to(btrim(regexp_replace(lower(t), '[[:space:]]+', ' ', 'g')), 'UTF8')), 'hex');
    IF k = ANY (seen) OR EXISTS (SELECT 1 FROM public.work_item_follow_ups f
         LEFT JOIN public.work_items c ON c.account_id = acct AND c.id = f.child_id
        WHERE f.account_id = acct AND f.work_item_id = ANY (family) AND f.title_key = k
          -- Another part's follow-up whose item was closed without a merge does not stand in for this one.
          AND (f.work_item_id = run.work_item_id OR f.child_id IS NULL OR c.stage NOT IN ('closed', 'closed_unmerged'))) THEN
      n_dup := n_dup + 1;
      CONTINUE;
    END IF;
    seen := seen || k;
    IF from_run >= 3 THEN
      n_drop := n_drop + 1;
      CONTINUE;
    END IF;
    IF on_parent >= 10 THEN
      n_cap := n_cap + 1;
      CONTINUE;
    END IF;
    -- A file that is not a plain short string is not kept: it decides nothing but the comparison below.
    path := CASE WHEN jsonb_typeof(e -> 'file') = 'string' THEN e ->> 'file' END;
    IF char_length(path) NOT BETWEEN 1 AND 200 OR path ~ '[[:cntrl:]]' THEN
      path := NULL;
    END IF;
    as_item := on_ AND (e -> 'confirm_only') IS DISTINCT FROM 'true'::jsonb;
    other := NULL;
    IF as_item AND path IS NOT NULL THEN
      -- Another part's follow-up for the same file, whose item is open, merged or still to be made. A follow-up child's own follow-ups are never made by themselves.
      SELECT f.title INTO other FROM public.work_item_follow_ups f
        LEFT JOIN public.work_items c ON c.account_id = acct AND c.id = f.child_id
        LEFT JOIN public.work_items src ON src.account_id = acct AND src.id = f.work_item_id
       WHERE f.account_id = acct AND f.work_item_id = ANY (family) AND f.work_item_id <> run.work_item_id AND f.file = path
         AND f.child_id IS DISTINCT FROM run.work_item_id
         AND ((f.child_id IS NOT NULL AND c.stage NOT IN ('closed', 'closed_unmerged'))
              OR (f.child_id IS NULL AND f.disposition = 'child' AND src.follow_up_id IS NULL))
       ORDER BY f.created_at, f.title COLLATE "C" LIMIT 1;
      IF other IS NOT NULL THEN
        as_item := false;
        w := left('Kept as a note: the follow-up "' || other || '" of another part already changes this file. ' || w, 600);
      END IF;
    END IF;
    INSERT INTO public.work_item_follow_ups (account_id, work_item_id, source_run_id, source_role, title, why, title_key, disposition, file)
    VALUES (acct, run.work_item_id, p_run_id, run.role, t, w, k, CASE WHEN as_item THEN 'child' ELSE 'note' END, path)
    ON CONFLICT (account_id, work_item_id, title_key) DO NOTHING;
    GET DIAGNOSTICS made = ROW_COUNT;
    IF made = 1 THEN
      n_rec := n_rec + 1;
      from_run := from_run + 1;
      on_parent := on_parent + 1;
    ELSE
      n_dup := n_dup + 1;
    END IF;
  END LOOP;
  RETURN jsonb_build_object('recorded', n_rec, 'duplicates', n_dup, 'capped', n_cap, 'dropped', n_drop);
END $$;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE follow_ups_record_definer FROM CURRENT_USER;
  END IF;
END
$$;
