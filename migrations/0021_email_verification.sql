-- Email verification. New accounts start unverified and can't sign in until the owner of the
-- address clicks the link we email them. Every account that exists today is treated as verified,
-- so nobody already using Medha is locked out by this release.
ALTER TABLE users ADD COLUMN email_verified_at timestamptz;
--> statement-breakpoint
UPDATE users SET email_verified_at = coalesce(created_at, now()) WHERE email_verified_at IS NULL;
