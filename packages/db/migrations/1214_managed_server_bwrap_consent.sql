-- D#587: before a customer's server has its AppArmor user-namespace restriction relaxed for the runner's own copy of bubblewrap, the customer says yes in the product.
--
-- managed_servers gains `bwrap_copy_consent`: true when the person agreed (the server is made from the default image with the helper installed), false when they declined (the server is made from
-- Ubuntu 24.04 and nothing is relaxed), NULL for a server made before the choice was asked (nothing was recorded, and nothing is guessed). The create writes it with the row (INSERT) and every read shows it
-- (SELECT); app_user holds SELECT on this table column by column since 1158, so the column is granted by name. It is not updatable: a changed mind is a new server (a restored server keeps the image it was saved from).
--
-- Numbered 1214 by the Team Lead's pre-assignment. Re-check against main right before merging and renumber to stay above its highest.
-- Rollback: ALTER TABLE managed_servers DROP COLUMN bwrap_copy_consent.

ALTER TABLE managed_servers ADD COLUMN bwrap_copy_consent boolean;
GRANT SELECT (bwrap_copy_consent), INSERT (bwrap_copy_consent) ON managed_servers TO app_user;
