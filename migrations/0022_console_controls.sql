CREATE TABLE "feature_flag_overrides" (
	"key" text NOT NULL,
	"workspace_id" text NOT NULL,
	"value" boolean NOT NULL,
	"reason" text NOT NULL,
	"set_by" text NOT NULL,
	"set_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "feature_flags" (
	"key" text PRIMARY KEY NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"default_on" boolean DEFAULT false NOT NULL,
	"updated_by" text DEFAULT 'system' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "kill_switches" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"target" text,
	"reason" text NOT NULL,
	"message" text,
	"activated_by" text NOT NULL,
	"activated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"lifted_at" timestamp with time zone,
	"lifted_by" text
);
--> statement-breakpoint
ALTER TABLE "announcements" ADD COLUMN "target" jsonb DEFAULT '{"kind":"all"}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "announcements" ADD COLUMN "dismissible" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "support_grants" ADD COLUMN "staff_email" text;--> statement-breakpoint
ALTER TABLE "support_grants" ADD COLUMN "ended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "industry" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "feature_flag_overrides" ADD CONSTRAINT "feature_flag_overrides_key_feature_flags_key_fk" FOREIGN KEY ("key") REFERENCES "public"."feature_flags"("key") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feature_flag_overrides" ADD CONSTRAINT "feature_flag_overrides_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "feature_flag_overrides_uq" ON "feature_flag_overrides" USING btree ("key","workspace_id");--> statement-breakpoint
CREATE INDEX "feature_flag_overrides_ws_idx" ON "feature_flag_overrides" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "kill_switches_active_idx" ON "kill_switches" USING btree ("expires_at");--> statement-breakpoint
INSERT INTO "feature_flags" ("key", "description", "default_on") VALUES
  ('proactive_suggestions', 'Medha suggests Workers for requests people repeat in chat', true),
  ('mcp_servers', 'Workspaces can connect their own MCP servers', true),
  ('code_sandbox', 'Workers can run Python and JavaScript in the sandbox', true),
  ('web_search', 'Chat and Workers can search the web', true),
  ('voice_channel', 'Phone numbers (voice) as an inbound channel', true),
  ('teams_channel', 'Microsoft Teams bot as an inbound channel', true)
ON CONFLICT ("key") DO NOTHING;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anvita_tenant') THEN
    -- Console-managed controls: read by the service role only, never by tenant transactions.
    REVOKE ALL ON kill_switches, feature_flags, feature_flag_overrides FROM anvita_tenant;
    -- Per-workspace rows still get the standard isolation policy, as defence in depth.
    ALTER TABLE feature_flag_overrides ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS tenant_isolation ON feature_flag_overrides;
    CREATE POLICY tenant_isolation ON feature_flag_overrides TO anvita_tenant USING (workspace_id = current_setting('app.workspace_id', true)) WITH CHECK (workspace_id = current_setting('app.workspace_id', true));
  END IF;
END $$;
