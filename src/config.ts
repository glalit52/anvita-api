import "dotenv/config";
import { z } from "zod";

const bool = z
  .union([z.boolean(), z.string()])
  .transform((v) => (typeof v === "boolean" ? v : ["1", "true", "yes", "on"].includes(v.toLowerCase())));

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  /** api = HTTP only, worker = job runner only, all = both in one process (dev / small deployments). */
  ROLE: z.enum(["api", "worker", "all"]).default("all"),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().default(4000),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  PUBLIC_URL: z.string().url().default("http://localhost:4000"),
  WEB_URL: z.string().url().default("http://localhost:3000"),
  CORS_ORIGINS: z.string().default("http://localhost:3000"),

  DATABASE_URL: z.string().default("postgres://anvita:anvita@localhost:5432/anvita"),
  DATABASE_POOL_MAX: z.coerce.number().int().default(20),

  /** HMAC secret for access tokens. Must be >= 32 chars in production. */
  JWT_SECRET: z.string().min(16).default("dev-only-insecure-jwt-secret-change-me"),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().default(15 * 60),
  /**
   * Shared secret the Anvita console API uses to call /internal/ops (at least 32 characters).
   * Unset = the ops API is off. Keep it out of the browser; rotate by deploying both services.
   */
  OPS_API_TOKEN: z.string().min(32).optional(),
  /** Optional comma-separated IPs/CIDRs allowed to call /internal/ops (e.g. the console API's egress IPs). */
  OPS_ALLOWED_IPS: z.string().default(""),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().default(30),
  /** 32-byte key (base64 or hex) used to encrypt connection credentials at rest. */
  ENCRYPTION_KEY: z.string().default("ZGV2LW9ubHktZW5jcnlwdGlvbi1rZXktMzJieXRlcyE="),

  ANTHROPIC_API_KEY: z.string().optional(),
  /** Model tiers (see docs/technical-architecture.md §4.4). Configurable per deployment. */
  MODEL_ACT: z.string().default("claude-sonnet-5-5"),
  MODEL_PLAN: z.string().default("claude-opus-5-5"),
  MODEL_FAST: z.string().default("claude-haiku-5-5"),
  /** "anthropic" calls Claude; "scripted" is available only in automated tests. */
  MODEL_PROVIDER: z.enum(["anthropic", "scripted"]).optional(),
  AGENT_MAX_STEPS: z.coerce.number().int().default(24),
  AGENT_MAX_TOKENS: z.coerce.number().int().default(16000),

  JOBS_CONCURRENCY: z.coerce.number().int().default(4),
  JOBS_POLL_MS: z.coerce.number().int().default(1000),
  SCHEDULER_ENABLED: bool.default(true),

  /** Row-level security: workspace-scoped requests run as a restricted DB role (needs migration 0009's role). */
  RLS_ENABLED: bool.default(true),

  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().default(600),
  /** Per-client limit on login/signup/refresh/invite endpoints (brute-force protection). */
  AUTH_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().default(10),
  SIGNUP_ENABLED: bool.default(true),
  /**
   * "required": new accounts (password, Google, Microsoft, invite) must confirm their email address
   * before they can sign in. "off": new accounts are marked verified as they're created; only for
   * environments that can't send email yet.
   */
  EMAIL_VERIFICATION: z.enum(["required", "off"]).default("required"),
  /** Credits granted to a new workspace (Business plan default from the product spec). */
  DEFAULT_PLAN_CREDITS: z.coerce.number().int().default(200000),

  /** Payments: Razorpay (India, UPI) and/or Stripe Checkout. Unset → admins record top-ups manually. */
  RAZORPAY_KEY_ID: z.string().optional(),
  RAZORPAY_KEY_SECRET: z.string().optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional(),
  /**
   * How paid plans are charged through Razorpay. "subscription": recurring (needs Razorpay
   * Subscriptions on the account). "prepaid": a one-time payment per month or year, renewed by the
   * customer. "auto" (default): recurring when the account supports it, otherwise prepaid.
   */
  RAZORPAY_PLAN_BILLING: z.enum(["auto", "subscription", "prepaid"]).default("auto"),
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  /** Price of 1,000 credits in the smallest currency unit's major unit (₹100 by default). */
  CREDITS_PRICE_PER_1000: z.coerce.number().default(100),
  /**
   * Credits charged per $0.001 of Anthropic cost. At 1, a credit costs Medha exactly $0.001 (about
   * ₹0.088), more than the ₹0.067–0.10 a credit sells for in plans. 1.5 keeps every plan above cost.
   */
  CREDIT_MARKUP: z.coerce.number().min(1).max(10).default(1.5),
  BILLING_CURRENCY: z.string().default("INR"),
  /** Tax added at checkout (18% GST in India). */
  BILLING_TAX_RATE: z.coerce.number().min(0).max(1).default(0.18),
  /** New workspaces get this many days of the Business plan before falling back to Starter. */
  TRIAL_DAYS: z.coerce.number().int().min(0).default(14),
  /** Seller details printed on GST tax invoices. */
  SELLER_NAME: z.string().default("Anvita AI Technologies Pvt Ltd"),
  SELLER_GSTIN: z.string().default(""),
  SELLER_ADDRESS: z.string().default("Bengaluru, Karnataka, India"),
  /** GST state code of the seller (29 = Karnataka). Same-state buyers pay CGST+SGST, others IGST. */
  SELLER_STATE_CODE: z.string().default("29"),
  /** SAC for SaaS / online information services. */
  INVOICE_SAC: z.string().default("998315"),
  /** Signing secret of the Medha Slack app (Events API). */
  SLACK_SIGNING_SECRET: z.string().optional(),
  /** Web Push (VAPID). Generate with `npx web-push generate-vapid-keys`. Unset: browser push is off. */
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  VAPID_SUBJECT: z.string().default("mailto:support@anvita.ai"),
  /** How long a voice turn waits for the Worker before telling the caller "one moment". */
  VOICE_WAIT_MS: z.coerce.number().int().min(0).default(7000),
  /** Bot Framework token signing keys (Teams). Override only for testing. */
  TEAMS_JWKS_URL: z.string().url().default("https://login.botframework.com/v1/.well-known/keys"),
  RESEND_API_KEY: z.string().optional(),

  /**
   * Knowledge embeddings (1024 dims, stored with pgvector). voyage / openai call those APIs; "hash"
   * is a keyword-hashing fallback for development and tests; "none" keeps search keyword-only.
   * Default: voyage or openai when its key is set, hash outside production, otherwise none.
   */
  EMBEDDINGS_PROVIDER: z.enum(["voyage", "openai", "hash", "none"]).optional(),
  EMBEDDINGS_MODEL: z.string().optional(),
  VOYAGE_API_KEY: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),

  /**
   * Code sandbox. "remote" sends each step to the sandbox service (sandbox/server.mjs) at
   * SANDBOX_URL — the default whenever SANDBOX_URL is set, and what Railway uses. "docker" runs
   * each step in a throwaway container (no network, read-only root, CPU/memory/pid limits) and is
   * the production default otherwise. "process" runs a local interpreter in a network-less user
   * namespace with rlimits — for development only. "disabled" turns code off.
   */
  SANDBOX_PROVIDER: z.enum(["remote", "docker", "process", "disabled"]).optional(),
  /** The sandbox service, e.g. tcp://medha-sandbox.railway.internal:7070. */
  SANDBOX_URL: z.string().regex(/^tcp:\/\/[^/]+:\d+\/?$/, "Use tcp://host:port").optional(),
  /** Shared secret the sandbox service checks (at least 32 characters). */
  SANDBOX_TOKEN: z.string().min(32).optional(),
  SANDBOX_IMAGE: z.string().default("anvita-sandbox:latest"),
  SANDBOX_DOCKER_BIN: z.string().default("docker"),
  SANDBOX_TIMEOUT_MS: z.coerce.number().int().default(120_000),
  /** Long workflows: a run yields back to the queue after this much work in one go… */
  WORKFLOW_CHUNK_MS: z.coerce.number().int().min(1000).default(25_000),
  /** …and fails past these totals (a Worker's trigger step can lower or raise them: maxActiveMinutes, maxDays). */
  WORKFLOW_MAX_STEPS: z.coerce.number().int().min(10).default(5000),
  WORKFLOW_MAX_ACTIVE_MINUTES: z.coerce.number().min(1).default(60),
  WORKFLOW_MAX_DAYS: z.coerce.number().min(1).default(30),
  SANDBOX_MEMORY_MB: z.coerce.number().int().default(1024),
  SANDBOX_CPUS: z.coerce.number().default(1),
  SANDBOX_MAX_CONCURRENCY: z.coerce.number().int().default(4),
  EMAIL_FROM: z.string().default("Medha <no-reply@anvita.ai>"),
  /** Medha's email: medha@<workspace slug>.<domain> (or medha+<slug>@<domain>). */
  MEDHA_EMAIL_DOMAIN: z.string().default("anvita.ai"),
  /** Secret path segment for the inbound provider's webhook: POST /v1/hooks/medha-email/<secret>. Unset = inbound off. */
  MEDHA_EMAIL_WEBHOOK_SECRET: z.string().min(16).optional(),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid configuration:\n${parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n")}`);
  }
  const cfg = parsed.data;
  if (cfg.NODE_ENV === "production") {
    if (cfg.JWT_SECRET.startsWith("dev-only") || cfg.JWT_SECRET.length < 32) throw new Error("JWT_SECRET must be set to a random value of at least 32 characters in production");
    if (cfg.ENCRYPTION_KEY === schema.shape.ENCRYPTION_KEY.parse(undefined)) throw new Error("ENCRYPTION_KEY must be set in production");
  }
  return cfg;
}

export const config = loadConfig();

export function embeddingsProvider(): "voyage" | "openai" | "hash" | "none" {
  if (config.EMBEDDINGS_PROVIDER) return config.EMBEDDINGS_PROVIDER;
  if (config.VOYAGE_API_KEY) return "voyage";
  if (config.OPENAI_API_KEY) return "openai";
  return config.NODE_ENV === "production" ? "none" : "hash";
}

export function sandboxProvider(): "remote" | "docker" | "process" | "disabled" {
  return config.SANDBOX_PROVIDER ?? (config.SANDBOX_URL ? "remote" : config.NODE_ENV === "production" ? "docker" : "process");
}

export function modelProvider(): "anthropic" | "scripted" {
  return config.NODE_ENV === "test" && config.MODEL_PROVIDER !== "anthropic" ? "scripted" : "anthropic";
}
