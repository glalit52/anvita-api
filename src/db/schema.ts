import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

/**
 * Every tenant-owned table carries `workspace_id`; all queries are scoped by it in the
 * service layer. Ids are prefixed strings (e.g. `wrk_…`) so they are self-describing in logs/APIs.
 */

const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const createdAt = () => ts("created_at").notNull().defaultNow();
const updatedAt = () => ts("updated_at").notNull().defaultNow();

export type Role = "owner" | "admin" | "builder" | "member" | "viewer";

// ─── Identity & tenancy ────────────────────────────────────────────────────────

export const users = pgTable("users", {
  id: text("id").primaryKey(),
  email: text("email").notNull(),
  name: text("name").notNull(),
  passwordHash: text("password_hash"),
  title: text("title").notNull().default(""),
  language: text("language").notNull().default("en"),
  timezone: text("timezone").notNull().default("Asia/Kolkata"),
  approvalChannel: text("approval_channel").notNull().default("email"),
  digest: text("digest").notNull().default("daily"),
  quietHours: boolean("quiet_hours").notNull().default(false),
  /** E.164 digits without "+", for WhatsApp approval requests. */
  phone: text("phone"),
  /** Set by platform staff: the person can't sign in anywhere (abuse, compromise). */
  blockedAt: ts("blocked_at"),
  blockedReason: text("blocked_reason"),
  /** Two-step verification (TOTP, RFC 6238). Secrets are AES-GCM encrypted; recovery codes stored as SHA-256. */
  mfaEnabled: boolean("mfa_enabled").notNull().default(false),
  totpSecretEnc: text("totp_secret_enc"),
  totpPendingEnc: text("totp_pending_enc"),
  recoveryCodes: text("recovery_codes").array().notNull().default(sql`'{}'::text[]`),
  /** The last TOTP time step accepted, so a code can't be used twice (replay protection). */
  totpLastStep: integer("totp_last_step"),
  mfaEnrolledAt: ts("mfa_enrolled_at"),
  /** When the current set of recovery codes was created. */
  recoveryCodesAt: ts("recovery_codes_at"),
  lastActiveAt: ts("last_active_at"),
  /** Null until the person clicks the link emailed to them; they can't sign in before that. */
  emailVerifiedAt: ts("email_verified_at"),
  /** Sign in with Microsoft: `<tenant id>:<object id>`, Microsoft's stable ID for the person. */
  microsoftId: text("microsoft_id"),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("users_email_uq").on(sql`lower(${t.email})`), uniqueIndex("users_microsoft_id_uq").on(t.microsoftId).where(sql`${t.microsoftId} IS NOT NULL`)]);

export const workspaces = pgTable("workspaces", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  plan: text("plan").notNull().default("Business"),
  region: text("region").notNull().default("India (Mumbai)"),
  /** Email domains considered internal (used by policies, e.g. external email approval). */
  domains: text("domains").array().notNull().default(sql`'{}'::text[]`),
  settings: jsonb("settings").$type<Record<string, string | number | boolean>>().notNull().default({}),
  installedPacks: text("installed_packs").array().notNull().default(sql`'{}'::text[]`),
  renewsAt: ts("renews_at"),
  /** Platform lifecycle, set by platform staff only: suspended workspaces can't be used; deletion is scheduled. */
  status: text("status").$type<"active" | "suspended" | "pending_deletion">().notNull().default("active"),
  statusReason: text("status_reason"),
  deletionScheduledAt: ts("deletion_scheduled_at"),
  /** Feature flags and notes set by platform staff (not editable by the tenant). */
  platformFlags: jsonb("platform_flags").$type<Record<string, boolean>>().notNull().default({}),
  platformNotes: text("platform_notes"),
  /** Set by Anvita staff when onboarding the client (shown in the console). */
  industry: text("industry").notNull().default(""),
  /** Bring-your-own Anthropic API key (AES-GCM). Calls for this workspace use it; tokens aren't charged as credits. */
  modelKeyEnc: text("model_key_enc"),
  modelKeyHint: text("model_key_hint"),
  modelKeyAddedAt: ts("model_key_added_at"),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("workspaces_slug_uq").on(t.slug)]);

export const memberships = pgTable("memberships", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  name: text("name").notNull(),
  role: text("role").$type<Role>().notNull(),
  /** suspended = deprovisioned by SCIM (kept for audit history; can't sign in to this workspace). */
  status: text("status").$type<"active" | "invited" | "suspended">().notNull().default("active"),
  sso: boolean("sso").notNull().default(false),
  /** IdP's id for this person (SCIM externalId), if provisioned. */
  externalId: text("external_id"),
  inviteTokenHash: text("invite_token_hash"),
  invitedBy: text("invited_by"),
  lastActiveAt: ts("last_active_at"),
  createdAt: createdAt(),
}, (t) => [
  uniqueIndex("memberships_ws_email_uq").on(t.workspaceId, sql`lower(${t.email})`),
  index("memberships_user_idx").on(t.userId),
]);

