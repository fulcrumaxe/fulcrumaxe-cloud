-- D#473 Forge workspace apps (FA-01): the thirteenth and fourteenth product surface keys, `apps` and `app_market`.
--
-- 1161 left a frozen list of twelve keys on both tables, so two more keys need the list widened. This drops and re-adds the same two
-- constraints (same names) with `apps` and `app_market` added at the end, the order of SURFACE_KEYS in packages/features/src/surfaces.ts. The list keeps
-- `engine_assistant` (added by 1161), ahead of `apps`. Nothing else changes: no column, grant, policy or function. Every existing row holds one of the old
-- twelve keys, so re-adding the wider check validates cleanly.
--
-- Numbered 1165 by the Team Lead; re-check against main right before merging. If another key migration lands first, the list here must carry its key too,
-- in order, or this check would refuse the rows that key already has.
-- Rollback: delete any `apps` and `app_market` rows, then re-add the two constraints with the twelve-key list of 1161.

ALTER TABLE surface_settings DROP CONSTRAINT surface_settings_key_check;
ALTER TABLE surface_settings ADD CONSTRAINT surface_settings_key_check CHECK (surface_key IN ('engine', 'pipeline', 'assistant', 'memory', 'sitekit', 'partners', 'vercel', 'developer_api', 'hosted_plans', 'compute', 'labs', 'engine_assistant', 'apps', 'app_market'));

ALTER TABLE account_surfaces DROP CONSTRAINT account_surfaces_key_check;
ALTER TABLE account_surfaces ADD CONSTRAINT account_surfaces_key_check CHECK (surface_key IN ('engine', 'pipeline', 'assistant', 'memory', 'sitekit', 'partners', 'vercel', 'developer_api', 'hosted_plans', 'compute', 'labs', 'engine_assistant', 'apps', 'app_market'));
