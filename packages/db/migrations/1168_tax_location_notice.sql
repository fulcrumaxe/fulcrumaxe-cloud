-- G2b (D#845, Ruling 152): tell an account's owners and admins in the Inbox when Stripe has switched automatic tax off for their subscription because the billing
-- address is no longer usable. Stripe raises no error then: it finalizes the next invoice untaxed. The billing sync sees it (subscription.automatic_tax.enabled false with
-- disabled_reason requires_location_inputs); this is the notice it posts, through 1062's notice table and poster, shaped like 1155's engines-over-paid door:
--
--   billing_tax_location_notice_post(p_account, p_needed)  -> how many recipients were told (0 when nobody was, including every repeat).
--     SECURITY DEFINER, owned by onboarding_ops (1037's role, the one that owns account_notice_post and holds INSERT on account_notices), search_path pinned with pg_temp last, every
--     reference qualified. EXECUTE for platform_ops alone (the billing sync's role); PUBLIC and app_user have none. The kind is fixed ('billing.tax_location_needed', no ref, no
--     text, no ids): the caller cannot name another kind.
--     p_needed true:  starts an episode for the account and posts once. While the episode is open, repeats post nothing.
--     p_needed false: the subscription is taxed again, so the episode closes; a later loss posts again.
--   billing_tax_notice_episodes   one row per account with an open episode (account_id, started_at). Only the definer's role (onboarding_ops) has a grant on it: none for app_user or platform_ops.
--
-- Depends on 1062 (account_notices, account_notice_post) and 1037 (the role), so it is held back with them, as 1155 is. Restates no earlier function, so it joins none of the
-- held-back test lists. Numbered 1168 by the Team Lead.
-- Rollback: DROP FUNCTION billing_tax_location_notice_post(uuid, boolean); DROP TABLE billing_tax_notice_episodes.

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_auth_members m
      WHERE m.roleid = 'onboarding_ops'::regrole AND m.member = current_user::regrole AND m.admin_option
    ) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on onboarding_ops; cannot ALTER FUNCTION ... OWNER TO onboarding_ops';
    END IF;
    GRANT onboarding_ops TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO onboarding_ops;

CREATE TABLE billing_tax_notice_episodes (
  account_id  uuid PRIMARY KEY REFERENCES accounts (id) ON DELETE CASCADE,
  started_at  timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE billing_tax_notice_episodes ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_tax_notice_episodes FORCE ROW LEVEL SECURITY;
REVOKE ALL ON billing_tax_notice_episodes FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON billing_tax_notice_episodes TO onboarding_ops;
CREATE POLICY onboarding_ops_episode ON billing_tax_notice_episodes FOR ALL TO onboarding_ops USING (true) WITH CHECK (true);

CREATE FUNCTION billing_tax_location_notice_post(p_account uuid, p_needed boolean)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  prev text := pg_catalog.current_setting('app.account_id', true);
  n    integer;
  fresh integer;
BEGIN
  IF p_account IS NULL OR p_needed IS NULL THEN
    RAISE EXCEPTION 'billing_tax_location_notice_post: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF NOT p_needed THEN
    DELETE FROM public.billing_tax_notice_episodes e WHERE e.account_id = p_account;
    RETURN 0;
  END IF;
  -- A deleted or inactive account has nobody to tell, and a refusal here would fail the webhook that called it.
  IF NOT EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = p_account AND a.deleted_at IS NULL) OR NOT public.account_is_active(p_account) THEN
    RETURN 0;
  END IF;
  INSERT INTO public.billing_tax_notice_episodes (account_id) VALUES (p_account) ON CONFLICT (account_id) DO NOTHING;
  GET DIAGNOSTICS fresh = ROW_COUNT;
  IF fresh = 0 THEN
    RETURN 0;
  END IF;
  PERFORM pg_catalog.set_config('app.account_id', p_account::text, true);
  n := public.account_notice_post('billing.tax_location_needed', NULL);
  PERFORM pg_catalog.set_config('app.account_id', COALESCE(prev, ''), true);
  RETURN n;
END;
$$;

REVOKE ALL ON FUNCTION billing_tax_location_notice_post(uuid, boolean) FROM PUBLIC;
ALTER FUNCTION billing_tax_location_notice_post(uuid, boolean) OWNER TO onboarding_ops;
GRANT EXECUTE ON FUNCTION billing_tax_location_notice_post(uuid, boolean) TO platform_ops;

REVOKE CREATE ON SCHEMA public FROM onboarding_ops;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE onboarding_ops FROM CURRENT_USER;
  END IF;
END
$$;
