-- PH-3.13 H6c (D#454 item 6): the stamps of an account's deletion request.
--
--   deletion_requested_at       when an owner asked to delete the account (null: no request is open)
--   deletion_due_at             the end of the grace window; the purge job (H6d, a later change) acts only on or after it
--   deletion_sub_cancel_set     true when the request itself set the Stripe subscription to end with its paid period, so a cancel undoes
--                               exactly that and never a cancellation the owner chose earlier
--
-- A stamp, not derived state, for the last column: once the request has been made, Stripe's earlier setting cannot be recovered from
-- anything we keep. The pause is derived instead: the request writes owner_paused_at with the same instant as deletion_requested_at
-- (and only when the account was not already paused by its owner), and a cancel clears owner_paused_at only while it still equals
-- deletion_requested_at, so an earlier manual pause survives a request and its cancel.
--
-- The two stamps are set and cleared together (the CHECK refuses one without the other, a due date not after the request, and the
-- cancel flag without a request). No new role or grant: platform_ops already has UPDATE on accounts and app_user SELECT, so the member
-- banner reads the due date through the tenant read of the account. The five audit actions were allowlisted by 1172.
-- Rollback: ALTER TABLE accounts DROP COLUMN deletion_sub_cancel_set, DROP COLUMN deletion_due_at, DROP COLUMN deletion_requested_at.

ALTER TABLE accounts
  ADD COLUMN deletion_requested_at   timestamptz,
  ADD COLUMN deletion_due_at         timestamptz,
  ADD COLUMN deletion_sub_cancel_set boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT accounts_deletion_stamps_check CHECK (
    (deletion_requested_at IS NULL AND deletion_due_at IS NULL AND NOT deletion_sub_cancel_set)
    OR (deletion_requested_at IS NOT NULL AND deletion_due_at IS NOT NULL AND deletion_due_at > deletion_requested_at)
  );
