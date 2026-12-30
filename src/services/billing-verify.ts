import { and, eq, gt, isNotNull } from "drizzle-orm";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { payments, subscriptions } from "../db/schema.js";
import { hmacSha256, safeEqual } from "../lib/crypto.js";
import { badRequest, notFound } from "../lib/errors.js";
import { confirmRazorpayOrder, confirmStripeCreditSession, providers, stripeGet, verifyRazorpayPayment, type PaymentStatus, type StripeCheckoutSession } from "./payments.js";
import { applyStripeSubscription, clearPendingCheckout, confirmRazorpayPlanOrder, confirmRazorpaySubscription, getSubscription, type StripeSubscription } from "./subscriptions.js";

/**
 * Payment confirmation that doesn't depend on provider webhooks. The browser reports a finished
 * checkout (Razorpay handler, Stripe success redirect), the server asks the provider whether it
 * was really paid, and a reconciliation pass picks up anything the browser never reported (tab
 * closed, slow payment methods). Webhooks, when configured, confirm the same payments; whichever
 * arrives first applies it and the rest are no-ops.
 */

export type VerifyResult = { kind: "credits" | "subscription"; status: PaymentStatus; credits?: number; plan?: string };

/** How long an unfinished checkout keeps being checked with the provider. */
const PENDING_WINDOW_MS = 48 * 3600_000;

/** Razorpay subscription Checkout handler signature: hmac(key_secret, "<payment_id>|<subscription_id>"). */
export const verifyRazorpaySubscriptionSignature = (subscriptionId: string, paymentId: string, signature: string) =>
  !!config.RAZORPAY_KEY_SECRET && safeEqual(signature, hmacSha256(config.RAZORPAY_KEY_SECRET, `${paymentId}|${subscriptionId}`));

async function creditPayment(workspaceId: string, provider: "razorpay" | "stripe", providerRef: string) {
  const [p] = await db.select().from(payments).where(and(eq(payments.provider, provider), eq(payments.providerRef, providerRef), eq(payments.workspaceId, workspaceId)));
  if (!p) throw notFound("Payment");
  return p;
}

/** Razorpay Checkout returned for a credit order. */
export async function verifyRazorpayCredits(workspaceId: string, b: { orderId: string; paymentId: string; signature: string }): Promise<VerifyResult> {
  if (!verifyRazorpayPayment(b.orderId, b.paymentId, b.signature)) throw badRequest("Payment signature didn't verify");
  const p = await creditPayment(workspaceId, "razorpay", b.orderId);
  return { kind: "credits", status: await confirmRazorpayOrder(p, b.paymentId), credits: p.credits };
}

/** Razorpay Checkout returned for a subscription. */
export async function verifyRazorpaySubscription(workspaceId: string, b: { subscriptionId: string; paymentId: string; signature: string }): Promise<VerifyResult> {
  if (!providers().razorpay) throw badRequest("Razorpay isn't configured on this server");
  if (!verifyRazorpaySubscriptionSignature(b.subscriptionId, b.paymentId, b.signature)) throw badRequest("Payment signature didn't verify");
  const r = await confirmRazorpaySubscription(workspaceId, b.subscriptionId, b.paymentId);
  return { kind: "subscription", status: r.status, plan: r.plan };
}

/** Razorpay Checkout returned for a prepaid plan (one month or year paid up front). */
export async function verifyRazorpayPlan(workspaceId: string, b: { orderId: string; paymentId: string; signature: string }): Promise<VerifyResult> {
  if (!providers().razorpay) throw badRequest("Razorpay isn't configured on this server");
  if (!verifyRazorpayPayment(b.orderId, b.paymentId, b.signature)) throw badRequest("Payment signature didn't verify");
  const r = await confirmRazorpayPlanOrder(workspaceId, b.orderId, b.paymentId);
  return { kind: "subscription", status: r.status, plan: r.plan };
}

const stripeSession = (id: string) => stripeGet<StripeCheckoutSession>(`/checkout/sessions/${encodeURIComponent(id)}?expand[]=subscription.latest_invoice`);

