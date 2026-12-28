-- Workspace data exports requested by Anvita staff through the ops API. Generated with
-- drizzle-kit from src/db/schema.ts (only this table's statements: the snapshots stop at 0017,
-- so a full generate would repeat 0018-0022), plus the tenant-isolation block every
-- workspace-scoped table gets.
CREATE TABLE "workspace_exports" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"requested_by" text NOT NULL,
	"requested_by_email" text,
	"reason" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"delivered_to" text NOT NULL,
	"bytes" integer,
	"error" text,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"delivered_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "workspace_exports" ADD CONSTRAINT "workspace_exports_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "workspace_exports_ws_idx" ON "workspace_exports" USING btree ("workspace_id","requested_at");--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anvita_tenant') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON workspace_exports TO anvita_tenant;
    ALTER TABLE workspace_exports ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS tenant_isolation ON workspace_exports;
    CREATE POLICY tenant_isolation ON workspace_exports TO anvita_tenant USING (workspace_id = current_setting('app.workspace_id', true)) WITH CHECK (workspace_id = current_setting('app.workspace_id', true));
  END IF;
END $$;
