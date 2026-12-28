-- A follow-up that would change no file (only run or confirm something) is recorded as a note on its item and never becomes an item of its own.
--
-- follow_ups_record as 0960 left it, with one change: an entry carrying `confirm_only: true` gets the disposition 'note' whatever the repository's setting. The reader of the
-- agent's answer sets that flag from the entry's `file`; an entry without the flag behaves as before. A note counts against the same caps (3 a run, 10 a parent), and a person
-- makes an item of it the same way as of any other note. Owner, grants and everything else stay as they are.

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
  repo       uuid;
  on_        boolean;
  from_run   integer;
  on_parent  integer;
  e          jsonb;
  pos        integer := 0;
  t          text;
  w          text;
  k          text;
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
  -- One writer per parent at a time, so the caps are counted against rows that cannot move under the count.
  PERFORM pg_advisory_xact_lock(hashtextextended('follow_ups:' || acct::text || ':' || run.work_item_id::text, 0));
  SELECT w2.repo_id INTO repo FROM public.work_items w2 WHERE w2.id = run.work_item_id AND w2.account_id = acct;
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
    IF k = ANY (seen) OR EXISTS (SELECT 1 FROM public.work_item_follow_ups f WHERE f.account_id = acct AND f.work_item_id = run.work_item_id AND f.title_key = k) THEN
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
    INSERT INTO public.work_item_follow_ups (account_id, work_item_id, source_run_id, source_role, title, why, title_key, disposition)
    VALUES (acct, run.work_item_id, p_run_id, run.role, t, w, k, CASE WHEN on_ AND (e -> 'confirm_only') IS DISTINCT FROM 'true'::jsonb THEN 'child' ELSE 'note' END)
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