async function confirmStripeSession(workspaceId: string, session: StripeCheckoutSession): Promise<VerifyResult> {
  if (session.mode === "payment") {
    const p = await creditPayment(workspaceId, "stripe", session.id);
    return { kind: "credits", status: await confirmStripeCreditSession(p, session), credits: p.credits };
  }
  if (session.mode !== "subscription" || session.metadata?.workspaceId !== workspaceId) throw notFound("Checkout");
  if (session.status === "expired") {
    await clearPendingCheckout(workspaceId, `stripe:${session.id}`);
    return { kind: "subscription", status: "failed", plan: session.metadata.plan };
  }
  const sub = session.subscription && typeof session.subscription === "object" ? (session.subscription as StripeSubscription) : null;
  if (!sub) return { kind: "subscription", status: "pending", plan: session.metadata.plan };
  const r = await applyStripeSubscription(workspaceId, sub, session.metadata);
  return { kind: "subscription", status: r.status, plan: r.plan };
}

/** Stripe Checkout redirected back with `session_id` (credit pack or subscription). */
export async function verifyStripeCheckout(workspaceId: string, sessionId: string): Promise<VerifyResult> {
  if (!providers().stripe) throw badRequest("Stripe isn't configured on this server");
  if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) throw badRequest("That isn't a Stripe Checkout session");
  return confirmStripeSession(workspaceId, await stripeSession(sessionId));
}

/** Check one workspace's unfinished checkouts with the providers. Returns how many completed. */
export async function reconcileWorkspace(workspaceId: string): Promise<number> {
  const since = new Date(Date.now() - PENDING_WINDOW_MS);
  const open = await db.select().from(payments).where(and(eq(payments.workspaceId, workspaceId), eq(payments.status, "created"), gt(payments.createdAt, since)));
  let done = 0;
  for (const p of open) {
    const status = await confirmPayment(p).catch(() => "pending" as const);
    if (status === "paid") done++;
  }
  const s = await getSubscription(workspaceId);
  if (s.pendingRef && s.updatedAt > since) {
    const r = await confirmPendingCheckout(workspaceId, s.pendingRef).catch(() => null);
    if (r?.status === "paid") done++;
  }
  return done;
}

async function confirmPayment(p: typeof payments.$inferSelect): Promise<PaymentStatus> {
  if (!p.providerRef) return "pending";
  if (p.provider === "razorpay") return providers().razorpay ? confirmRazorpayOrder(p) : "pending";
  return providers().stripe ? confirmStripeCreditSession(p, await stripeSession(p.providerRef)) : "pending";
}

async function confirmPendingCheckout(workspaceId: string, ref: string) {
  const [provider, id] = ref.split(/:(.*)/s);
  if (provider === "stripe" && providers().stripe) return confirmStripeSession(workspaceId, await stripeSession(id));
  if (provider === "razorpay" && providers().razorpay) return confirmRazorpaySubscription(workspaceId, id);
  if (provider === "razorpay_order" && providers().razorpay) return confirmRazorpayPlanOrder(workspaceId, id);
  return null;
}

/** Background pass over every workspace with an unfinished checkout. */
export async function reconcileAll(log?: { warn: (o: object, m: string) => void }) {
  const since = new Date(Date.now() - PENDING_WINDOW_MS);
  const ids = new Set<string>();
  for (const r of await db.selectDistinct({ id: payments.workspaceId }).from(payments).where(and(eq(payments.status, "created"), gt(payments.createdAt, since)))) ids.add(r.id);
  for (const r of await db.select({ id: subscriptions.workspaceId }).from(subscriptions).where(and(isNotNull(subscriptions.pendingRef), gt(subscriptions.updatedAt, since)))) ids.add(r.id);
  let done = 0;
  for (const id of ids) done += await reconcileWorkspace(id).catch((err) => (log?.warn({ err, workspaceId: id }, "payment reconciliation failed"), 0));
  return done;
}
