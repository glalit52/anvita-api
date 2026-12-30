import { and, eq, inArray, isNull, lt } from "drizzle-orm";
import { config } from "../config.js";
import { db, type Tx } from "../db/client.js";
import { invoices, paymentConfirmations, providerPlans, subscriptions, workspaces } from "../db/schema.js";
import { badRequest } from "../lib/errors.js";
import { audit } from "./audit.js";
import { expirePlanCredits, getBalance, grant } from "./credits.js";
import { publish } from "./events.js";
import { issueInvoice, taxSplit, billingProfile } from "./invoices.js";
import { notify } from "./notifications.js";
import { providers } from "./payments.js";
import { periodPrice, planById, type PlanId } from "./plans.js";

/**
 * Subscriptions. New workspaces start a Business trial and fall back to Starter (free) when it
 * ends. Paid plans renew through Razorpay or Stripe subscriptions: every successful charge
 * (webhook) extends the period, grants the plan's credits and issues a paid GST invoice. Without
 * a payment provider (self-hosted / development) plan changes take effect at once with a due
 * invoice.
 */

export type Sub = typeof subscriptions.$inferSelect;
type Interval = "month" | "year";

const addPeriod = (d: Date, interval: Interval) => {
  const n = new Date(d);
  if (interval === "year") n.setUTCFullYear(n.getUTCFullYear() + 1);
  else n.setUTCMonth(n.getUTCMonth() + 1);
  return n;
};

export async function getSubscription(workspaceId: string, tx: Tx = db): Promise<Sub> {
  const [s] = await tx.select().from(subscriptions).where(eq(subscriptions.workspaceId, workspaceId));
  if (s) return s;
  // Workspaces created before subscriptions existed: treat as Starter.
  const now = new Date();
  const [created] = await tx.insert(subscriptions).values({ workspaceId, plan: "starter", provider: "free", status: "active", currentPeriodStart: now, currentPeriodEnd: addPeriod(now, "month") }).onConflictDoNothing().returning();
  return created ?? (await tx.select().from(subscriptions).where(eq(subscriptions.workspaceId, workspaceId)))[0];
}

/** Called when a workspace is created. */
export async function startTrial(workspaceId: string, tx: Tx) {
  const now = new Date();
  const trial = config.TRIAL_DAYS > 0;
  const end = new Date(now.getTime() + (trial ? config.TRIAL_DAYS : 30) * 86400_000);
  await tx.insert(subscriptions).values({ workspaceId, plan: trial ? "business" : "starter", status: trial ? "trialing" : "active", provider: "free", currentPeriodStart: now, currentPeriodEnd: end, trialEndsAt: trial ? end : null });
  await tx.update(workspaces).set({ plan: trial ? "business" : "starter", renewsAt: end }).where(eq(workspaces.id, workspaceId));
}

async function setWorkspacePlan(workspaceId: string, plan: PlanId, renewsAt: Date) {
  await db.update(workspaces).set({ plan, renewsAt }).where(eq(workspaces.id, workspaceId));
}

async function changed(workspaceId: string) {
  await publish({ workspaceId, type: "billing.updated", data: await getBalance(workspaceId) });
}

/**
 * A paid (or free / manual) period starts: plan, period, credits and invoice. Idempotent per
 * `paymentRef` (provider payment or invoice id).
 */
export async function activatePeriod(workspaceId: string, o: { plan: PlanId; interval: Interval; provider: Sub["provider"]; providerRef?: string | null; paymentRef?: string | null; start?: Date; end?: Date; invoiceStatus?: "paid" | "due"; credit?: { amount: number; from: string } }) {
  const plan = planById[o.plan];
  const before = await getSubscription(workspaceId);
  const invoiceRef = o.paymentRef ? `${o.provider}:${o.paymentRef}` : null;
  const price = periodPrice(plan, o.interval);
  // Already processed this payment? Checkout verification, reconciliation and webhooks can all
  // confirm the same payment, possibly at once: the claim row lets exactly one of them apply it.
  if (invoiceRef) {
    const [seen] = await db.select({ id: invoices.id }).from(invoices).where(eq(invoices.providerRef, invoiceRef));
    if (seen) return before;
    const [claimed] = await db.insert(paymentConfirmations).values({ ref: invoiceRef, workspaceId }).onConflictDoNothing().returning();
    if (!claimed) return before;
  }
  try {
    return await applyPeriod(workspaceId, o, before, invoiceRef, price);
  } catch (err) {
    if (invoiceRef) await db.delete(paymentConfirmations).where(eq(paymentConfirmations.ref, invoiceRef)).catch(() => {});
    throw err;
  }
}