/** Enterprise sign-in (SAML 2.0) and provisioning (SCIM 2.0), one per workspace. */
export const ssoConfigs = pgTable("sso_configs", {
  workspaceId: text("workspace_id").primaryKey().references(() => workspaces.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(false),
  /** IdP single sign-on URL (HTTP-Redirect binding). */
  entryPoint: text("entry_point"),
  idpIssuer: text("idp_issuer"),
  /** IdP signing certificate(s), PEM. */
  idpCert: text("idp_cert"),
  /** Email domains this IdP may sign in. Only verified ones are routed, enforced and trusted. */
  domains: text("domains").array().notNull().default(sql`'{}'::text[]`),
  /** Domains proven with a DNS TXT record (subset of `domains`). */
  verifiedDomains: text("verified_domains").array().notNull().default(sql`'{}'::text[]`),
  /** The value of the `_medha-verification` TXT record that proves a domain. */
  domainToken: text("domain_token"),
  /** Members with these domains must use SSO (password sign-in refused). */
  enforced: boolean("enforced").notNull().default(false),
  /** Create members on first SSO sign-in (otherwise SCIM or invites only). */
  allowJit: boolean("allow_jit").notNull().default(true),
  defaultRole: text("default_role").$type<Role>().notNull().default("member"),
  scimTokenHash: text("scim_token_hash"),
  scimTokenHint: text("scim_token_hint"),
  updatedAt: updatedAt(),
});

/** Consumed SAML assertion ids (replay protection across instances). */
export const samlReplays = pgTable("saml_replays", {
  id: text("id").primaryKey(),
  expiresAt: ts("expires_at").notNull(),
});

export const refreshTokens = pgTable("refresh_tokens", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull(),
  expiresAt: ts("expires_at").notNull(),
  revokedAt: ts("revoked_at"),
  userAgent: text("user_agent"),
  /** One sign-in = one session; rotated refresh tokens keep the session id, sign-in time and method. */
  sessionId: text("session_id"),
  authTime: ts("auth_time"),
  /** How the session was authenticated: pwd, pwd+otp, sso. */
  amr: text("amr").notNull().default("pwd"),
  ip: text("ip"),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("refresh_tokens_hash_uq").on(t.tokenHash), index("refresh_tokens_session_idx").on(t.sessionId)]);

export const apiKeys = pgTable("api_keys", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  prefix: text("prefix").notNull(),
  keyHash: text("key_hash").notNull(),
  scope: text("scope").notNull(),
  createdBy: text("created_by"),
  lastUsedAt: ts("last_used_at"),
  revokedAt: ts("revoked_at"),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("api_keys_hash_uq").on(t.keyHash), index("api_keys_ws_idx").on(t.workspaceId)]);

// ─── Integrations ──────────────────────────────────────────────────────────────

export const connections = pgTable("connections", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  appId: text("app_id").notNull(),
  scope: text("scope").$type<"workspace" | "user" | "shared">().notNull().default("workspace"),
  ownerUserId: text("owner_user_id"),
  connectedByName: text("connected_by_name").notNull(),
  status: text("status").$type<"healthy" | "expired" | "error">().notNull().default("healthy"),
  sharedWith: text("shared_with").array().notNull().default(sql`'{}'::text[]`),
  /** AES-256-GCM encrypted JSON credentials (never returned by the API, never sent to the model). */
  credentialsEnc: text("credentials_enc"),
  /** live = real credentials (OAuth or API key); demo = sample-data driver. */
  mode: text("mode").$type<"live" | "demo">().notNull().default("demo"),
  /** Human label of the connected account (Slack team, shop domain, email…). */
  account: text("account"),
  /** Provider-side id used to route inbound events (Slack team id, WhatsApp phone number id). */
  externalId: text("external_id"),
  /** Last health-check outcome shown in the UI. */
  statusDetail: text("status_detail"),
  actionsUsed30d: integer("actions_used_30d").notNull().default(0),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("connections_ws_app_uq").on(t.workspaceId, t.appId), index("connections_external_idx").on(t.appId, t.externalId)]);

export const mcpServers = pgTable("mcp_servers", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  url: text("url").notNull(),
  auth: text("auth").$type<"oauth" | "bearer" | "none">().notNull().default("none"),
  tokenEnc: text("token_enc"),
  tools: integer("tools").notNull().default(0),
  /** Tool definitions discovered via tools/list (refreshed on check). */
  toolDefs: jsonb("tool_defs").$type<{ name: string; description?: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown> }[]>().notNull().default([]),
  enabled: boolean("enabled").notNull().default(true),
  lastError: text("last_error"),
  lastCheckedAt: ts("last_checked_at"),
  status: text("status").$type<"healthy" | "error">().notNull().default("healthy"),
  createdAt: createdAt(),
});

export interface ApiOperation {
  id: string;
  method: string;
  path: string;
  summary: string;
  params: { name: string; in: "path" | "query" | "header"; required: boolean; description?: string; schema?: Record<string, unknown> }[];
  body?: Record<string, unknown> | null;
  sideEffect: "none" | "write" | "external" | "destructive";
  enabled: boolean;
}

