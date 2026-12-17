ALTER TABLE threads ADD COLUMN job_owner text, ADD COLUMN job_due_at timestamptz, ADD COLUMN job_completed_at timestamptz, ADD COLUMN job_reminded_at timestamptz;
--> statement-breakpoint
CREATE INDEX threads_jobs_due ON threads (job_due_at) WHERE job_completed_at IS NULL AND job_reminded_at IS NULL AND job_owner IS NOT NULL;
--> statement-breakpoint
ALTER TABLE approvals ADD COLUMN decision_note text, ADD COLUMN decided_by_user_id text, ADD COLUMN excluded_user_id text, ADD COLUMN reminded_at timestamptz;
--> statement-breakpoint
ALTER TABLE workers ADD COLUMN rollout_percent integer DEFAULT 100 NOT NULL, ADD COLUMN baseline_version integer;
--> statement-breakpoint
CREATE TABLE message_receipts (
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  provider_id text NOT NULL,
  status text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, provider_id)
);
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anvita_tenant') THEN
    GRANT SELECT ON message_receipts TO anvita_tenant;
    ALTER TABLE message_receipts ENABLE ROW LEVEL SECURITY;
    CREATE POLICY tenant_isolation ON message_receipts TO anvita_tenant USING (workspace_id = current_setting('app.workspace_id', true));
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE runs ADD COLUMN paused_by_user boolean DEFAULT false NOT NULL;
