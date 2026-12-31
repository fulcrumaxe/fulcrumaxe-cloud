-- The debater runs on the code reviewer's model for features and larger.
--
-- It only ever runs for a feature or a critical change, on the model its default row names: haiku for a feature, sonnet for a critical one. Asked there to
-- find what the other reviewers missed, the small model raises alarms that are not real. Its rows move up to the code reviewer's: Feature to sonnet-5,
-- Critical to opus-5. Small is left (the debater does not run on a small change).
--
-- Routing rows are platform-wide, so this moves every account at once. A repository's own model choice for the role (role_settings.model) still wins.
-- A row is changed only where it still names the old default, so a value somebody changed on purpose stays. Only live and proposed tables; retired and
-- rejected ones are history. packages/model-router/default-table/v1.json carries the same rows.
--
-- A new file, never an edit to a merged one (D#94 R1). The privilege bracket is copied from 1017.
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_ops TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;

-- Guarded as in 1017: the upgrade-path fixtures apply this file where the routing tables (0010) are held back.
DO $$
BEGIN
IF to_regclass('public.routing_rows') IS NOT NULL AND to_regclass('public.routing_tables') IS NOT NULL THEN
UPDATE routing_rows r
   SET model = n.model, rationale = n.rationale
  FROM routing_tables t,
       (VALUES
         ('Feature', 'haiku-4.5', 'sonnet-5', 'the code reviewer''s model for Feature: a smaller one raises alarms that are not real'),
         ('Critical', 'sonnet-5', 'opus-5', 'the code reviewer''s model for Critical: a smaller one raises alarms that are not real')
       ) AS n(size, was, model, rationale)
 WHERE r.table_version = t.version AND t.status IN ('live', 'proposed')
   AND r.role = 'debater' AND r.size = n.size AND r.model = n.was;
END IF;
END
$$;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_ops TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;