/** Internal / third-party REST APIs imported from an OpenAPI spec and exposed as tools. */
export const customApis = pgTable("custom_apis", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  baseUrl: text("base_url").notNull(),
  authType: text("auth_type").$type<"none" | "bearer" | "header" | "query" | "basic">().notNull().default("none"),
  /** Header or query parameter name for API-key auth. */
  authName: text("auth_name"),
  secretEnc: text("secret_enc"),
  operations: jsonb("operations").$type<ApiOperation[]>().notNull().default([]),
  enabled: boolean("enabled").notNull().default(true),
  createdBy: text("created_by"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [uniqueIndex("custom_apis_ws_slug_uq").on(t.workspaceId, t.slug)]);

// ─── Conversations & runs ──────────────────────────────────────────────────────

export const threads = pgTable("threads", {
  jobOwner: text("job_owner"),
  jobDueAt: ts("job_due_at"),
  jobCompletedAt: ts("job_completed_at"),
  jobRemindedAt: ts("job_reminded_at"),
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  createdBy: text("created_by"),
  title: text("title").notNull(),
  channel: text("channel").$type<"web" | "slack" | "whatsapp" | "teams" | "widget" | "email" | "voice">().notNull().default("web"),
  channelLabel: text("channel_label"),
  pinned: boolean("pinned").notNull().default(false),
  unread: boolean("unread").notNull().default(false),
  status: text("status").$type<"running" | "waiting" | "done">().notNull().default("done"),
  workerId: text("worker_id"),
  /** Channel conversation this thread mirrors, e.g. `slack:C123:1700.1` or `wa:<phone id>:<customer>`. */
  externalRef: text("external_ref"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index("threads_ws_updated_idx").on(t.workspaceId, t.updatedAt), uniqueIndex("threads_external_uq").on(t.workspaceId, t.externalRef)]);

export const messages = pgTable("messages", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  threadId: text("thread_id").notNull().references(() => threads.id, { onDelete: "cascade" }),
  role: text("role").$type<"user" | "assistant">().notNull(),
  author: text("author").notNull(),
  authorId: text("author_id"),
  blocks: jsonb("blocks").$type<unknown[]>().notNull().default([]),
  streaming: boolean("streaming").notNull().default(false),
  runId: text("run_id"),
  createdAt: createdAt(),
}, (t) => [index("messages_thread_idx").on(t.threadId, t.createdAt)]);

export type FeedbackRating = "up" | "down";
export const FEEDBACK_REASONS = ["inaccurate", "not_helpful", "incomplete", "wrong_tool", "too_slow", "other"] as const;
export type FeedbackReason = (typeof FEEDBACK_REASONS)[number];

/** A person's thumbs up/down on an assistant answer; one row per (message, person). */
export const messageFeedback = pgTable("message_feedback", {
  messageId: text("message_id").notNull().references(() => messages.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  threadId: text("thread_id").notNull().references(() => threads.id, { onDelete: "cascade" }),
  rating: text("rating").$type<FeedbackRating>().notNull(),
  reason: text("reason").$type<FeedbackReason>(),
  comment: text("comment"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  primaryKey({ columns: [t.messageId, t.userId] }),
  index("message_feedback_ws_idx").on(t.workspaceId, t.updatedAt),
  index("message_feedback_thread_idx").on(t.threadId, t.userId),
]);

/** "waiting": parked on a timer (Wait step) or a called Worker. */
export type RunStatus = "queued" | "running" | "waiting" | "waiting_approval" | "waiting_auth" | "succeeded" | "failed" | "cancelled";

export const runs = pgTable("runs", {
  pausedByUser: boolean("paused_by_user").notNull().default(false),
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  kind: text("kind").$type<"agent" | "worker" | "test">().notNull(),
  threadId: text("thread_id"),
  workerId: text("worker_id"),
  workerVersion: integer("worker_version"),
  trigger: text("trigger").notNull().default("chat"),
  status: text("status").$type<RunStatus>().notNull().default("queued"),
  assistantMessageId: text("assistant_message_id"),
  createdBy: text("created_by"),
  createdByName: text("created_by_name"),
  input: jsonb("input").$type<Record<string, unknown>>().notNull().default({}),
  /** Durable agent state: LLM transcript + pending tool calls. Lets a run pause for days and resume on any instance. */
  state: jsonb("state").$type<Record<string, unknown>>().notNull().default({}),
  estimateCredits: integer("estimate_credits"),
  creditsUsed: integer("credits_used").notNull().default(0),
  stepsCount: integer("steps_count").notNull().default(0),
  /** Assistant-message blocks already posted back to the originating channel (Slack/WhatsApp). */
  deliveredBlocks: integer("delivered_blocks").notNull().default(0),
  /** Set when a workflow's Call Worker / Loop step started this run; the parent resumes when it ends. */
  parentRunId: text("parent_run_id"),
  parentNodeId: text("parent_node_id"),
  error: text("error"),
  startedAt: ts("started_at"),
  endedAt: ts("ended_at"),
  createdAt: createdAt(),
}, (t) => [index("runs_ws_created_idx").on(t.workspaceId, t.createdAt), index("runs_worker_idx").on(t.workerId, t.createdAt), index("runs_parent_idx").on(t.parentRunId)]);

export const messageReceipts = pgTable("message_receipts", {
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  providerId: text("provider_id").notNull(),
  status: text("status").notNull(),
  receivedAt: ts("received_at").notNull().defaultNow(),
}, table => [primaryKey({ columns: [table.workspaceId, table.providerId] })]);

export const runSteps = pgTable("run_steps", {
  id: text("id").primaryKey(),
  runId: text("run_id").notNull().references(() => runs.id, { onDelete: "cascade" }),
  workspaceId: text("workspace_id").notNull(),
  seq: bigint("seq", { mode: "number" }).notNull(),
  kind: text("kind").notNull(),
  name: text("name").notNull(),
  label: text("label").notNull(),
  appId: text("app_id"),
  status: text("status").notNull(),
  input: jsonb("input"),
  output: jsonb("output"),
  model: text("model"),
  tokens: jsonb("tokens"),
  credits: integer("credits").notNull().default(0),
  startedAt: ts("started_at"),
  endedAt: ts("ended_at"),
}, (t) => [index("run_steps_run_idx").on(t.runId, t.seq)]);

export type ApprovalAlert = { kind: "email"; to: string } | { kind: "slack"; channel: string; ts: string } | { kind: "whatsapp"; to: string } | { kind: "push"; userId: string } | { kind: "teams"; ref: string; activityId: string };

export const approvals = pgTable("approvals", {
  decisionNote: text("decision_note"),
  decidedByUserId: text("decided_by_user_id"),
  excludedUserId: text("excluded_user_id"),
  remindedAt: ts("reminded_at"),
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  runId: text("run_id"),
  toolUseId: text("tool_use_id"),
  threadId: text("thread_id"),
  title: text("title").notNull(),
  action: text("action").notNull(),
  appId: text("app_id").notNull(),
  requestedBy: jsonb("requested_by").$type<{ type: "agent" | "worker"; name: string }>().notNull(),
  onBehalfOf: text("on_behalf_of").notNull(),
  reason: text("reason").notNull(),
  risk: text("risk").$type<"low" | "medium" | "high">().notNull().default("medium"),
  credits: integer("credits").notNull().default(0),
  preview: jsonb("preview").notNull(),
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
  policyId: text("policy_id"),
  approverRole: text("approver_role").$type<Role>(),
  status: text("status").$type<"pending" | "approved" | "rejected" | "expired">().notNull().default("pending"),
  decidedBy: text("decided_by"),
  decidedAt: ts("decided_at"),
  expiresAt: ts("expires_at").notNull(),
  /** Where approvers were alerted (Slack messages to update once decided, emails, WhatsApp). */
  alerts: jsonb("alerts").$type<ApprovalAlert[]>().notNull().default([]),
  createdAt: createdAt(),
}, (t) => [index("approvals_ws_status_idx").on(t.workspaceId, t.status, t.createdAt)]);

export const artifacts = pgTable("artifacts", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  runId: text("run_id"),
  threadId: text("thread_id"),
  kind: text("kind").$type<"pdf" | "sheet" | "chart" | "dashboard" | "doc" | "app">().notNull(),
  title: text("title").notNull(),
  subtitle: text("subtitle"),
  mime: text("mime").notNull().default("text/plain"),
  sizeBytes: integer("size_bytes").notNull().default(0),
  content: text("content").notNull().default(""),
  createdAt: createdAt(),
});

/** Append-only event log that backs SSE streams (resumable via Last-Event-ID) and cross-instance fan-out. */
export const events = pgTable("events", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  userId: text("user_id"),
  threadId: text("thread_id"),
  runId: text("run_id"),
  type: text("type").notNull(),
  data: jsonb("data").notNull(),
  createdAt: createdAt(),
}, (t) => [index("events_ws_id_idx").on(t.workspaceId, t.id), index("events_created_idx").on(t.createdAt)]);

// ─── Workers (Studio) ──────────────────────────────────────────────────────────

export interface WorkerNode {
  id: string;
  kind: string;
  title: string;
  subtitle?: string;
  appId?: string;
  x: number;
  y: number;
  config?: Record<string, unknown>;
}
export interface WorkerEdge { id: string; source: string; target: string; label?: string }

export const workers = pgTable("workers", {
  rolloutPercent: integer("rollout_percent").notNull().default(100),
  baselineVersion: integer("baseline_version"),
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  instructions: text("instructions").notNull().default(""),
  emoji: text("emoji").notNull().default("🤖"),
  color: text("color").notNull().default("#5B4CF0"),
  interaction: text("interaction").$type<"chat" | "queue" | "voice" | "api" | "document" | "scheduled">().notNull().default("chat"),
  channels: text("channels").array().notNull().default(sql`'{}'::text[]`),
  status: text("status").$type<"live" | "draft" | "paused" | "canary">().notNull().default("draft"),
  version: integer("version").notNull().default(0),
  ownerId: text("owner_id"),
  ownerName: text("owner_name").notNull(),
  apps: text("apps").array().notNull().default(sql`'{}'::text[]`),
  trigger: text("trigger").notNull().default("Manual"),
  /** 5-field cron (UTC) for scheduled workers; evaluated by the scheduler. */
  schedule: text("schedule"),
  createdFrom: text("created_from").$type<"template" | "run" | "autopilot" | "scratch">().notNull().default("scratch"),
  sourceRunId: text("source_run_id"),
  templateId: text("template_id"),
  pinned: boolean("pinned").notNull().default(false),
  /** "graph" executes the Studio graph step by step (deterministic workflow); "agent" lets the model follow it as guidance. */
  engine: text("engine").$type<"graph" | "agent">().notNull().default("graph"),
  nodes: jsonb("nodes").$type<WorkerNode[]>().notNull().default([]),
  edges: jsonb("edges").$type<WorkerEdge[]>().notNull().default([]),
  webhookSecret: text("webhook_secret"),
  lastScheduledAt: ts("last_scheduled_at"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index("workers_ws_idx").on(t.workspaceId)]);

export const workerVersions = pgTable("worker_versions", {
  id: text("id").primaryKey(),
  workerId: text("worker_id").notNull().references(() => workers.id, { onDelete: "cascade" }),
  workspaceId: text("workspace_id").notNull(),
  version: integer("version").notNull(),
  snapshot: jsonb("snapshot").$type<Record<string, unknown>>().notNull(),
  note: text("note"),
  publishedBy: text("published_by"),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("worker_versions_uq").on(t.workerId, t.version)]);

export const evalCases = pgTable("eval_cases", {
  id: text("id").primaryKey(),
  workerId: text("worker_id").notNull().references(() => workers.id, { onDelete: "cascade" }),
  workspaceId: text("workspace_id").notNull(),
  input: text("input").notNull(),
  expected: text("expected").notNull(),
  category: text("category").notNull().default("general"),
  score: real("score").notNull().default(0),
  pass: boolean("pass").notNull().default(false),
  ms: integer("ms").notNull().default(0),
  lastRunAt: ts("last_run_at"),
  createdAt: createdAt(),
});

export const queueItems = pgTable("queue_items", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  workerId: text("worker_id").notNull().references(() => workers.id, { onDelete: "cascade" }),
  ref: text("ref").notNull(),
  title: text("title").notNull(),
  source: text("source").notNull(),
  status: text("status").$type<"needs_review" | "processing" | "done" | "failed" | "escalated">().notNull().default("processing"),
  confidence: real("confidence").notNull().default(0),
  amount: text("amount"),
  assignee: text("assignee"),
  fields: jsonb("fields").$type<{ label: string; value: string; confidence?: number }[]>().notNull().default([]),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index("queue_items_worker_idx").on(t.workerId, t.updatedAt)]);

export const inboxConversations = pgTable("inbox_conversations", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  workerId: text("worker_id"),
  workerName: text("worker_name").notNull(),
  customer: text("customer").notNull(),
  phone: text("phone").notNull().default(""),
  channel: text("channel").$type<"whatsapp" | "voice" | "widget">().notNull(),
  reason: text("reason").notNull(),
  sentiment: text("sentiment").$type<"negative" | "neutral" | "positive">().notNull().default("neutral"),
  language: text("language").notNull().default("English"),
  summary: text("summary").notNull().default(""),
  transcript: jsonb("transcript").$type<{ from: "customer" | "worker" | "agent"; text: string; time: string }[]>().notNull().default([]),
  status: text("status").$type<"open" | "taken" | "resolved">().notNull().default("open"),
  assigneeId: text("assignee_id"),
  assigneeName: text("assignee_name"),
  notes: text("notes").notNull().default(""),
  /** Thread mirroring the customer conversation; human replies are delivered back through it. */
  threadId: text("thread_id"),
  waitingSince: ts("waiting_since").notNull().defaultNow(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

// ─── Knowledge, memory, skills ─────────────────────────────────────────────────

export const knowledgeBases = pgTable("knowledge_bases", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  usedBy: text("used_by").array().notNull().default(sql`'{}'::text[]`),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const kbSources = pgTable("kb_sources", {
  id: text("id").primaryKey(),
  kbId: text("kb_id").notNull().references(() => knowledgeBases.id, { onDelete: "cascade" }),
  workspaceId: text("workspace_id").notNull(),
  appId: text("app_id").notNull(),
  label: text("label").notNull(),
  status: text("status").$type<"synced" | "syncing" | "error">().notNull().default("synced"),
  error: text("error"),
  lastSyncAt: ts("last_sync_at"),
  createdAt: createdAt(),
});

export const kbDocuments = pgTable("kb_documents", {
  id: text("id").primaryKey(),
  kbId: text("kb_id").notNull().references(() => knowledgeBases.id, { onDelete: "cascade" }),
  workspaceId: text("workspace_id").notNull(),
  sourceId: text("source_id"),
  title: text("title").notNull(),
  mime: text("mime").notNull().default("text/plain"),
  url: text("url"),
  bytes: integer("bytes").notNull().default(0),
  chunks: integer("chunks").notNull().default(0),
  createdAt: createdAt(),
}, (t) => [index("kb_documents_kb_idx").on(t.kbId)]);

export const kbChunks = pgTable("kb_chunks", {
  id: text("id").primaryKey(),
  documentId: text("document_id").notNull().references(() => kbDocuments.id, { onDelete: "cascade" }),
  kbId: text("kb_id").notNull(),
  workspaceId: text("workspace_id").notNull(),
  seq: integer("seq").notNull(),
  content: text("content").notNull(),
  tsv: tsvector("tsv").generatedAlwaysAs(sql`to_tsvector('simple', content)`),
}, (t) => [index("kb_chunks_tsv_idx").using("gin", t.tsv), index("kb_chunks_ws_kb_idx").on(t.workspaceId, t.kbId)]);

export const memories = pgTable("memories", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  scope: text("scope").$type<"workspace" | "user" | "worker">().notNull().default("workspace"),
  scopeId: text("scope_id"),
  type: text("type").$type<"fact" | "preference" | "glossary" | "person" | "process">().notNull().default("fact"),
  content: text("content").notNull(),
  source: text("source").notNull(),
  sourceRunId: text("source_run_id"),
  uses: integer("uses").notNull().default(0),
  lastUsedAt: ts("last_used_at"),
  createdAt: createdAt(),
}, (t) => [index("memories_ws_idx").on(t.workspaceId)]);

export const skills = pgTable("skills", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  description: text("description").notNull(),
  stepsMd: text("steps_md").notNull().default(""),
  author: text("author").$type<"anvita" | "user" | "pack">().notNull().default("user"),
  pack: text("pack"),
  tools: text("tools").array().notNull().default(sql`'{}'::text[]`),
  uses: integer("uses").notNull().default(0),
  createdAt: createdAt(),
});

// ─── Governance ────────────────────────────────────────────────────────────────

export const policies = pgTable("policies", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  /** Comma-separated action globs, e.g. `gmail.send, outlook.send` or `*.delete`. */
  appliesTo: text("applies_to").notNull(),
  /** Condition expression (see runtime/policy.ts), e.g. `amount > 5000`, `external_recipients > 0`, `always`. */
  condition: text("condition").notNull().default("always"),
  effect: text("effect").$type<"allow" | "approve" | "deny">().notNull(),
  approvers: text("approvers"),
  enabled: boolean("enabled").notNull().default(true),
  priority: integer("priority").notNull().default(100),
  hits30d: integer("hits_30d").notNull().default(0),
  createdAt: createdAt(),
});

/** Tamper-evident audit log: each row hashes its content plus the previous row's hash (per workspace). */
export const auditEvents = pgTable("audit_events", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  actor: text("actor").notNull(),
  actorId: text("actor_id"),
  actorType: text("actor_type").$type<"user" | "agent" | "worker" | "system">().notNull(),
  action: text("action").notNull(),
  target: text("target").notNull(),
  channel: text("channel").notNull().default("Web"),
  ip: text("ip"),
  payload: jsonb("payload"),
  prevHash: text("prev_hash"),
  hash: text("hash").notNull(),
  createdAt: createdAt(),
}, (t) => [index("audit_ws_id_idx").on(t.workspaceId, t.id)]);

