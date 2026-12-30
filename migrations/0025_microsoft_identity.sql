-- Sign in with Microsoft matches people by Microsoft's stable ID (<tenant id>:<object id>), not
-- only by email: a Microsoft email the tenant hasn't proven it owns can't open an existing account.
ALTER TABLE users ADD COLUMN microsoft_id text;
--> statement-breakpoint
CREATE UNIQUE INDEX users_microsoft_id_uq ON users (microsoft_id) WHERE microsoft_id IS NOT NULL;
