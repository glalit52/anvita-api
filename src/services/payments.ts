import { issueInvoice } from "./invoices.js";
import { and, eq, ne } from "drizzle-orm";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { payments } from "../db/schema.js";
import { hmacSha256, safeEqual } from "../lib/crypto.js";
import { badRequest } from "../lib/errors.js";
import { newId } from "../lib/ids.js";
import { audit } from "./audit.js";
import { getBalance, grant } from "./credits.js";
import { publish } from "./events.js";

export const providers = () => ({ razorpay: !!(config.RAZORPAY_KEY_ID && config.RAZORPAY_KEY_SECRET), stripe: !!config.STRIPE_SECRET_KEY });

/** Volume discount: 10% off from 1 lakh credits, 20% off from 2.5 lakh. */
export const discountFor = (credits: number) => (credits >= 250_000 ? 0.2 : credits >= 100_000 ? 0.1 : 0);
/** Price before tax, in the currency's major unit. */
export const basePrice = (credits: number) => Math.round((credits / 1000) * config.CREDITS_PRICE_PER_1000 * (1 - discountFor(credits)));
/** Amount charged (incl. tax) in the minor unit. */
export const priceFor = (credits: number) => Math.round(basePrice(credits) * (1 + config.BILLING_TAX_RATE) * 100);
export const PACKS = [50_000, 100_000, 250_000];

async function providerFetch<T>(url: string, init: { auth: string; form?: Record<string, string>; json?: unknown }): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: init.auth, ...(init.form ? { "Content-Type": "application/x-www-form-urlencoded" } : { "Content-Type": "application/json" }) },
    body: init.form ? new URLSearchParams(init.form).toString() : JSON.stringify(init.json),
    signal: AbortSignal.timeout(20_000),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: { message?: string; description?: string } };
  if (!res.ok) throw badRequest(`Payment provider error: ${data.error?.description ?? data.error?.message ?? res.status}`);
  return data;
}

export async function createCheckout(input: { workspaceId: string; userId: string | null; credits: number; provider?: "razorpay" | "stripe" }) {
  const avail = providers();
  const provider = input.provider ?? (avail.razorpay ? "razorpay" : avail.stripe ? "stripe" : null);
  if (!provider || !avail[provider]) throw badRequest("No payment provider is configured on the server");
  const id = newId("pay");
  const amount = priceFor(input.credits);
  const currency = config.BILLING_CURRENCY.toUpperCase();

  if (provider === "razorpay") {
    const order = await providerFetch<{ id: string }>("https://api.razorpay.com/v1/orders", {
      auth: `Basic ${Buffer.from(`${config.RAZORPAY_KEY_ID}:${config.RAZORPAY_KEY_SECRET}`).toString("base64")}`,
      json: { amount, currency, receipt: id, notes: { workspaceId: input.workspaceId, credits: String(input.credits) } },
    });
    await db.insert(payments).values({ id, workspaceId: input.workspaceId, provider, providerRef: order.id, credits: input.credits, amount, currency, createdBy: input.userId });
    return { provider, paymentId: id, orderId: order.id, keyId: config.RAZORPAY_KEY_ID, amount, currency, credits: input.credits };
  }

  const session = await providerFetch<{ id: string; url: string }>("https://api.stripe.com/v1/checkout/sessions", {
    auth: `Bearer ${config.STRIPE_SECRET_KEY}`,
    form: {
      mode: "payment",
      success_url: `${config.WEB_URL}/settings/billing?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${config.WEB_URL}/settings/billing?checkout=cancelled`,
      client_reference_id: id,
      "metadata[paymentId]": id,
      "line_items[0][quantity]": "1",
      "line_items[0][price_data][currency]": currency.toLowerCase(),
      "line_items[0][price_data][unit_amount]": String(amount),
      "line_items[0][price_data][product_data][name]": `${input.credits.toLocaleString("en-IN")} Medha credits`,
    },
  });
  await db.insert(payments).values({ id, workspaceId: input.workspaceId, provider, providerRef: session.id, credits: input.credits, amount, currency, createdBy: input.userId });
  return { provider, paymentId: id, sessionId: session.id, url: session.url, amount, currency, credits: input.credits };
}

/** Mark paid and grant credits exactly once, however many confirmations arrive. */
export async function markPaid(provider: "razorpay" | "stripe", providerRef: string, meta: Record<string, unknown> = {}) {
  const [p] = await db.update(payments).set({ status: "paid", paidAt: new Date() }).where(and(eq(payments.provider, provider), eq(payments.providerRef, providerRef), ne(payments.status, "paid"))).returning();
  if (!p) return null;
  await grant(p.workspaceId, p.credits, "topup", { paymentId: p.id, provider, ...meta });
  await issueInvoice({ workspaceId: p.workspaceId, kind: "credits", description: `${p.credits.toLocaleString("en-IN")} Medha credits`, subtotal: basePrice(p.credits), status: "paid", providerRef: `${provider}:${providerRef}` });
  await audit({ workspaceId: p.workspaceId, actor: "System", actorType: "system", action: "billing.topup", target: `${p.credits.toLocaleString("en-IN")} credits via ${provider}`, payload: { paymentId: p.id } });
  await publish({ workspaceId: p.workspaceId, type: "billing.updated", data: await getBalance(p.workspaceId) });
  return p;
}

