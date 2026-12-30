import { and, desc, eq, gte, sql } from "drizzle-orm";
import { db, withoutTenant, type Tx } from "../db/client.js";
import { creditLedger } from "../db/schema.js";
import { config } from "../config.js";
import { AppError, paymentRequired } from "../lib/errors.js";

export interface Balance { creditsTotal: number; creditsUsed: number; remaining: number }

/**
 * Credits come in two kinds. Plan credits (a plan's or trial's grant) last until the period ends;
 * top-ups and adjustments never expire. Plan credits are spent first, so when a new period starts
 * only what's left of the last plan grant expires (`expirePlanCredits`). Balances are ledger sums.
 *
 * `remaining` is what can be spent now; `creditsUsed` is spending this cycle (since the latest
 * plan grant); `creditsTotal` is what this cycle had: remaining + used.
 */
export async function getBalance(workspaceId: string, tx: Tx = db): Promise<Balance> {
  const [row] = await tx
    .select({
      remaining: sql<number>`coalesce(sum(${creditLedger.delta}), 0)::int`,
      used: sql<number>`coalesce(-sum(${creditLedger.delta}) filter (where ${creditLedger.reason} in ('usage', 'refund') and ${creditLedger.createdAt} >= coalesce((select max(l2.created_at) from credit_ledger l2 where l2.workspace_id = ${workspaceId} and l2.reason = 'plan_grant'), 'epoch'::timestamptz)), 0)::int`,
    })
    .from(creditLedger)
    .where(eq(creditLedger.workspaceId, workspaceId));
  const remaining = Number(row?.remaining ?? 0);
  const creditsUsed = Math.max(0, Number(row?.used ?? 0));
  return { creditsTotal: remaining + creditsUsed, creditsUsed, remaining };
}

export async function grant(workspaceId: string, credits: number, reason: "plan_grant" | "topup" | "adjustment" | "refund", meta?: Record<string, unknown>, tx: Tx = db) {
  await tx.insert(creditLedger).values({ workspaceId, delta: Math.round(credits), reason, meta: meta ?? null });
}

/**
 * End the current plan period's credits: whatever is left of the latest plan grant (trial or plan)
 * expires; top-ups and adjustments stay. Call just before granting the next period's credits.
 * Returns how many credits expired.
 */
export async function expirePlanCredits(workspaceId: string, why: string, tx: Tx = db): Promise<number> {
  const [last] = await tx
    .select({ delta: creditLedger.delta, at: creditLedger.createdAt, meta: creditLedger.meta })
    .from(creditLedger)
    .where(and(eq(creditLedger.workspaceId, workspaceId), eq(creditLedger.reason, "plan_grant")))
    .orderBy(desc(creditLedger.createdAt), desc(creditLedger.id))
    .limit(1);
  if (!last || last.delta <= 0) return 0;
  const [row] = await tx
    .select({
      spent: sql<number>`coalesce(-sum(${creditLedger.delta}) filter (where ${creditLedger.reason} in ('usage', 'refund') and ${creditLedger.createdAt} >= ${last.at}), 0)::int`,
      remaining: sql<number>`coalesce(sum(${creditLedger.delta}), 0)::int`,
    })
    .from(creditLedger)
    .where(eq(creditLedger.workspaceId, workspaceId));
  const unused = Math.min(Number(row?.remaining ?? 0), last.delta - Math.max(0, Number(row?.spent ?? 0)));
  if (unused <= 0) return 0;
  await tx.insert(creditLedger).values({ workspaceId, delta: -unused, reason: "expiry", meta: { why, plan: (last.meta as { plan?: string } | null)?.plan ?? null } });
  return unused;
}

/** Record usage. Usage is always recorded (work already happened); quota is enforced before work starts. */
export async function charge(workspaceId: string, credits: number, ref: { type: string; id: string }, meta?: Record<string, unknown>, tx: Tx = db) {
  if (credits <= 0) return;
  await tx.insert(creditLedger).values({ workspaceId, delta: -Math.round(credits), reason: "usage", refType: ref.type, refId: ref.id, meta: meta ?? null });
}

