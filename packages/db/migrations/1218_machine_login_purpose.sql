-- Bug 93 (D#587): what a Claude sign-in request is for.
--
-- A standard-tier managed server needs two Claude credentials: the CLI's own login for its jobs (the sign-in that already exists) and, for its engine sessions, a long-lived token the runner keeps and serves
-- through its relay. The second is produced by a separate sign-in request, so a request now has a purpose. `host` is every request made so far and the default. `engine_token` makes the runner run the CLI's
-- token command and store what it prints as the engine's credential; the cloud never sees the token.
--
-- What:
--   machine_login_requests.purpose   'host' | 'engine_token', set when the person starts the request and never changed (the UPDATE grant names its columns and leaves this one out). Readable by the app (the
--                                    person's read of the request says which kind it is).
--   machine_commands.purpose         the same word on the signed start command, so delivery needs no join: the runner's claim reads this table alone. Only a claude_login_start may be 'engine_token'.
--
-- No definer changes: machine_login_report, machine_login_code_take and machine_login_auth_url move a request by id and status, which a purpose does not change. The report definer is deliberately not replaced.
--
-- Numbered 1218 by the Team Lead. Re-check against main right before merging and renumber to stay above its highest.

ALTER TABLE machine_login_requests ADD COLUMN purpose text NOT NULL DEFAULT 'host' CONSTRAINT machine_login_requests_purpose_check CHECK (purpose IN ('host', 'engine_token'));
GRANT SELECT (purpose) ON machine_login_requests TO app_user;

ALTER TABLE machine_commands ADD COLUMN purpose text NOT NULL DEFAULT 'host' CONSTRAINT machine_commands_purpose_check CHECK (purpose IN ('host', 'engine_token'));
ALTER TABLE machine_commands ADD CONSTRAINT machine_commands_purpose_kind CHECK (purpose = 'host' OR kind = 'claude_login_start');
