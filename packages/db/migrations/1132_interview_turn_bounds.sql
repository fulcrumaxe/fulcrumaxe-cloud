-- PI-4b: the interview turn's bounds move INSIDE the charge. Until now the 30-call cap, the one-follow-up-per-section rule, the per-minute bound and the
-- account's USD-per-day bound were checked on a snapshot the caller read before it asked for a hold, so two turns racing could both pass. The charge now
-- decides all of them under locks it holds itself; the caller's own pre-check stays only as a cheap early answer.
--
--   * one account-wide transaction lock (pg_advisory_xact_lock) is taken first, then the session row lock, in that order everywhere: every charge of an
--     account is serialized, so the account's day sum and the person's minute count cannot be passed by two turns at once. Settle takes no advisory lock.
--   * the hold remembers its section (section_id), and its real cost once settled (settled_micro_usd). The day sum reads holds only: an open hold counts
--     at its worst case, a settled one at its real cost. A hold the TTL released (a turn that never settled: the platform cut the call off, or the settle failed) is
--     still unknown, and unknown is never zero: it stays at its worst case. The release books that worst case into the session's spent, and a late settle of the
--     same hold replaces it with the real cost. A provider refusal is a settle at zero, never a release, so a free failure still counts nothing.
--   * 'already_asked': the section already has a follow-up in the session, or a turn for that section is still open.
--   * 'max_turns' (30 model calls per interview), 'rate' (10 a minute per person), 'day' (the account's last 24 hours, against the unpaid or the paid amount). The numbers are pinned to
--     packages/interview/src/caps.ts by a test, as 1065 pins the session bounds.
--
-- interview_account_day_spent(): what the caller's account holds or spent on interview turns in the last 24 hours, in micro-USD; the same figure the charge uses.
-- The two-argument interview_turn_charge of 1126 stays, as a wrapper with no section, so nothing that calls it can skip a bound.
--
-- Rollback (expand/contract): restore the 1126 bodies of interview_turn_charge(uuid,bigint) and interview_turn_settle, drop interview_turn_charge(uuid,bigint,text) and
-- interview_account_day_spent(), and drop the two columns.

ALTER TABLE interview_session_holds
  ADD COLUMN section_id text CHECK (char_length(section_id) BETWEEN 1 AND 64),
  ADD COLUMN settled_micro_usd bigint CHECK (settled_micro_usd >= 0);
CREATE INDEX interview_session_holds_section_idx ON interview_session_holds (session_id, section_id) WHERE section_id IS NOT NULL AND settled_at IS NULL AND released_at IS NULL;
GRANT INSERT (section_id), UPDATE (settled_micro_usd) ON interview_session_holds TO interview_session_definer;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_auth_members m
      WHERE m.roleid = 'interview_session_definer'::regrole AND m.member = current_user::regrole AND m.admin_option
    ) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on interview_session_definer; cannot ALTER FUNCTION ... OWNER TO interview_session_definer';
    END IF;
    GRANT interview_session_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO interview_session_definer;

CREATE FUNCTION interview_account_day_spent() RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid;
  v bigint;
BEGIN
  SELECT p.account_id INTO acct FROM public.interview_assert_person('interview_account_day_spent') p;
  SELECT COALESCE(sum(CASE WHEN h.settled_at IS NOT NULL THEN COALESCE(h.settled_micro_usd, h.held_micro_usd) ELSE h.held_micro_usd END), 0)
    INTO v FROM public.interview_session_holds h WHERE h.account_id = acct AND h.created_at > now() - interval '24 hours';
  RETURN v;
END
$$;

