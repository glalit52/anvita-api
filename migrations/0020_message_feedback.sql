-- Thumbs up/down on assistant answers: one row per (message, person), replaced when they change it.
CREATE TABLE message_feedback (
  message_id text NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  rating text NOT NULL CHECK (rating IN ('up', 'down')),
  reason text CHECK (reason IN ('inaccurate', 'not_helpful', 'incomplete', 'wrong_tool', 'too_slow', 'other')),
  comment text CHECK (char_length(comment) <= 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, user_id)
);
--> statement-breakpoint
CREATE INDEX message_feedback_ws_idx ON message_feedback (workspace_id, updated_at);
--> statement-breakpoint
CREATE INDEX message_feedback_thread_idx ON message_feedback (thread_id, user_id);
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anvita_tenant') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON message_feedback TO anvita_tenant;
    ALTER TABLE message_feedback ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS tenant_isolation ON message_feedback;
    CREATE POLICY tenant_isolation ON message_feedback TO anvita_tenant USING (workspace_id = current_setting('app.workspace_id', true)) WITH CHECK (workspace_id = current_setting('app.workspace_id', true));
  END IF;
END $$;