// ─── Billing & notifications ───────────────────────────────────────────────────

export const creditLedger = pgTable("credit_ledger", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  delta: integer("delta").notNull(),
  reason: text("reason").$type<"plan_grant" | "topup" | "usage" | "adjustment" | "refund" | "expiry">().notNull(),
  refType: text("ref_type"),
  refId: text("ref_id"),
  meta: jsonb("meta"),
  createdAt: createdAt(),
}, (t) => [index("credit_ledger_ws_idx").on(t.workspaceId, t.createdAt)]);

export const payments = pgTable("payments", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  provider: text("provider").$type<"razorpay" | "stripe">().notNull(),
  /** Razorpay order id or Stripe Checkout session id. */
  providerRef: text("provider_ref"),
  credits: integer("credits").notNull(),
  /** Amount in the currency's minor unit (paise, cents). */
  amount: integer("amount").notNull(),
  currency: text("currency").notNull(),
  status: text("status").$type<"created" | "paid" | "failed">().notNull().default("created"),
  createdBy: text("created_by"),
  createdAt: createdAt(),
  paidAt: ts("paid_at"),
}, (t) => [uniqueIndex("payments_provider_ref_uq").on(t.provider, t.providerRef)]);

/** One subscription per workspace: which plan, billing interval, period and how it's paid. */
export const subscriptions = pgTable("subscriptions", {
  workspaceId: text("workspace_id").primaryKey().references(() => workspaces.id, { onDelete: "cascade" }),
  plan: text("plan").notNull().default("starter"),
  interval: text("interval").$type<"month" | "year">().notNull().default("month"),
  status: text("status").$type<"trialing" | "active" | "past_due" | "cancelled">().notNull().default("active"),
  /** razorpay / stripe subscription, or "manual" (invoices paid offline / development). */
  provider: text("provider").$type<"razorpay" | "stripe" | "manual" | "free">().notNull().default("free"),
  providerRef: text("provider_ref"),
  currentPeriodStart: ts("current_period_start").notNull(),
  currentPeriodEnd: ts("current_period_end").notNull(),
  trialEndsAt: ts("trial_ends_at"),
  cancelAtPeriodEnd: boolean("cancel_at_period_end").notNull().default(false),
  /** A plan change waiting for checkout to complete. */
  pendingPlan: text("pending_plan"),
  /** The checkout it waits on: "stripe:<checkout session>" or "razorpay:<subscription>". */
  pendingRef: text("pending_ref"),
  /** A downgrade (lower plan, or yearly → monthly) that starts when the paid period ends. */
  scheduledPlan: text("scheduled_plan"),
  scheduledInterval: text("scheduled_interval").$type<"month" | "year">(),
  updatedAt: updatedAt(),
}, (t) => [index("subscriptions_provider_ref_idx").on(t.provider, t.providerRef)]);