CREATE FUNCTION interview_turn_charge(p_session_id uuid, p_worst_micro_usd bigint, p_section_id text)
RETURNS TABLE (out_hold uuid, out_refused text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid;
  usr  uuid;
  r    public.interview_sessions%ROWTYPE;
  v_dead bigint;
  v_seq  integer;
  v_hold uuid;
  v_paid boolean;
  c_hold_ttl  constant interval := interval '20 minutes';
  c_in_flight constant interval := interval '45 seconds';
  c_max_turns constant integer := 30;
  c_per_minute constant integer := 10;
BEGIN
  SELECT p.account_id, p.user_id INTO acct, usr FROM public.interview_assert_person('interview_turn_charge') p;
  IF p_session_id IS NULL OR p_worst_micro_usd IS NULL OR p_worst_micro_usd < 0 OR char_length(p_section_id) NOT BETWEEN 1 AND 64 THEN
    RAISE EXCEPTION 'interview_turn_charge: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('interview_turn_charge:' || acct::text, 0));
  SELECT * INTO r FROM public.interview_sessions s WHERE s.id = p_session_id AND s.account_id = acct AND s.created_by = usr FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'interview_turn_charge: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF r.status <> 'active' THEN
    RETURN QUERY SELECT NULL::uuid, 'not_active'::text;
    RETURN;
  END IF;
  WITH dead AS (
    UPDATE public.interview_session_holds h SET released_at = now()
     WHERE h.session_id = p_session_id AND h.account_id = acct AND h.settled_at IS NULL AND h.released_at IS NULL AND h.created_at < now() - c_hold_ttl
    RETURNING h.held_micro_usd
  )
  SELECT COALESCE(sum(d.held_micro_usd), 0) INTO v_dead FROM dead d;
  IF v_dead > 0 THEN
    -- Never settled, so its cost is unknown: the worst case moves from reserved to spent (the sum is unchanged), as the day sum counts it.
    UPDATE public.interview_sessions s
       SET reserved_micro_usd = s.reserved_micro_usd - v_dead,
           spent_micro_usd = s.spent_micro_usd + v_dead,
           spent_usd = (s.spent_micro_usd + v_dead)::numeric / 1000000
     WHERE s.id = p_session_id AND s.account_id = acct;
  END IF;
  IF r.turn_in_flight_until IS NOT NULL AND r.turn_in_flight_until > now() THEN
    RETURN QUERY SELECT NULL::uuid, 'in_flight'::text;
    RETURN;
  END IF;
  IF r.turn_count >= c_max_turns THEN
    RETURN QUERY SELECT NULL::uuid, 'max_turns'::text;
    RETURN;
  END IF;
  IF p_section_id IS NOT NULL AND (r.followups ? p_section_id OR EXISTS (
       SELECT 1 FROM public.interview_session_holds h
        WHERE h.session_id = p_session_id AND h.account_id = acct AND h.section_id = p_section_id AND h.settled_at IS NULL AND h.released_at IS NULL)) THEN
    RETURN QUERY SELECT NULL::uuid, 'already_asked'::text;
    RETURN;
  END IF;
  IF (SELECT count(*) FROM public.interview_turns t JOIN public.interview_sessions o ON o.account_id = t.account_id AND o.id = t.session_id
       WHERE t.account_id = acct AND o.account_id = acct AND o.created_by = usr AND t.created_at > now() - interval '1 minute') >= c_per_minute THEN
    RETURN QUERY SELECT NULL::uuid, 'rate'::text;
    RETURN;
  END IF;
  SELECT a.hosted_plan_paid INTO v_paid FROM public.accounts a WHERE a.id = acct;
  IF public.interview_account_day_spent() + p_worst_micro_usd > (CASE WHEN v_paid THEN 40 ELSE 10 END) * 1000000::bigint THEN
    RETURN QUERY SELECT NULL::uuid, 'day'::text;
    RETURN;
  END IF;
  UPDATE public.interview_sessions s
     SET reserved_micro_usd = s.reserved_micro_usd + p_worst_micro_usd, turn_count = s.turn_count + 1, turn_in_flight_until = now() + c_in_flight
   WHERE s.id = p_session_id AND s.account_id = acct AND s.spent_micro_usd + s.reserved_micro_usd + p_worst_micro_usd <= s.cap_micro_usd
  RETURNING s.turn_count INTO v_seq;
  IF NOT FOUND THEN
    RETURN QUERY SELECT NULL::uuid, 'cap'::text;
    RETURN;
  END IF;
  INSERT INTO public.interview_session_holds (account_id, session_id, held_micro_usd, section_id) VALUES (acct, p_session_id, p_worst_micro_usd, p_section_id)
  RETURNING public.interview_session_holds.hold_id INTO v_hold;
  INSERT INTO public.interview_turns (account_id, session_id, seq, hold_id) VALUES (acct, p_session_id, v_seq, v_hold);
  RETURN QUERY SELECT v_hold, NULL::text;
END
$$;

-- The 1126 two-argument form, now with no section: the same bounds, no per-section rule.
CREATE OR REPLACE FUNCTION interview_turn_charge(p_session_id uuid, p_worst_micro_usd bigint)
RETURNS TABLE (out_hold uuid, out_refused text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  RETURN QUERY SELECT * FROM public.interview_turn_charge(p_session_id, p_worst_micro_usd, NULL::text);
END
$$;

-- Settle: the 1126 body, plus the hold's real cost (the day sum reads it). A hold the TTL already released has its worst case booked in spent: the settle
-- replaces that with the real cost (spent moves by actual - held) and frees nothing from reserved.
CREATE OR REPLACE FUNCTION interview_turn_settle(p_session_id uuid, p_hold_id uuid, p_actual_micro_usd bigint, p_input_tokens integer, p_output_tokens integer)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid;
  usr  uuid;
  v_id uuid;
  v_held bigint;
  v_released timestamptz;
  v_spent bigint;
BEGIN
  SELECT p.account_id, p.user_id INTO acct, usr FROM public.interview_assert_person('interview_turn_settle') p;
  IF p_session_id IS NULL OR p_hold_id IS NULL OR p_actual_micro_usd < 0 OR p_input_tokens < 0 OR p_output_tokens < 0 THEN
    RAISE EXCEPTION 'interview_turn_settle: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT s.id INTO v_id FROM public.interview_sessions s WHERE s.id = p_session_id AND s.account_id = acct AND s.created_by = usr FOR UPDATE;
  IF v_id IS NULL THEN
    RAISE EXCEPTION 'interview_turn_settle: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE public.interview_session_holds h SET settled_at = now(), settled_micro_usd = COALESCE(p_actual_micro_usd, h.held_micro_usd)
   WHERE h.hold_id = p_hold_id AND h.session_id = p_session_id AND h.account_id = acct AND h.settled_at IS NULL
  RETURNING h.held_micro_usd, h.released_at INTO v_held, v_released;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'interview_hold_refused';
  END IF;
  UPDATE public.interview_turns t SET input_tokens = p_input_tokens, output_tokens = p_output_tokens WHERE t.hold_id = p_hold_id AND t.account_id = acct;
  UPDATE public.interview_sessions s
     SET reserved_micro_usd = s.reserved_micro_usd - CASE WHEN v_released IS NULL THEN v_held ELSE 0 END,
         spent_micro_usd = s.spent_micro_usd + COALESCE(p_actual_micro_usd, v_held) - CASE WHEN v_released IS NULL THEN 0 ELSE v_held END,
         spent_usd = (s.spent_micro_usd + COALESCE(p_actual_micro_usd, v_held) - CASE WHEN v_released IS NULL THEN 0 ELSE v_held END)::numeric / 1000000,
         turn_in_flight_until = CASE WHEN EXISTS (
           SELECT 1 FROM public.interview_session_holds o WHERE o.session_id = p_session_id AND o.account_id = acct AND o.settled_at IS NULL AND o.released_at IS NULL
         ) THEN s.turn_in_flight_until ELSE NULL END
   WHERE s.id = p_session_id AND s.account_id = acct
  RETURNING s.spent_micro_usd INTO v_spent;
  RETURN v_spent;
END
$$;

REVOKE ALL ON FUNCTION interview_account_day_spent() FROM PUBLIC;
REVOKE ALL ON FUNCTION interview_turn_charge(uuid, bigint, text) FROM PUBLIC;
ALTER FUNCTION interview_account_day_spent() OWNER TO interview_session_definer;
ALTER FUNCTION interview_turn_charge(uuid, bigint, text) OWNER TO interview_session_definer;
GRANT EXECUTE ON FUNCTION interview_account_day_spent() TO app_user;
GRANT EXECUTE ON FUNCTION interview_turn_charge(uuid, bigint, text) TO app_user;

REVOKE CREATE ON SCHEMA public FROM interview_session_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE interview_session_definer FROM CURRENT_USER;
  END IF;
END
$$;