export async function assertCredits(workspaceId: string, needed = 1) {
  const b = await getBalance(workspaceId);
  if (b.remaining < needed) throw paymentRequired(`This workspace is out of credits (${b.remaining} left). Top up in Settings → Billing.`);
  await assertWithinCap(workspaceId, needed);
}

export async function usageByDay(workspaceId: string, days = 30) {
  const since = new Date(Date.now() - days * 86400_000);
  return db
    .select({ day: sql<string>`to_char(date_trunc('day', ${creditLedger.createdAt}), 'YYYY-MM-DD')`, credits: sql<number>`(-sum(${creditLedger.delta}))::int` })
    .from(creditLedger)
    .where(and(eq(creditLedger.workspaceId, workspaceId), eq(creditLedger.reason, "usage"), gte(creditLedger.createdAt, since)))
    .groupBy(sql`1`)
    .orderBy(sql`1`);
}

/**
 * Anthropic list prices in USD per 1M tokens (platform.claude.com/docs/en/about-claude/pricing,
 * checked 30 Dec 2026). `write` is a 5-minute cache write; a 1-hour write costs 2× input.
 * `long` is Haiku 5.5's price for prompts over 100,000 tokens.
 */
type Price = { in: number; out: number; write: number; read: number; long?: Omit<Price, "long"> };
const OPUS_5_5: Price = { in: 4, out: 20, write: 5, read: 0.2 };
const OPUS_5: Price = { in: 5, out: 25, write: 6.25, read: 0.5 };
const SONNET_5_5: Price = { in: 2, out: 10, write: 2.5, read: 0.1 };
const FABLE_5_2: Price = { in: 8, out: 40, write: 10, read: 0.2 };
const FABLE_5_1: Price = { in: 10, out: 50, write: 12.5, read: 0.25 };
const FABLE_5: Price = { in: 10, out: 50, write: 12.5, read: 1 };
const PRICES: Record<string, Price> = {
  "claude-fable-5-2": FABLE_5_2,
  "claude-mythos-5-2": FABLE_5_2,
  "claude-fable-5-1": FABLE_5_1,
  "claude-mythos-5-1": FABLE_5_1,
  "claude-fable-5": FABLE_5,
  "claude-mythos-5": FABLE_5,
  "claude-opus-5-6": OPUS_5_5,
  "claude-opus-5-5": OPUS_5_5,
  "claude-opus-5": OPUS_5,
  "claude-opus-4-8": OPUS_5,
  "claude-opus-4-7": OPUS_5,
  "claude-opus-4-6": OPUS_5,
  "claude-opus-4-5": OPUS_5,
  "claude-sonnet-5-6": SONNET_5_5,
  "claude-sonnet-5-5": SONNET_5_5,
  "claude-sonnet-5": { in: 2, out: 10, write: 2.5, read: 0.2 },
  "claude-sonnet-4-6": { in: 3, out: 15, write: 3.75, read: 0.3 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5, write: 0.125, read: 0.01, long: { in: 0.5, out: 2.5, write: 0.625, read: 0.05 } },
  "claude-haiku-4-5": { in: 1, out: 5, write: 1.25, read: 0.1 },
  // The offline model costs nothing, but is charged like the act tier so tests and demos match production.
  scripted: SONNET_5_5,
};
/** A model this table doesn't know yet is charged at the highest current list price, never below cost. */
const UNKNOWN: Price = FABLE_5_1;
/** Web search: $10 per 1,000 searches. */
const WEB_SEARCH_USD = 0.01;

function priceFor(model: string | null | undefined): Price {
  if (!model) return UNKNOWN;
  if (PRICES[model]) return PRICES[model];
  // Dated or regional ids ("claude-opus-5-5-20261101", "us.anthropic.claude-…"): longest known id inside it.
  const key = Object.keys(PRICES).filter((k) => model.includes(k)).sort((a, b) => b.length - a.length)[0];
  return key ? PRICES[key] : UNKNOWN;
}