/** GST tax invoices for subscriptions and credit purchases. */
export const invoices = pgTable("invoices", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  number: text("number").notNull(),
  kind: text("kind").$type<"subscription" | "credits">().notNull(),
  status: text("status").$type<"paid" | "due" | "void">().notNull(),
  currency: text("currency").notNull(),
  /** Major units (rupees). */
  subtotal: real("subtotal").notNull(),
  cgst: real("cgst").notNull().default(0),
  sgst: real("sgst").notNull().default(0),
  igst: real("igst").notNull().default(0),
  total: real("total").notNull(),
  lines: jsonb("lines").$type<{ description: string; sac: string; quantity: number; amount: number }[]>().notNull(),
  /** Seller and buyer details as they were when the invoice was issued. */
  seller: jsonb("seller").$type<Record<string, string>>().notNull(),
  buyer: jsonb("buyer").$type<Record<string, string>>().notNull(),
  periodStart: ts("period_start"),
  periodEnd: ts("period_end"),
  /** Provider payment / invoice id — makes webhook retries idempotent. */
  providerRef: text("provider_ref"),
  issuedAt: ts("issued_at").notNull(),
  dueAt: ts("due_at"),
  paidAt: ts("paid_at"),
}, (t) => [uniqueIndex("invoices_number_uq").on(t.number), uniqueIndex("invoices_provider_ref_uq").on(t.providerRef), index("invoices_ws_idx").on(t.workspaceId, t.issuedAt)]);