async function applyPeriod(workspaceId: string, o: Parameters<typeof activatePeriod>[1], before: Sub, invoiceRef: string | null, price: number) {
  const plan = planById[o.plan];
  const credit = o.credit && o.credit.amount > 0 ? Math.min(o.credit.amount, price) : 0;
  const creditNote = credit ? ` (less ₹${credit.toLocaleString("en-IN")} for unused time on ${planById[o.credit!.from as PlanId]?.name ?? o.credit!.from})` : "";
  if (price > 0) await issueInvoice({ workspaceId, kind: "subscription", description: `Medha ${plan.name} plan — ${o.interval === "year" ? "annual" : "monthly"} subscription${creditNote}`, subtotal: price - credit, status: o.invoiceStatus ?? "paid", providerRef: invoiceRef, periodStart: o.start ?? new Date(), periodEnd: o.end ?? addPeriod(o.start ?? new Date(), o.interval) });
  const start = o.start ?? new Date();
  const end = o.end ?? addPeriod(start, o.interval);
  // Switching paid subscriptions: stop the old one at the provider.
  // A prepaid payment (no providerRef) replacing a recurring subscription stops that one too.
  if (before.providerRef && before.providerRef !== (o.providerRef ?? null) && (o.providerRef || o.paymentRef)) await cancelAtProvider(before, true).catch(() => {});
  const [s] = await db
    .update(subscriptions)
    .set({ plan: o.plan, interval: o.interval, provider: o.provider, providerRef: o.providerRef ?? null, status: "active", currentPeriodStart: start, currentPeriodEnd: end, trialEndsAt: null, cancelAtPeriodEnd: false, pendingPlan: null, pendingRef: null, scheduledPlan: null, scheduledInterval: null, updatedAt: new Date() })
    .where(eq(subscriptions.workspaceId, workspaceId))
    .returning();
  // A new period: what's left of the last period's (or trial's) plan credits ends; top-ups stay.
  // An early renewal (the new period starts later) leaves the current period's credits alone.
  if (start.getTime() <= Date.now()) await expirePlanCredits(workspaceId, before.status === "trialing" ? "trial ended" : before.plan === o.plan ? "period ended" : `plan changed to ${plan.name}`);
  await grant(workspaceId, plan.credits * (o.interval === "year" ? 12 : 1), "plan_grant", { plan: plan.id, interval: o.interval, period: start.toISOString() });
  await setWorkspacePlan(workspaceId, o.plan, end);
  await audit({ workspaceId, actor: "Billing", actorType: "system", action: before.plan === o.plan && before.status === "active" ? "billing.renewed" : "billing.plan_changed", target: `${plan.name} (${o.interval}ly) until ${end.toISOString().slice(0, 10)}` });
  await changed(workspaceId);
  return s;
}

export async function downgradeToStarter(workspaceId: string, reason: string) {
  const now = new Date();
  const end = addPeriod(now, "month");
  await db.update(subscriptions).set({ plan: "starter", interval: "month", status: "active", provider: "free", providerRef: null, currentPeriodStart: now, currentPeriodEnd: end, trialEndsAt: null, cancelAtPeriodEnd: false, pendingPlan: null, pendingRef: null, updatedAt: now }).where(eq(subscriptions.workspaceId, workspaceId));
  await expirePlanCredits(workspaceId, reason);
  await grant(workspaceId, planById.starter.credits, "plan_grant", { plan: "starter", period: now.toISOString() });
  await setWorkspacePlan(workspaceId, "starter", end);
  await audit({ workspaceId, actor: "Billing", actorType: "system", action: "billing.downgraded", target: `Starter (${reason})` });
  await notify({ workspaceId, appId: "anvita", title: `Your workspace moved to the Starter plan (${reason})`, meta: "Billing · just now", href: "/settings/billing", minRole: "admin" });
  await changed(workspaceId);
}

// ─── Providers ─────────────────────────────────────────────────────────────────