/** The token counts of one model attempt, as the Messages API reports them. */
export interface TokenUsage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_creation?: { ephemeral_5m_input_tokens?: number | null; ephemeral_1h_input_tokens?: number | null } | null;
}

/** A whole response's usage: per-attempt `iterations` (refusal fallbacks, tool loops), web searches, speed, region. */
export interface ResponseUsage extends TokenUsage {
  iterations?: (TokenUsage & { model?: string | null; type?: string })[] | null;
  server_tool_use?: { web_search_requests?: number | null } | null;
  speed?: string | null;
  inference_geo?: string | null;
}

function attemptUsd(model: string | null | undefined, u: TokenUsage): number {
  const base = priceFor(model);
  const write1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const write = u.cache_creation_input_tokens ?? 0;
  const write5m = Math.max(0, write - write1h);
  const read = u.cache_read_input_tokens ?? 0;
  const input = u.input_tokens ?? 0;
  // Haiku 5.5 prices the whole request higher once its prompt (cached parts included) passes 100,000 tokens.
  const p = base.long && input + write + read > 100_000 ? base.long : base;
  return (input * p.in + write5m * p.write + write1h * p.in * 2 + read * p.read + (u.output_tokens ?? 0) * p.out) / 1_000_000;
}

/** What one model response cost Medha, in USD at Anthropic list prices. */
export function responseCostUsd(model: string, usage: ResponseUsage): number {
  // `iterations` is the per-attempt source of truth: a refused attempt and the fallback model that
  // answered are billed separately (top-level usage covers only the attempt that produced the reply).
  const attempts = usage.iterations?.length ? usage.iterations : [usage];
  let usd = attempts.reduce((sum, a) => sum + attemptUsd("model" in a && a.model ? a.model : model, a), 0);
  if (usage.speed === "fast") usd *= 2;
  if (usage.inference_geo === "us") usd *= 1.1;
  return usd + (usage.server_tool_use?.web_search_requests ?? 0) * WEB_SEARCH_USD;
}

/**
 * Credits for one model response: its cost at Anthropic list prices (1 credit = $0.001) times
 * CREDIT_MARKUP, rounded up, at least 1. The markup keeps every plan's credits above what they cost.
 */
export function tokenCredits(model: string, usage: ResponseUsage) {
  return Math.max(1, Math.ceil(responseCostUsd(model, usage) * 1000 * config.CREDIT_MARKUP - 1e-9));
}

const THRESHOLDS = [0.5, 0.8, 1];

/**
 * After a run: if its usage pushed the workspace past 50 / 80 / 100 % of its credits, emit the
 * `usage.threshold` webhook and (unless billing alerts are off) notify admins. Checked per run,
 * not per charge, to keep the ledger sum off the hot path.
 */
export async function checkUsageThresholds(workspaceId: string, justUsed: number) {
  if (justUsed <= 0) return;
  const b = await getBalance(workspaceId);
  if (b.creditsTotal <= 0) return;
  const now = b.creditsUsed / b.creditsTotal;
  const before = (b.creditsUsed - justUsed) / b.creditsTotal;
  const crossed = THRESHOLDS.filter((t) => before < t && now >= t);
  if (!crossed.length) return;
  const pct = Math.round(Math.max(...crossed) * 100);
  const { emitWebhook } = await import("./webhooks.js");
  await emitWebhook(workspaceId, "usage.threshold", { threshold: pct, creditsUsed: b.creditsUsed, creditsTotal: b.creditsTotal, remaining: b.remaining });
  const { workspaces } = await import("../db/schema.js");
  const [ws] = await db.select({ settings: workspaces.settings }).from(workspaces).where(eq(workspaces.id, workspaceId));
  if (ws?.settings?.["billing.alerts"] === false) return;
  const { notify } = await import("./notifications.js");
  await notify({ workspaceId, appId: "anvita", title: pct >= 100 ? "Your workspace has used all of its credits — top up to keep Workers running" : `Your workspace has used ${pct}% of its credits`, meta: `${b.remaining.toLocaleString("en-IN")} credits left`, href: "/settings/billing", minRole: "admin" });
}