/** Provider-side plan ids (Razorpay plans are created once per plan + interval + price). */
/** Provider payments already applied to a subscription period (first confirmation wins). */
export const paymentConfirmations = pgTable("payment_confirmations", {
  ref: text("ref").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  createdAt: createdAt(),
});

export const providerPlans = pgTable("provider_plans", {
  key: text("key").primaryKey(),
  providerId: text("provider_id").notNull(),
});

export const notifications = pgTable("notifications", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull(),
  appId: text("app_id").notNull(),
  title: text("title").notNull(),
  meta: text("meta").notNull().default(""),
  href: text("href").notNull().default("/"),
  read: boolean("read").notNull().default(false),
  createdAt: createdAt(),
}, (t) => [index("notifications_user_idx").on(t.workspaceId, t.userId, t.createdAt)]);

export const webhooks = pgTable("webhooks", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  url: text("url").notNull(),
  events: text("events").array().notNull(),
  secret: text("secret").notNull(),
  active: boolean("active").notNull().default(true),
  createdAt: createdAt(),
});

export const webhookDeliveries = pgTable("webhook_deliveries", {
  id: text("id").primaryKey(),
  webhookId: text("webhook_id").notNull().references(() => webhooks.id, { onDelete: "cascade" }),
  workspaceId: text("workspace_id").notNull(),
  event: text("event").notNull(),
  payload: jsonb("payload").notNull(),
  status: text("status").$type<"pending" | "delivered" | "failed">().notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  responseCode: integer("response_code"),
  lastError: text("last_error"),
  createdAt: createdAt(),
  deliveredAt: ts("delivered_at"),
});

