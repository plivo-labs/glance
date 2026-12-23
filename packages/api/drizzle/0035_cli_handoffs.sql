-- Used CLI handoff passes (lib/cli-handoff.ts). A pass may be traded once: the primary key makes
-- the claim atomic, which a KV get-then-put could not. Rows are only written for a genuine pass
-- and are deleted a day later by the same route.
CREATE TABLE `cli_handoffs` (
	`jti` text PRIMARY KEY NOT NULL,
	`usedAt` integer NOT NULL
);
