-- D#587 bug 170b: in a repo whose runs go to a runner, a planned PR child is never stacked on a sibling's open pull request.
--
-- 0944 made planned_pr_child_stack_target ignore the execution mode, so a runner child was linked to an open sibling and then refused at build start (stack_runtime_unsupported):
-- the platform opens a runner's pull request against the default branch, so a runner cannot build on top of another one. This restates that one function (0944 is the only
-- migration that defines it; 0920's and 0944's other functions are unchanged) with one more rule: a child whose effective execution mode is a runner mode has NO stack target.
-- planned_pr_child_waiting_on already answers "the open dependencies" whenever the target is NULL, so the child now waits ("Waits for X to merge") and is released by the
-- ordinary path once the dependency merges, then starts from the default branch. The mode is resolved as effectiveModeSql in the runner package does: the item's placement
-- ('cloud' is the sandbox, 'runner' is a runner), else the repository's execution_mode, else the sandbox.
--
-- The mode rule lives in one new invoker function, planned_pr_child_runs_on_runner, which the stack target and the card's sentence (TypeScript) both ask, so there is one copy.
--
-- CREATE OR REPLACE keeps the signature, owner, SECURITY INVOKER and grants (EXECUTE for app_user, none for PUBLIC); nothing is stored and nothing else changes.

CREATE FUNCTION planned_pr_child_runs_on_runner(p_child uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE w.placement
           WHEN 'cloud' THEN false
           WHEN 'runner' THEN true
           ELSE coalesce((SELECT r.execution_mode IN ('runner_local', 'runner_verified') FROM public.repos r WHERE r.id = w.repo_id AND r.account_id = w.account_id), false)
         END
    FROM public.work_items w
   WHERE w.id = p_child AND w.account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
$$;

CREATE OR REPLACE FUNCTION planned_pr_child_stack_target(p_child uuid)
RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  c    record;
  deps text[];
  sib  record;
BEGIN
  SELECT w.parent_id, w.repo_id INTO c FROM public.work_items w WHERE w.id = p_child AND w.account_id = acct;
  IF NOT FOUND OR c.parent_id IS NULL THEN
    RETURN NULL;
  END IF;
  -- A runner child never stacks (the platform opens a runner's pull request against the default branch).
  IF coalesce(public.planned_pr_child_runs_on_runner(p_child), false) THEN
    RETURN NULL;
  END IF;
  deps := public.planned_pr_child_open_deps(p_child);
  IF cardinality(deps) <> 1 THEN
    RETURN NULL;
  END IF;
  SELECT s.id, s.repo_id, s.stage, s.halted_at INTO sib
    FROM public.work_items s WHERE s.account_id = acct AND s.parent_id = c.parent_id AND s.planned_pr_key = deps[1];
  IF NOT FOUND OR sib.halted_at IS NOT NULL OR sib.stage NOT IN ('pr_opened', 'changes_requested', 'review_passed') OR sib.repo_id IS DISTINCT FROM c.repo_id OR c.repo_id IS NULL THEN
    RETURN NULL;
  END IF;
  -- Linking must not make a cycle: the child may not already be in the sibling's stack.
  IF EXISTS (
    WITH RECURSIVE up(id) AS (
      SELECT sib.id
      UNION
      SELECT w.stack_parent_id FROM up u JOIN public.work_items w ON w.account_id = acct AND w.id = u.id WHERE w.stack_parent_id IS NOT NULL
    )
    SELECT 1 FROM up WHERE id = p_child
  ) THEN
    RETURN NULL;
  END IF;
  RETURN sib.id;
END $$;

REVOKE ALL ON FUNCTION planned_pr_child_runs_on_runner(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION planned_pr_child_runs_on_runner(uuid) TO app_user;