// ─── Spend limits ──────────────────────────────────────────────────────────────
// Workspace settings: `billing.monthlyCap` (credits per calendar month, IST; 0 = none) and
// `billing.runCap` (credits one run may use; 0 = none). Checked before work starts and between steps.

export interface SpendLimits { monthlyCap: number; runCap: number }

export async function spendLimits(workspaceId: string): Promise<SpendLimits> {
  const { workspaces } = await import("../db/schema.js");
  const [ws] = await db.select({ settings: workspaces.settings }).from(workspaces).where(eq(workspaces.id, workspaceId));
  const s = (ws?.settings ?? {}) as Record<string, unknown>;
  const n = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : 0);
  return { monthlyCap: n(s["billing.monthlyCap"]), runCap: n(s["billing.runCap"]) };
}

/** Credits used this calendar month (India time). */
export async function monthUsage(workspaceId: string): Promise<number> {
  const [row] = await db
    .select({ used: sql<number>`coalesce(-sum(${creditLedger.delta}), 0)::int` })
    .from(creditLedger)
    .where(and(eq(creditLedger.workspaceId, workspaceId), eq(creditLedger.reason, "usage"), sql`${creditLedger.createdAt} >= (date_trunc('month', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata')`));
  return Number(row?.used ?? 0);
}

const capWarned = new Map<string, string>();

/** Refuse new work once the monthly cap is reached (the same check as running out of credits). */
export async function assertWithinCap(workspaceId: string, needed = 0) {
  const { monthlyCap } = await spendLimits(workspaceId);
  if (!monthlyCap) return;
  const used = await monthUsage(workspaceId);
  if (used + needed > monthlyCap) {
    await warnCapReached(workspaceId, used, monthlyCap);
    throw new AppError(402, "spend_cap_reached", `This workspace has reached its monthly spend limit (${monthlyCap.toLocaleString("en-IN")} credits). An admin can raise it in Settings → Billing.`);
  }
}

/** Between steps of a run: stop it if it went past its own limit or the monthly cap. */
export async function enforceRunBudget(workspaceId: string, runId: string) {
  const { monthlyCap, runCap } = await spendLimits(workspaceId);
  if (runCap) {
    const [row] = await db.select({ used: sql<number>`coalesce(-sum(${creditLedger.delta}), 0)::int` }).from(creditLedger).where(and(eq(creditLedger.workspaceId, workspaceId), eq(creditLedger.refType, "run"), eq(creditLedger.refId, runId)));
    const used = Number(row?.used ?? 0);
    if (used >= runCap) throw new BudgetExceeded(`Stopped: this run used ${used.toLocaleString("en-IN")} credits, over the workspace's per-run limit of ${runCap.toLocaleString("en-IN")}`);
  }
  if (monthlyCap) {
    const used = await monthUsage(workspaceId);
    if (used >= monthlyCap) {
      await warnCapReached(workspaceId, used, monthlyCap);
      throw new BudgetExceeded(`Stopped: the workspace reached its monthly spend limit of ${monthlyCap.toLocaleString("en-IN")} credits`);
    }
  }
}

export class BudgetExceeded extends Error {}

async function warnCapReached(workspaceId: string, used: number, cap: number) {
  const month = new Date().toISOString().slice(0, 7);
  if (capWarned.get(workspaceId) === month) return;
  capWarned.set(workspaceId, month);
  const { notify } = await import("./notifications.js");
  // Outside the request's transaction: the request that hit the cap is refused and rolled back.
  await withoutTenant(() => notify({ workspaceId, appId: "anvita", title: "Monthly spend limit reached — Workers are paused until next month or until the limit is raised", meta: `${used.toLocaleString("en-IN")} of ${cap.toLocaleString("en-IN")} credits used`, href: "/settings/billing", minRole: "admin" })).catch(() => {});
}
