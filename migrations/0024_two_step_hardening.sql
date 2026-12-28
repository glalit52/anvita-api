-- Two-step verification for every sign-in method, single-use codes and recovery-code tracking.
-- totp_last_step: the last accepted TOTP time step, so a code can't be replayed.
-- Accounts that already have two-step on keep working: their enrolment and codes date from now.
ALTER TABLE users ADD COLUMN totp_last_step integer;
--> statement-breakpoint
ALTER TABLE users ADD COLUMN mfa_enrolled_at timestamptz;
--> statement-breakpoint
ALTER TABLE users ADD COLUMN recovery_codes_at timestamptz;
--> statement-breakpoint
UPDATE users SET mfa_enrolled_at = now(), recovery_codes_at = now() WHERE mfa_enabled;
