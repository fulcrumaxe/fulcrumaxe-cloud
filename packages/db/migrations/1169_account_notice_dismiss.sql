-- FU-562 (D#845): the Inbox reader for account_notices. A recipient can now dismiss a notice they have read.
--
--   account_notices.dismissed_at  NULL while the notice is showing; set once, by the recipient, when they dismiss it. The row is kept (no DELETE grant), so the Inbox read is
--                                 "mine, not dismissed, newest first" and nothing is lost for an audit.
--   app_user                      gains UPDATE on that one column and nothing else: no session can change a kind, a ref, an owner or a time.
--   recipient_dismiss             the UPDATE policy: the same row the SELECT policy (1062) shows, that is the caller's own row of the session's account while they are still an
--                                 owner or admin; the session must be a person (no runner, no token). A notice of another person or account is not visible to the update, so it
--                                 changes nothing. The WITH CHECK requires dismissed_at IS NOT NULL, so a session can dismiss (and dismiss again) but can never clear it: a dismissal is permanent.
--   account_notices_open          partial index for the read (account, person, newest first) over the rows still showing.
--
-- Additive: one nullable column, one grant, one policy, one index. Numbered 1169 by the Team Lead.
-- Rollback: DROP INDEX account_notices_open; DROP POLICY recipient_dismiss ON account_notices; REVOKE UPDATE (dismissed_at) ON account_notices FROM app_user; ALTER TABLE account_notices DROP COLUMN dismissed_at.

ALTER TABLE account_notices ADD COLUMN dismissed_at timestamptz;

GRANT UPDATE (dismissed_at) ON account_notices TO app_user;

CREATE POLICY recipient_dismiss ON account_notices FOR UPDATE TO app_user
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
         AND user_id = NULLIF(current_setting('app.user_id', true), '')::uuid
         AND NULLIF(current_setting('app.runner_id', true), '') IS NULL
         AND COALESCE(NULLIF(current_setting('app.token_id', true), ''), '') = ''
         AND EXISTS (SELECT 1 FROM account_members m WHERE m.account_id = account_notices.account_id AND m.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND m.role IN ('owner', 'admin')))
  WITH CHECK (dismissed_at IS NOT NULL
              AND account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
              AND user_id = NULLIF(current_setting('app.user_id', true), '')::uuid
              AND EXISTS (SELECT 1 FROM account_members m WHERE m.account_id = account_notices.account_id AND m.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND m.role IN ('owner', 'admin')));

CREATE INDEX account_notices_open ON account_notices (account_id, user_id, created_at DESC) WHERE dismissed_at IS NULL;
