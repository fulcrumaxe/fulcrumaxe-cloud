-- D#6: asking again for a server's certificate. `address_failures` is how many asks in a row failed, whatever the reason, `address_failed_at` when the last did, and `address_failure` whether
-- Cloudflare refused an order or gave no usable answer: the next ask waits longer each time and the server's card says which it was. `address_order_times` holds when each order for this server that
-- Cloudflare answered (took or refused) was sent, the last day's only: they count into the account's certificate orders a day. An order that got no such answer (no right, a rate limit, an outage) is
-- not among them. An accepted order ends the failures, never the times. The row outlives Delete, so the day's count does too.
-- Rollback: drop the four columns (their grants go with them).

ALTER TABLE managed_servers ADD COLUMN address_failures integer NOT NULL DEFAULT 0 CHECK (address_failures >= 0);
ALTER TABLE managed_servers ADD COLUMN address_failed_at timestamptz;
ALTER TABLE managed_servers ADD COLUMN address_failure text CHECK (address_failure IN ('refused', 'no_answer'));
ALTER TABLE managed_servers ADD COLUMN address_order_times timestamptz[] NOT NULL DEFAULT '{}';
GRANT SELECT (address_failures, address_failed_at, address_failure, address_order_times), UPDATE (address_failures, address_failed_at, address_failure, address_order_times) ON managed_servers TO app_user;
