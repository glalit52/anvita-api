-- A downgrade (lower plan, or yearly to monthly) waits for the end of the paid period.
ALTER TABLE subscriptions ADD COLUMN scheduled_plan text;
--> statement-breakpoint
ALTER TABLE subscriptions ADD COLUMN scheduled_interval text;