export async function provider<T>(url: string, init: { method?: string; auth: string; form?: Record<string, string>; json?: unknown }): Promise<T> {
  const res = await fetch(url, {
    method: init.method ?? "POST",
    headers: { Authorization: init.auth, ...(init.form ? { "Content-Type": "application/x-www-form-urlencoded" } : init.json ? { "Content-Type": "application/json" } : {}) },
    body: init.form ? new URLSearchParams(init.form).toString() : init.json ? JSON.stringify(init.json) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: { message?: string; description?: string } };
  if (!res.ok) throw badRequest(`Payment provider error: ${(typeof data.error === "string" ? data.error : data.error?.description ?? data.error?.message) ?? res.status}`, { providerStatus: res.status });
  return data;
}
export const rzpAuth = () => `Basic ${Buffer.from(`${config.RAZORPAY_KEY_ID}:${config.RAZORPAY_KEY_SECRET}`).toString("base64")}`;
export const stripeAuth = () => `Bearer ${config.STRIPE_SECRET_KEY}`;

async function razorpayPlanId(planId: PlanId, interval: Interval, amountPaise: number) {
  const key = `razorpay:medha:${planId}:${interval}:${amountPaise}`;
  const [hit] = await db.select().from(providerPlans).where(eq(providerPlans.key, key));
  if (hit) return hit.providerId;
  const plan = await provider<{ id: string }>("https://api.razorpay.com/v1/plans", { auth: rzpAuth(), json: { period: interval === "year" ? "yearly" : "monthly", interval: 1, item: { name: `Medha ${planById[planId].name} (${interval}ly)`, amount: amountPaise, currency: config.BILLING_CURRENCY.toUpperCase() } } });
  await db.insert(providerPlans).values({ key, providerId: plan.id }).onConflictDoNothing();
  return plan.id;
}

async function cancelAtProvider(s: Sub, immediately: boolean) {
  if (!s.providerRef) return;
  if (s.provider === "stripe") {
    if (immediately) await provider(`https://api.stripe.com/v1/subscriptions/${s.providerRef}`, { method: "DELETE", auth: stripeAuth() });
    else await provider(`https://api.stripe.com/v1/subscriptions/${s.providerRef}`, { auth: stripeAuth(), form: { cancel_at_period_end: "true" } });
  } else if (s.provider === "razorpay") {
    await provider(`https://api.razorpay.com/v1/subscriptions/${s.providerRef}/cancel`, { auth: rzpAuth(), json: { cancel_at_cycle_end: immediately ? 0 : 1 } });
  }
}

export type ChangeKind = "free" | "new" | "renew" | "upgrade" | "downgrade" | "same";
const RANK: Record<string, number> = { starter: 0, growth: 1, business: 2, enterprise: 3 };

/**
 * What choosing a plan means right now, the way SaaS billing usually works:
 * - "upgrade" (higher plan, or monthly → yearly): starts now; the unused part of the current paid
 *   period comes off the price.
 * - "downgrade" (lower plan, or yearly → monthly): starts when the paid period ends; nothing is charged now.
 * - "renew": a prepaid plan paid for another period, added after the current one.
 * - "new": no paid period running (trial, Starter, lapsed): starts now at full price.
 */
export async function quotePlanChange(workspaceId: string, planId: PlanId, interval: Interval) {
  const plan = planById[planId];
  if (!plan) throw badRequest("Unknown plan");
  const cur = await getSubscription(workspaceId);
  const curPlan = planById[cur.plan as PlanId] ?? planById.starter;
  const now = new Date();
  const paidActive = cur.status === "active" && (curPlan.price ?? 0) > 0 && cur.provider !== "free" && cur.currentPeriodEnd > now;
  let kind: ChangeKind;
  if (plan.price === 0) kind = "free";
  else if (!paidActive) kind = "new";
  else if (cur.plan === planId && cur.interval === interval) kind = cur.providerRef || cur.provider === "manual" ? "same" : "renew";
  else if (cur.interval === "year" && interval === "month") kind = "downgrade";
  else if (RANK[planId] > RANK[cur.plan] || (cur.plan === planId && interval === "year")) kind = "upgrade";
  else kind = "downgrade";
  const subtotal = periodPrice(plan, interval);
  let credit = 0;
  if (kind === "upgrade" && (cur.provider === "razorpay" || cur.provider === "stripe")) {
    const length = cur.currentPeriodEnd.getTime() - cur.currentPeriodStart.getTime();
    const left = cur.currentPeriodEnd.getTime() - now.getTime();
    if (length > 0 && left > 0) credit = Math.min(subtotal - 1, Math.round((periodPrice(curPlan, cur.interval) * left) / length));
  }
  const profile = await billingProfile(workspaceId);
  const due = subtotal - credit;
  const starts = kind === "downgrade" || (kind === "free" && paidActive) ? cur.currentPeriodEnd : kind === "renew" ? cur.currentPeriodEnd : now;
  return { kind, plan: planId, interval, subtotal, credit, due, total: taxSplit(due, profile).total, fullTotal: taxSplit(subtotal, profile).total, startsAt: starts, current: cur };
}

/** A downgrade waits for the end of the paid period; the current plan stays until then. */
async function scheduleChange(cur: Sub, plan: PlanId, interval: Interval, actor: string) {
  // Stop the current recurring charge so the higher price isn't taken again at renewal.
  if (cur.providerRef) await cancelAtProvider(cur, false);
  await db.update(subscriptions).set({ scheduledPlan: plan, scheduledInterval: interval, cancelAtPeriodEnd: false, pendingPlan: null, updatedAt: new Date() }).where(eq(subscriptions.workspaceId, cur.workspaceId));
  await audit({ workspaceId: cur.workspaceId, actor, action: "billing.change_scheduled", target: `${planById[plan].name} (${interval}ly) from ${cur.currentPeriodEnd.toISOString().slice(0, 10)}` });
  await changed(cur.workspaceId);
  return { mode: "scheduled" as const, at: cur.currentPeriodEnd.toISOString() };
}

/** Keep the current plan: drop a scheduled downgrade. */
export async function undoScheduledChange(workspaceId: string, actor: string) {
  const s = await getSubscription(workspaceId);
  if (!s.scheduledPlan) return s;
  if (s.provider === "razorpay" && s.providerRef) throw badRequest("Razorpay AutoPay was already stopped for this change — choose your current plan again when the period ends");
  if (s.provider === "stripe" && s.providerRef) await provider(`https://api.stripe.com/v1/subscriptions/${s.providerRef}`, { auth: stripeAuth(), form: { cancel_at_period_end: "false" } });
  const [u] = await db.update(subscriptions).set({ scheduledPlan: null, scheduledInterval: null, updatedAt: new Date() }).where(eq(subscriptions.workspaceId, workspaceId)).returning();
  await audit({ workspaceId, actor, action: "billing.change_cancelled", target: `Staying on ${planById[s.plan as PlanId]?.name ?? s.plan}` });
  await changed(workspaceId);
  return u;
}

/** The paid period ended with a downgrade scheduled: move to it; the new period needs paying. */
async function applyScheduledChange(s: Sub, now: Date) {
  const plan = asPlan(s.scheduledPlan ?? undefined);
  const interval = s.scheduledInterval ?? "month";
  if (!plan) {
    await db.update(subscriptions).set({ scheduledPlan: null, scheduledInterval: null }).where(eq(subscriptions.workspaceId, s.workspaceId));
    return;
  }
  const avail = providers();
  if (!avail.razorpay && !avail.stripe) {
    await activatePeriod(s.workspaceId, { plan, interval, provider: "manual", start: s.currentPeriodEnd, invoiceStatus: "due" });
    return;
  }
  await db.update(subscriptions).set({ plan, interval, status: "past_due", provider: s.provider === "stripe" || !avail.razorpay ? "stripe" : "razorpay", providerRef: null, currentPeriodStart: s.currentPeriodEnd, scheduledPlan: null, scheduledInterval: null, cancelAtPeriodEnd: false, pendingPlan: null, pendingRef: null, updatedAt: now }).where(eq(subscriptions.workspaceId, s.workspaceId));
  await setWorkspacePlan(s.workspaceId, plan, s.currentPeriodEnd);
  await audit({ workspaceId: s.workspaceId, actor: "Billing", actorType: "system", action: "billing.plan_changed", target: `${planById[plan].name} (${interval}ly), awaiting payment` });
  await notify({ workspaceId: s.workspaceId, appId: "anvita", title: `Your workspace moved to ${planById[plan].name} — pay for it within ${GRACE_DAYS} days to keep it`, meta: "Billing", href: "/settings/billing", minRole: "admin" });
  await changed(s.workspaceId);
}

/** Until when "auto" skips trying Razorpay Subscriptions after the account refused it. */
let recurringOffUntil = 0;

/** Razorpay refused the Plans / Subscriptions API: the product isn't enabled for this account. */
function recurringUnavailable(err: unknown) {
  const status = (err as { details?: { providerStatus?: number } }).details?.providerStatus;
  return status === 401 || status === 403 || status === 404 || /not (been )?(enabled|activated|available)|subscription.*(feature|access)/i.test((err as Error).message ?? "");
}

/**
 * Change plan. Free plans and setups without a payment provider switch immediately; paid plans
 * return a checkout (Stripe URL or Razorpay subscription) — the switch happens when it's paid.
 */
export async function subscribe(workspaceId: string, o: { plan: PlanId; interval: Interval; provider?: "razorpay" | "stripe"; actor: { id: string | null; name: string } }) {
  const plan = planById[o.plan];
  if (!plan) throw badRequest("Unknown plan");
  if (plan.price === null) throw badRequest("Enterprise is set up by our team — contact sales@anvita.ai");
  const q = await quotePlanChange(workspaceId, o.plan, o.interval);
  const current = q.current;
  if (q.kind === "free") {
    if (current.provider === "stripe" || current.provider === "razorpay") {
      await cancelAtProvider(current, false);
      await db.update(subscriptions).set({ cancelAtPeriodEnd: true, pendingPlan: "starter", scheduledPlan: null, scheduledInterval: null, updatedAt: new Date() }).where(eq(subscriptions.workspaceId, workspaceId));
      return { mode: "scheduled" as const, at: current.currentPeriodEnd.toISOString() };
    }
    await downgradeToStarter(workspaceId, `changed by ${o.actor.name}`);
    return { mode: "activated" as const };
  }
  if (q.kind === "same") throw badRequest(`You're already on ${plan.name} (${o.interval === "year" ? "yearly" : "monthly"})`);
  if (q.kind === "downgrade") return scheduleChange(current, o.plan, o.interval, o.actor.name);

  const avail = providers();
  const via = o.provider ?? (avail.razorpay ? "razorpay" : avail.stripe ? "stripe" : null);
  if (!via) {
    // No payment provider: switch now and invoice for offline payment.
    await activatePeriod(workspaceId, { plan: o.plan, interval: o.interval, provider: "manual", invoiceStatus: "due" });
    return { mode: "activated" as const };
  }
  if (!avail[via]) throw badRequest(`${via} isn't configured on this server`);
  // What's charged now: the period's price, less the unused part of the current paid period on upgrades.
  const amount = Math.round(q.total * 100);
  const fullAmount = Math.round(q.fullTotal * 100);
  await db.update(subscriptions).set({ pendingPlan: o.plan, updatedAt: new Date() }).where(eq(subscriptions.workspaceId, workspaceId));
  const notes: Record<string, string> = { workspaceId, plan: o.plan, interval: o.interval, ...(q.credit ? { credit: String(q.credit), from: current.plan } : {}) };

  if (via === "razorpay") {
    const billing = config.RAZORPAY_PLAN_BILLING;
    // Recurring can't take a one-off credit, and a renewal of a prepaid plan stays prepaid.
    const recurring = q.credit === 0 && q.kind !== "renew";
    if (recurring && (billing === "subscription" || (billing === "auto" && Date.now() >= recurringOffUntil))) {
      try {
        const planId = await razorpayPlanId(o.plan, o.interval, fullAmount);
        const sub = await provider<{ id: string; short_url: string }>("https://api.razorpay.com/v1/subscriptions", { auth: rzpAuth(), json: { plan_id: planId, total_count: o.interval === "year" ? 10 : 120, quantity: 1, customer_notify: 1, notes } });
        await db.update(subscriptions).set({ pendingRef: `razorpay:${sub.id}` }).where(eq(subscriptions.workspaceId, workspaceId));
        return { mode: "checkout" as const, provider: "razorpay" as const, subscriptionId: sub.id, keyId: config.RAZORPAY_KEY_ID, url: sub.short_url };
      } catch (err) {
        if (billing !== "auto" || !recurringUnavailable(err)) throw err;
        // Razorpay Subscriptions isn't switched on for this account: charge the period up front.
        recurringOffUntil = Date.now() + 3600_000;
      }
    }
    const currency = config.BILLING_CURRENCY.toUpperCase();
    const order = await provider<{ id: string }>("https://api.razorpay.com/v1/orders", { auth: rzpAuth(), json: { amount, currency, receipt: `plan_${Date.now().toString(36)}`, notes: { ...notes, kind: "plan" } } });
    await db.update(subscriptions).set({ pendingRef: `razorpay_order:${order.id}` }).where(eq(subscriptions.workspaceId, workspaceId));
    return { mode: "checkout" as const, provider: "razorpay" as const, prepaid: true, orderId: order.id, keyId: config.RAZORPAY_KEY_ID, amount, currency };
  }
  // Stripe: the recurring price stays the full one; the credit is a one-time discount on the first invoice.
  const coupon = fullAmount > amount ? await provider<{ id: string }>("https://api.stripe.com/v1/coupons", { auth: stripeAuth(), form: { amount_off: String(fullAmount - amount), currency: config.BILLING_CURRENCY.toLowerCase(), duration: "once", name: `Unused time on ${planById[current.plan as PlanId]?.name ?? current.plan}` } }) : null;
  const session = await provider<{ id: string; url: string }>("https://api.stripe.com/v1/checkout/sessions", {
    auth: stripeAuth(),
    form: {
      ...(coupon ? { "discounts[0][coupon]": coupon.id } : {}),
      ...(q.credit ? { "metadata[credit]": String(q.credit), "metadata[from]": current.plan, "subscription_data[metadata][credit]": String(q.credit), "subscription_data[metadata][from]": current.plan } : {}),
      mode: "subscription",
      success_url: `${config.WEB_URL}/settings/billing?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${config.WEB_URL}/settings/billing?checkout=cancelled`,
      client_reference_id: workspaceId,
      "metadata[workspaceId]": workspaceId,
      "metadata[plan]": o.plan,
      "metadata[interval]": o.interval,
      "subscription_data[metadata][workspaceId]": workspaceId,
      "subscription_data[metadata][plan]": o.plan,
      "subscription_data[metadata][interval]": o.interval,
      "line_items[0][quantity]": "1",
      "line_items[0][price_data][currency]": config.BILLING_CURRENCY.toLowerCase(),
      "line_items[0][price_data][unit_amount]": String(fullAmount),
      "line_items[0][price_data][recurring][interval]": o.interval,
      "line_items[0][price_data][product_data][name]": `Medha ${plan.name}`,
    },
  });
  await db.update(subscriptions).set({ pendingRef: `stripe:${session.id}` }).where(eq(subscriptions.workspaceId, workspaceId));
  return { mode: "checkout" as const, provider: "stripe" as const, sessionId: session.id, url: session.url };
}

export async function cancelSubscription(workspaceId: string, actor: string, o: { actorType?: "user" | "system"; reason?: string } = {}) {
  const s = await getSubscription(workspaceId);
  if (s.plan === "starter") throw badRequest("You're on the free plan");
  if (s.status === "trialing") {
    await downgradeToStarter(workspaceId, `trial ended early by ${actor}`);
    return getSubscription(workspaceId);
  }
  await cancelAtProvider(s, false);
  const [u] = await db.update(subscriptions).set({ cancelAtPeriodEnd: true, pendingPlan: "starter", scheduledPlan: null, scheduledInterval: null, updatedAt: new Date() }).where(eq(subscriptions.workspaceId, workspaceId)).returning();
  await audit({ workspaceId, actor, actorType: o.actorType ?? "user", action: "billing.cancelled", target: `${planById[s.plan as PlanId]?.name ?? s.plan} ends ${s.currentPeriodEnd.toISOString().slice(0, 10)}${o.reason ? ` · ${o.reason}` : ""}` });
  return u;
}

export async function resumeSubscription(workspaceId: string, actor: string, o: { actorType?: "user" | "system"; reason?: string } = {}) {
  const s = await getSubscription(workspaceId);
  if (!s.cancelAtPeriodEnd) return s;
  if (s.provider === "stripe" && s.providerRef) await provider(`https://api.stripe.com/v1/subscriptions/${s.providerRef}`, { auth: stripeAuth(), form: { cancel_at_period_end: "false" } });
  if (s.provider === "razorpay" && s.providerRef) throw badRequest("Razorpay subscriptions can't be resumed after cancelling — subscribe again");
  const [u] = await db.update(subscriptions).set({ cancelAtPeriodEnd: false, pendingPlan: null, updatedAt: new Date() }).where(eq(subscriptions.workspaceId, workspaceId)).returning();
  await audit({ workspaceId, actor, actorType: o.actorType ?? "user", action: "billing.resumed", target: `${planById[s.plan as PlanId]?.name ?? s.plan}${o.reason ? ` · ${o.reason}` : ""}` });
  return u;
}

// ─── Webhooks ──────────────────────────────────────────────────────────────────

type StripeObj = { id?: string; mode?: string; subscription?: string; metadata?: Record<string, string>; amount_paid?: number; lines?: { data?: { period?: { start: number; end: number } }[] }; subscription_details?: { metadata?: Record<string, string> }; parent?: { subscription_details?: { metadata?: Record<string, string>; subscription?: string } } };

export async function handleStripeSubscriptionEvent(type: string, o: StripeObj) {
  if (type === "invoice.paid" || type === "invoice.payment_succeeded") {
    const meta = o.subscription_details?.metadata ?? o.parent?.subscription_details?.metadata ?? {};
    const subId = o.subscription ?? o.parent?.subscription_details?.subscription;
    if (!meta.workspaceId || !subId || !o.id) return false;
    const period = o.lines?.data?.[0]?.period;
    await activatePeriod(meta.workspaceId, { plan: meta.plan as PlanId, interval: (meta.interval as Interval) ?? "month", provider: "stripe", providerRef: subId, paymentRef: o.id, start: period ? new Date(period.start * 1000) : undefined, end: period ? new Date(period.end * 1000) : undefined });
    return true;
  }
  if (type === "customer.subscription.deleted" && o.id) {
    const [s] = await db.select().from(subscriptions).where(and(eq(subscriptions.provider, "stripe"), eq(subscriptions.providerRef, o.id)));
    if (s) await downgradeToStarter(s.workspaceId, "subscription ended");
    return true;
  }
  if (type === "invoice.payment_failed" && o.subscription) {
    await markPastDue("stripe", o.subscription);
    return true;
  }
  return false;
}

type RzpPayload = { subscription?: { entity?: { id: string; notes?: Record<string, string>; current_start?: number; current_end?: number } }; payment?: { entity?: { id: string } } };

export async function handleRazorpaySubscriptionEvent(event: string, p: RzpPayload) {
  const sub = p.subscription?.entity;
  if (!sub) return false;
  if (event === "subscription.charged") {
    const n = sub.notes ?? {};
    if (!n.workspaceId || !p.payment?.entity?.id) return false;
    await activatePeriod(n.workspaceId, { plan: n.plan as PlanId, interval: (n.interval as Interval) ?? "month", provider: "razorpay", providerRef: sub.id, paymentRef: p.payment.entity.id, start: sub.current_start ? new Date(sub.current_start * 1000) : undefined, end: sub.current_end ? new Date(sub.current_end * 1000) : undefined });
    return true;
  }
  if (event === "subscription.cancelled" || event === "subscription.completed") {
    const [s] = await db.select().from(subscriptions).where(and(eq(subscriptions.provider, "razorpay"), eq(subscriptions.providerRef, sub.id)));
    if (s && !s.cancelAtPeriodEnd) await downgradeToStarter(s.workspaceId, "subscription ended");
    return true;
  }
  if (event === "subscription.halted" || event === "subscription.pending") {
    await markPastDue("razorpay", sub.id);
    return true;
  }
  return false;
}

async function markPastDue(prov: "stripe" | "razorpay", ref: string) {
  const [s] = await db.update(subscriptions).set({ status: "past_due", updatedAt: new Date() }).where(and(eq(subscriptions.provider, prov), eq(subscriptions.providerRef, ref))).returning();
  if (s) await notify({ workspaceId: s.workspaceId, appId: "anvita", title: "Payment for your Medha subscription failed — update your payment method", meta: "Billing · just now", href: "/settings/billing", minRole: "admin" });
}

// ─── Confirming with the provider (works without webhooks) ─────────────────────

export type Confirmation = { status: "paid" | "pending" | "failed"; plan?: PlanId };
type StripeInvoice = { id: string; status?: string; lines?: { data?: { period?: { start: number; end: number } }[] } };
export type StripeSubscription = { id: string; status: string; metadata?: Record<string, string>; latest_invoice?: StripeInvoice | string | null; current_period_start?: number; current_period_end?: number; items?: { data?: { current_period_start?: number; current_period_end?: number }[] } };
type RzpSubscription = { id: string; status: string; notes?: Record<string, string> | []; current_start?: number | null; current_end?: number | null };
type RzpInvoice = { id: string; status: string; payment_id?: string | null; billing_start?: number | null; billing_end?: number | null };
type RzpPayment = { id: string; status: string; amount: number };

const fromUnix = (s?: number | null) => (s ? new Date(s * 1000) : undefined);
const asPlan = (p: string | undefined): PlanId | null => (p && planById[p as PlanId] ? (p as PlanId) : null);
const asInterval = (i: string | undefined): Interval => (i === "year" ? "year" : "month");
const notesOf = (n: RzpSubscription["notes"]): Record<string, string> => (n && !Array.isArray(n) ? n : {});

/** Forget a checkout that will never complete (expired, cancelled) so the pending plan clears. */
export async function clearPendingCheckout(workspaceId: string, ref: string) {
  await db.update(subscriptions).set({ pendingPlan: null, pendingRef: null, updatedAt: new Date() }).where(and(eq(subscriptions.workspaceId, workspaceId), eq(subscriptions.pendingRef, ref)));
}

/** Apply a Stripe subscription's latest paid invoice: the first payment or a renewal. */
export async function applyStripeSubscription(workspaceId: string, sub: StripeSubscription, fallbackMeta: Record<string, string> = {}): Promise<Confirmation> {
  const meta = { ...fallbackMeta, ...(sub.metadata ?? {}) };
  const plan = asPlan(meta.plan);
  if (meta.workspaceId !== workspaceId || !plan) throw badRequest("This Stripe subscription doesn't belong to this workspace");
  const inv = sub.latest_invoice && typeof sub.latest_invoice === "object" ? sub.latest_invoice : null;
  if (inv?.status === "paid") {
    const period = inv.lines?.data?.[0]?.period;
    const item = sub.items?.data?.[0];
    const credit = Number(meta.credit) > 0 ? { amount: Number(meta.credit), from: meta.from ?? "" } : undefined;
    await activatePeriod(workspaceId, { plan, interval: asInterval(meta.interval), provider: "stripe", providerRef: sub.id, paymentRef: inv.id, credit, start: fromUnix(period?.start ?? item?.current_period_start ?? sub.current_period_start), end: fromUnix(period?.end ?? item?.current_period_end ?? sub.current_period_end) });
    return { status: "paid", plan };
  }
  if (sub.status === "canceled" || sub.status === "incomplete_expired") return { status: "failed", plan };
  return { status: "pending", plan };
}

/**
 * Confirm a Razorpay subscription for this workspace. With `paymentId` (Checkout handler, after
 * its signature checked out) that payment starts the period; otherwise every paid invoice of the
 * subscription is applied in order, which also picks up renewals.
 */
export async function confirmRazorpaySubscription(workspaceId: string, subscriptionId: string, paymentId?: string): Promise<Confirmation> {
  const sub = await provider<RzpSubscription>(`https://api.razorpay.com/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, { method: "GET", auth: rzpAuth() });
  const notes = notesOf(sub.notes);
  const plan = asPlan(notes.plan);
  if (notes.workspaceId !== workspaceId || !plan) throw badRequest("This Razorpay subscription doesn't belong to this workspace");
  const interval = asInterval(notes.interval);
  let applied = false;
  if (paymentId) {
    const pay = await provider<RzpPayment>(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`, { method: "GET", auth: rzpAuth() });
    if (pay.status === "captured") {
      await activatePeriod(workspaceId, { plan, interval, provider: "razorpay", providerRef: sub.id, paymentRef: pay.id, start: fromUnix(sub.current_start), end: fromUnix(sub.current_end) });
      applied = true;
    }
  } else {
    const { items = [] } = await provider<{ items?: RzpInvoice[] }>(`https://api.razorpay.com/v1/invoices?subscription_id=${encodeURIComponent(sub.id)}&count=25`, { method: "GET", auth: rzpAuth() });
    const paid = items.filter((i) => i.status === "paid" && i.payment_id).sort((a, b) => (a.billing_start ?? 0) - (b.billing_start ?? 0));
    for (const i of paid) await activatePeriod(workspaceId, { plan, interval, provider: "razorpay", providerRef: sub.id, paymentRef: i.payment_id!, start: fromUnix(i.billing_start), end: fromUnix(i.billing_end) });
    applied = paid.length > 0;
  }
  if (applied) return { status: "paid", plan };
  if (["cancelled", "completed", "expired"].includes(sub.status)) {
    await clearPendingCheckout(workspaceId, `razorpay:${sub.id}`);
    return { status: "failed", plan };
  }
  return { status: "pending", plan };
}