/** Inbound channel event ids already processed (providers retry deliveries). */
export const channelEvents = pgTable("channel_events", {
  id: text("id").primaryKey(),
  createdAt: createdAt(),
});

// ─── Durable jobs ──────────────────────────────────────────────────────────────

export const jobs = pgTable("jobs", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  type: text("type").notNull(),
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
  status: text("status").$type<"queued" | "running" | "done" | "failed">().notNull().default("queued"),
  attempts: integer("attempts").notNull().default(0),
  maxAttempts: integer("max_attempts").notNull().default(5),
  runAt: ts("run_at").notNull().defaultNow(),
  lockedAt: ts("locked_at"),
  lockedBy: text("locked_by"),
  lastError: text("last_error"),
  /** Optional de-duplication key: at most one queued/running job per key. */
  dedupeKey: text("dedupe_key"),
  createdAt: createdAt(),
}, (t) => [
  index("jobs_ready_idx").on(t.status, t.runAt),
  uniqueIndex("jobs_dedupe_uq").on(t.dedupeKey).where(sql`${t.dedupeKey} is not null and ${t.status} in ('queued','running')`),
]);

/** Browser push subscriptions (Web Push / VAPID), per user and device. */
export const pushSubscriptions = pgTable("push_subscriptions", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  endpoint: text("endpoint").notNull(),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  userAgent: text("user_agent"),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("push_subscriptions_endpoint_uq").on(t.endpoint), index("push_subscriptions_user_idx").on(t.userId)]);

/**
 * Inbound channels a workspace exposes: a website chat widget, an inbound email address, a phone
 * number (voice provider) or a Microsoft Teams bot. Each routes to a Worker (or Medha). `key` is
 * the public id used in widget embeds and webhook URLs; secrets live encrypted in `secretEnc`.
 */
export const channelEndpoints = pgTable("channel_endpoints", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  kind: text("kind").$type<"widget" | "email" | "voice" | "teams">().notNull(),
  name: text("name").notNull(),
  workerId: text("worker_id"),
  key: text("key").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  /** Widget: allowedOrigins, greeting, color, title. Email: address, allowedSenders. Voice: provider, number, language, voice. Teams: botAppId, tenantId. */
  config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
  /** Encrypted JSON: email webhook secret, voice provider auth token, Teams bot password. */
  secretEnc: text("secret_enc"),
  createdBy: text("created_by"),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("channel_endpoints_key_uq").on(t.key), index("channel_endpoints_ws_idx").on(t.workspaceId)]);

// ─── Platform (operator) administration ────────────────────────────────────────

/** Medha staff who operate the platform. Never visible to tenants. */
export const platformStaff = pgTable("platform_staff", {
  userId: text("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  role: text("role").$type<"superadmin" | "support" | "billing">().notNull(),
  createdBy: text("created_by"),
  createdAt: createdAt(),
});

/**
 * Staff access to a tenant's data: requested by staff, approved by a workspace owner (or
 * automatic when the workspace allows standing support access), time-boxed and read-only.
 */
export const supportGrants = pgTable("support_grants", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  /** Console staff id (staff accounts live in the console's own database schema, not in users). */
  staffUserId: text("staff_user_id").notNull(),
  staffName: text("staff_name").notNull(),
  staffEmail: text("staff_email"),
  /** Set when staff end the session themselves. */
  endedAt: ts("ended_at"),
  reason: text("reason").notNull(),
  status: text("status").$type<"requested" | "active" | "denied" | "revoked" | "expired">().notNull(),
  hours: integer("hours").notNull(),
  decidedBy: text("decided_by"),
  decidedAt: ts("decided_at"),
  expiresAt: ts("expires_at"),
  createdAt: createdAt(),
}, (t) => [index("support_grants_ws_idx").on(t.workspaceId, t.createdAt)]);