/** Razorpay Checkout handler signature: hmac(key_secret, "<order_id>|<payment_id>"). */
export const verifyRazorpayPayment = (orderId: string, paymentId: string, signature: string) => !!config.RAZORPAY_KEY_SECRET && safeEqual(signature, hmacSha256(config.RAZORPAY_KEY_SECRET, `${orderId}|${paymentId}`));
/** Razorpay webhook: hmac(webhook_secret, raw body). */
export const verifyRazorpayWebhook = (raw: string, signature: string | undefined) => !!config.RAZORPAY_WEBHOOK_SECRET && !!signature && safeEqual(signature, hmacSha256(config.RAZORPAY_WEBHOOK_SECRET, raw));
/** Stripe webhook: `t=<ts>,v1=<hmac(secret, "<ts>.<raw>")>`, 5-minute tolerance. */
export function verifyStripeWebhook(raw: string, header: string | undefined) {
  if (!config.STRIPE_WEBHOOK_SECRET || !header) return false;
  const t = /t=(\d+)/.exec(header)?.[1];
  const sigs = [...header.matchAll(/v1=([0-9a-f]+)/g)].map((m) => m[1]);
  if (!t || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const expected = hmacSha256(config.STRIPE_WEBHOOK_SECRET, `${t}.${raw}`);
  return sigs.some((s) => safeEqual(s, expected));
}

// ─── Confirming with the provider (works without webhooks) ─────────────────────

export type Payment = typeof payments.$inferSelect;
export type PaymentStatus = "paid" | "pending" | "failed";
type RzpPayment = { id: string; order_id?: string | null; status: string; amount: number; currency: string };
export type StripeCheckoutSession = { id: string; mode: "payment" | "subscription" | "setup"; status: "open" | "complete" | "expired" | null; payment_status: "paid" | "unpaid" | "no_payment_required"; amount_total: number | null; currency: string | null; metadata?: Record<string, string>; subscription?: unknown };

async function providerGet<T>(url: string, auth: string): Promise<T> {
  const res = await fetch(url, { headers: { Authorization: auth }, signal: AbortSignal.timeout(20_000) });
  const data = (await res.json().catch(() => ({}))) as T & { error?: { message?: string; description?: string } };
  if (!res.ok) throw badRequest(`Payment provider error: ${data.error?.description ?? data.error?.message ?? res.status}`);
  return data;
}
const rzpAuth = () => `Basic ${Buffer.from(`${config.RAZORPAY_KEY_ID}:${config.RAZORPAY_KEY_SECRET}`).toString("base64")}`;
export const stripeGet = <T>(path: string) => providerGet<T>(`https://api.stripe.com/v1${path}`, `Bearer ${config.STRIPE_SECRET_KEY}`);

/**
 * Confirm a Razorpay credit order with Razorpay itself: the payment must belong to the order and
 * match its amount and currency. An authorized payment is captured here, so the dashboard's
 * auto-capture setting doesn't matter. Without `paymentId`, every payment of the order is checked.
 */
export async function confirmRazorpayOrder(p: Payment, paymentId?: string): Promise<PaymentStatus> {
  if (p.status === "paid") return "paid";
  if (!p.providerRef || !providers().razorpay) return "pending";
  const list = paymentId
    ? [await providerGet<RzpPayment>(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`, rzpAuth())]
    : ((await providerGet<{ items?: RzpPayment[] }>(`https://api.razorpay.com/v1/orders/${encodeURIComponent(p.providerRef)}/payments`, rzpAuth())).items ?? []);
  for (const pay of list) {
    if (pay.order_id !== p.providerRef || pay.amount !== p.amount || pay.currency?.toUpperCase() !== p.currency.toUpperCase()) continue;
    let status = pay.status;
    if (status === "authorized") {
      status = await providerFetch<RzpPayment>(`https://api.razorpay.com/v1/payments/${encodeURIComponent(pay.id)}/capture`, { auth: rzpAuth(), json: { amount: pay.amount, currency: pay.currency } })
        .then((r) => r.status)
        // Captured meanwhile (auto-capture, or another confirmation): read it again.
        .catch(async () => (await providerGet<RzpPayment>(`https://api.razorpay.com/v1/payments/${encodeURIComponent(pay.id)}`, rzpAuth())).status);
    }
    if (status === "captured") {
      await markPaid("razorpay", p.providerRef, { razorpayPaymentId: pay.id });
      return "paid";
    }
  }
  return "pending";
}

/** Confirm a Stripe Checkout session for a credit purchase: paid, for exactly this payment and amount. */
export async function confirmStripeCreditSession(p: Payment, session: StripeCheckoutSession): Promise<PaymentStatus> {
  if (p.status === "paid") return "paid";
  if (session.id !== p.providerRef || (session.metadata?.paymentId && session.metadata.paymentId !== p.id)) throw badRequest("This checkout doesn't match the payment");
  if (session.payment_status === "paid" && session.amount_total === p.amount && session.currency?.toUpperCase() === p.currency.toUpperCase()) {
    await markPaid("stripe", session.id);
    return "paid";
  }
  if (session.status === "expired") {
    await db.update(payments).set({ status: "failed" }).where(and(eq(payments.id, p.id), ne(payments.status, "paid")));
    return "failed";
  }
  return "pending";
}