type RzpOrder = { id: string; amount: number; currency: string; status: string; notes?: Record<string, string> | []; created_at?: number };
type RzpOrderPayment = { id: string; order_id?: string | null; status: string; amount: number; currency: string };
const PENDING_ORDER_MS = 48 * 3600_000;

/**
 * Confirm a prepaid plan payment (a Razorpay order for one month or year) with Razorpay: the order
 * must be this workspace's plan order, and the payment must belong to it and match its amount. An
 * authorized payment is captured here. Renewing the same plan early adds the new period after the
 * current one.
 */
export async function confirmRazorpayPlanOrder(workspaceId: string, orderId: string, paymentId?: string): Promise<Confirmation> {
  const order = await provider<RzpOrder>(`https://api.razorpay.com/v1/orders/${encodeURIComponent(orderId)}`, { method: "GET", auth: rzpAuth() });
  const notes = notesOf(order.notes);
  const plan = asPlan(notes.plan);
  if (notes.workspaceId !== workspaceId || notes.kind !== "plan" || !plan) throw badRequest("This Razorpay payment doesn't belong to this workspace");
  const interval = asInterval(notes.interval);
  const list = paymentId
    ? [await provider<RzpOrderPayment>(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`, { method: "GET", auth: rzpAuth() })]
    : ((await provider<{ items?: RzpOrderPayment[] }>(`https://api.razorpay.com/v1/orders/${encodeURIComponent(order.id)}/payments`, { method: "GET", auth: rzpAuth() })).items ?? []);
  for (const pay of list) {
    if (pay.order_id !== order.id || pay.amount !== order.amount || pay.currency?.toUpperCase() !== order.currency.toUpperCase()) continue;
    let status = pay.status;
    if (status === "authorized") {
      status = await provider<RzpOrderPayment>(`https://api.razorpay.com/v1/payments/${encodeURIComponent(pay.id)}/capture`, { auth: rzpAuth(), json: { amount: pay.amount, currency: pay.currency } })
        .then((r) => r.status)
        // Captured meanwhile (auto-capture, or another confirmation): read it again.
        .catch(async () => (await provider<RzpOrderPayment>(`https://api.razorpay.com/v1/payments/${encodeURIComponent(pay.id)}`, { method: "GET", auth: rzpAuth() })).status);
    }
    if (status !== "captured") continue;
    const cur = await getSubscription(workspaceId);
    const now = new Date();
    const extend = cur.plan === plan && cur.interval === interval && cur.status === "active" && cur.provider === "razorpay" && !cur.providerRef && cur.currentPeriodEnd > now;
    const credit = Number(notes.credit) > 0 ? { amount: Number(notes.credit), from: notes.from ?? "" } : undefined;
    await activatePeriod(workspaceId, { plan, interval, provider: "razorpay", providerRef: null, paymentRef: pay.id, start: extend ? cur.currentPeriodEnd : now, credit });
    return { status: "paid", plan };
  }
  if (order.created_at && Date.now() - order.created_at * 1000 > PENDING_ORDER_MS) {
    await clearPendingCheckout(workspaceId, `razorpay_order:${order.id}`);
    return { status: "failed", plan };
  }
  return { status: "pending", plan };
}

/** Bring an active paid subscription up to date with the provider: renewals, failures, cancellations. */
export async function syncProviderSubscription(s: Sub) {
  if (!s.providerRef) return;
  if (s.provider === "stripe" && config.STRIPE_SECRET_KEY) {
    const sub = await provider<StripeSubscription>(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(s.providerRef)}?expand[]=latest_invoice`, { method: "GET", auth: stripeAuth() });
    if (sub.status === "canceled" || sub.status === "incomplete_expired") return downgradeToStarter(s.workspaceId, "subscription ended");
    const r = await applyStripeSubscription(s.workspaceId, sub);
    if (r.status !== "paid" && (sub.status === "past_due" || sub.status === "unpaid")) await markPastDue("stripe", sub.id);
  } else if (s.provider === "razorpay" && config.RAZORPAY_KEY_ID && config.RAZORPAY_KEY_SECRET) {
    const r = await confirmRazorpaySubscription(s.workspaceId, s.providerRef);
    const sub = await provider<RzpSubscription>(`https://api.razorpay.com/v1/subscriptions/${encodeURIComponent(s.providerRef)}`, { method: "GET", auth: rzpAuth() });
    if (["cancelled", "completed", "expired"].includes(sub.status)) return downgradeToStarter(s.workspaceId, "subscription ended");
    if (r.status !== "paid" && (sub.status === "halted" || sub.status === "pending")) await markPastDue("razorpay", sub.id);
  }
}

// ─── Daily cycle ───────────────────────────────────────────────────────────────

const GRACE_DAYS = 7;

/** Trials ending, cancellations taking effect, free / manual renewals, unpaid subscriptions. */
export async function billingCycle(now = new Date()) {
  const due = await db.select().from(subscriptions).where(lt(subscriptions.currentPeriodEnd, now));
  for (const s of due) {
    if (s.scheduledPlan && s.status !== "trialing" && !s.cancelAtPeriodEnd) {
      await applyScheduledChange(s, now);
      continue;
    }
    if (!s.cancelAtPeriodEnd && s.status !== "trialing" && (s.provider === "stripe" || s.provider === "razorpay") && s.providerRef) {
      await syncProviderSubscription(s).catch(() => {});
      const [fresh] = await db.select().from(subscriptions).where(eq(subscriptions.workspaceId, s.workspaceId));
      if (!fresh || fresh.provider !== s.provider || fresh.currentPeriodEnd > now) continue;
    }
    if (s.status === "trialing") await downgradeToStarter(s.workspaceId, "trial ended");
    else if (s.cancelAtPeriodEnd) await downgradeToStarter(s.workspaceId, "subscription cancelled");
    else if (s.provider === "free") {
      const end = addPeriod(s.currentPeriodEnd, "month");
      await db.update(subscriptions).set({ currentPeriodStart: s.currentPeriodEnd, currentPeriodEnd: end, updatedAt: now }).where(eq(subscriptions.workspaceId, s.workspaceId));
      // Starter's monthly credits refresh; they don't pile up month after month.
      await expirePlanCredits(s.workspaceId, "period ended");
      await grant(s.workspaceId, planById.starter.credits, "plan_grant", { plan: "starter", period: s.currentPeriodEnd.toISOString() });
      await setWorkspacePlan(s.workspaceId, "starter", end);
    } else if (s.provider === "manual") {
      await activatePeriod(s.workspaceId, { plan: s.plan as PlanId, interval: s.interval, provider: "manual", start: s.currentPeriodEnd, invoiceStatus: "due" });
    } else if (now.getTime() - s.currentPeriodEnd.getTime() > GRACE_DAYS * 86400_000) {
      await downgradeToStarter(s.workspaceId, "payment not received");
    } else if (s.status !== "past_due") {
      await db.update(subscriptions).set({ status: "past_due", updatedAt: now }).where(eq(subscriptions.workspaceId, s.workspaceId));
      if (!s.providerRef) await notify({ workspaceId: s.workspaceId, appId: "anvita", title: `Your Medha ${planById[s.plan as PlanId]?.name ?? s.plan} plan has ended — renew within ${GRACE_DAYS} days to keep it`, meta: "Billing", href: "/settings/billing", minRole: "admin" });
    }
  }
  // Prepaid plans (paid one period at a time): remind before the period ends.
  const prepaid = await db.select().from(subscriptions).where(and(eq(subscriptions.status, "active"), inArray(subscriptions.provider, ["razorpay", "stripe"]), isNull(subscriptions.providerRef), eq(subscriptions.cancelAtPeriodEnd, false)));
  for (const s of prepaid) {
    const days = Math.ceil((s.currentPeriodEnd.getTime() - now.getTime()) / 86400_000);
    if (days === 7 || days === 1) await notify({ workspaceId: s.workspaceId, appId: "anvita", title: `Your Medha ${planById[s.plan as PlanId]?.name ?? s.plan} plan ends in ${days} day${days === 1 ? "" : "s"} — renew to keep it`, meta: "Billing", href: "/settings/billing", minRole: "admin" });
  }
  // Trials: remind three days before the end.
  const soon = await db.select().from(subscriptions).where(and(eq(subscriptions.status, "trialing"), inArray(subscriptions.provider, ["free"])));
  for (const s of soon) {
    const days = Math.ceil((s.currentPeriodEnd.getTime() - now.getTime()) / 86400_000);
    if (days === 3) await notify({ workspaceId: s.workspaceId, appId: "anvita", title: "Your Business trial ends in 3 days — choose a plan to keep SSO, unlimited Workers and more", meta: "Billing", href: "/settings/billing", minRole: "admin" });
  }
}