/** Everything platform staff do, across tenants. */
export const platformAudit = pgTable("platform_audit", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  actorUserId: text("actor_user_id"),
  actorEmail: text("actor_email"),
  action: text("action").notNull(),
  targetWorkspaceId: text("target_workspace_id"),
  target: text("target").notNull().default(""),
  payload: jsonb("payload"),
  ip: text("ip"),
  createdAt: createdAt(),
}, (t) => [index("platform_audit_created_idx").on(t.createdAt), index("platform_audit_ws_idx").on(t.targetWorkspaceId)]);

/** Platform-wide banners (maintenance, new features) shown to every signed-in user. */
export const announcements = pgTable("announcements", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  body: text("body").notNull().default(""),
  level: text("level").$type<"info" | "warning" | "critical">().notNull().default("info"),
  /** Who sees it: everyone, or only some plans, regions or workspaces. */
  target: jsonb("target").$type<AnnouncementTarget>().notNull().default({ kind: "all" }),
  dismissible: boolean("dismissible").notNull().default(true),
  startsAt: ts("starts_at").notNull(),
  endsAt: ts("ends_at"),
  createdBy: text("created_by"),
  createdAt: createdAt(),
});

export interface AnnouncementTarget { kind: "all" | "plans" | "regions" | "clients"; plans?: string[]; regions?: string[]; clientIds?: string[] }

/**
 * Emergency controls set from the Anvita console. They live here, next to the data they
 * govern, so the client API honours them even when the console is down. `target` is a
 * workspace id (pause_workers; null = every workspace) or an app id (disable_connector,
 * force_reauth). A switch is active until lifted or until `expires_at` (at most 72 hours).
 */
export const killSwitches = pgTable("kill_switches", {
  id: text("id").primaryKey(),
  kind: text("kind").$type<"pause_workers" | "disable_connector" | "force_reauth" | "maintenance_banner">().notNull(),
  target: text("target"),
  reason: text("reason").notNull(),
  message: text("message"),
  activatedBy: text("activated_by").notNull(),
  activatedAt: ts("activated_at").notNull().defaultNow(),
  expiresAt: ts("expires_at").notNull(),
  liftedAt: ts("lifted_at"),
  liftedBy: text("lifted_by"),
}, (t) => [index("kill_switches_active_idx").on(t.expiresAt)]);

/** Platform feature flags: a default plus per-workspace overrides, managed from the console. */
export const featureFlags = pgTable("feature_flags", {
  key: text("key").primaryKey(),
  description: text("description").notNull().default(""),
  defaultOn: boolean("default_on").notNull().default(false),
  updatedBy: text("updated_by").notNull().default("system"),
  updatedAt: updatedAt(),
});

export const featureFlagOverrides = pgTable("feature_flag_overrides", {
  key: text("key").notNull().references(() => featureFlags.key, { onDelete: "cascade" }),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  value: boolean("value").notNull(),
  reason: text("reason").notNull(),
  setBy: text("set_by").notNull(),
  setAt: ts("set_at").notNull().defaultNow(),
}, (t) => [uniqueIndex("feature_flag_overrides_uq").on(t.key, t.workspaceId), index("feature_flag_overrides_ws_idx").on(t.workspaceId)]);

/**
 * Workspace data exports requested by Anvita staff (console → ops API). A background job builds
 * the same export as Settings → Export and emails it to the workspace owner; only the outcome is
 * kept here, never the exported data.
 */
export const workspaceExports = pgTable("workspace_exports", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  requestedBy: text("requested_by").notNull(),
  requestedByEmail: text("requested_by_email"),
  reason: text("reason").notNull(),
  /** queued → ready (built, not yet emailed) → delivered; failed after the last attempt. */
  status: text("status").$type<"queued" | "ready" | "delivered" | "failed">().notNull().default("queued"),
  deliveredTo: text("delivered_to").notNull(),
  bytes: integer("bytes"),
  error: text("error"),
  requestedAt: ts("requested_at").notNull().defaultNow(),
  completedAt: ts("completed_at"),
  deliveredAt: ts("delivered_at"),
}, (t) => [index("workspace_exports_ws_idx").on(t.workspaceId, t.requestedAt)]);

/** Proactive suggestions: recurring requests Medha noticed in chat that a Worker could take over. */
export const automationSuggestions = pgTable("automation_suggestions", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  /** Stable key for the request pattern, so a dismissed suggestion isn't suggested again. */
  fingerprint: text("fingerprint").notNull(),
  title: text("title").notNull(),
  evidence: text("evidence").notNull(),
  prompt: text("prompt").notNull(),
  examples: jsonb("examples").$type<string[]>().notNull().default([]),
  apps: jsonb("apps").$type<string[]>().notNull().default([]),
  templateId: text("template_id"),
  occurrences: integer("occurrences").notNull(),
  status: text("status").$type<"open" | "accepted" | "dismissed">().notNull().default("open"),
  decidedBy: text("decided_by"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [uniqueIndex("automation_suggestions_fp_idx").on(t.workspaceId, t.fingerprint)]);
