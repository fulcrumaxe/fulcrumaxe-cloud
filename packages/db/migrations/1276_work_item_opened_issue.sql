-- The GitHub issue a person had the platform open for a work item that had none.
--
-- It is kept apart from gh_number on purpose: the item keeps going by its discussion number (branch, build, merge), and nothing that keys on gh_number
-- starts to treat it as an issue-born item.
--
--   opened_issue_state   'posting'  a press holds the item and GitHub has not answered yet, or did not answer;
--                        'open'     the issue exists, under opened_issue_number;
--                        'closed'   the platform closed it.
--   opened_issue_at      when the press that holds or made it was taken; a later press that takes over moves it.
--   opened_issue_posted_at
--                        when the first post with no answer was made. A search for that issue starts here, so it moves only after a search found nothing.
--   opened_issue_title, opened_issue_body_sha256
--                        what the person confirmed. An issue our own app opened with exactly this text is this item's, also before its number is stored.
--
-- One UPDATE ... WHERE opened_issue_state IS NULL is the claim, so two presses at once make one issue.
--
-- Expand-only: six nullable columns, one check, one index, one column grant.

ALTER TABLE work_items
  ADD COLUMN opened_issue_state text,
  ADD COLUMN opened_issue_number integer,
  ADD COLUMN opened_issue_at timestamptz,
  ADD COLUMN opened_issue_posted_at timestamptz,
  ADD COLUMN opened_issue_title text,
  ADD COLUMN opened_issue_body_sha256 text,
  ADD CONSTRAINT work_items_opened_issue_check CHECK (
    num_nulls(opened_issue_state, opened_issue_number, opened_issue_at, opened_issue_title, opened_issue_body_sha256) = 5
    OR (opened_issue_at IS NOT NULL AND opened_issue_title IS NOT NULL AND opened_issue_body_sha256 ~ '^[0-9a-f]{64}$'
        AND ((opened_issue_state = 'posting' AND opened_issue_number IS NULL AND opened_issue_posted_at IS NOT NULL) OR (opened_issue_state IN ('open', 'closed') AND opened_issue_number > 0)))
  );

CREATE UNIQUE INDEX work_items_opened_issue ON work_items (account_id, repo_id, opened_issue_number) WHERE opened_issue_number IS NOT NULL;

-- 0613 made app_user's UPDATE a list of columns.
GRANT UPDATE (opened_issue_state, opened_issue_number, opened_issue_at, opened_issue_posted_at, opened_issue_title,opened_issue_body_sha256) ON work_items TO app_user;
