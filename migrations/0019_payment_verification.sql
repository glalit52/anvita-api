-- The checkout a pending plan change is waiting on ("stripe:<session>" or "razorpay:<subscription>"),
-- so it can be confirmed with the provider without webhooks.
ALTER TABLE subscriptions ADD COLUMN pending_ref text;
--> statement-breakpoint
-- One row per provider payment that started a subscription period: checkout verification,
-- reconciliation and webhooks may all confirm the same payment, and only the first one applies it.
CREATE TABLE payment_confirmations (
  ref text PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anvita_tenant') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON payment_confirmations TO anvita_tenant;
    ALTER TABLE payment_confirmations ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS tenant_isolation ON payment_confirmations;
    CREATE POLICY tenant_isolation ON payment_confirmations TO anvita_tenant USING (workspace_id = current_setting('app.workspace_id', true)) WITH CHECK (workspace_id = current_setting('app.workspace_id', true));
  END IF;
END $$;
