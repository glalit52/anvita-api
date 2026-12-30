-- SAML email domains count only once the workspace proves it owns them with a DNS TXT record.
ALTER TABLE sso_configs ADD COLUMN verified_domains text[] NOT NULL DEFAULT '{}'::text[];
--> statement-breakpoint
ALTER TABLE sso_configs ADD COLUMN domain_token text;
