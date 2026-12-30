import { MockAgent, getGlobalDispatcher, setGlobalDispatcher, type Dispatcher } from "undici";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { subscriptions } from "../src/db/schema.js";
import { hmacSha256 } from "../src/lib/crypto.js";
import { reconcileAll } from "../src/services/billing-verify.js";
import { priceFor } from "../src/services/payments.js";
import { planById } from "../src/services/plans.js";
import { billingCycle } from "../src/services/subscriptions.js";
import { client, setup, signup, type Ctx } from "./helpers.js";

let ctx: Ctx;
let mock: MockAgent;
let original: Dispatcher;
const json = { headers: { "content-type": "application/json" } };

beforeAll(async () => {
  ctx = await setup();
  original = getGlobalDispatcher();
});
afterAll(async () => {
  setGlobalDispatcher(original);
  await ctx.app.close();
});
beforeEach(() => {
  mock = new MockAgent();
  mock.disableNetConnect();
  setGlobalDispatcher(mock);
});

const rzp = () => mock.get("https://api.razorpay.com");
const stripe = () => mock.get("https://api.stripe.com");
const starts = (prefix: string) => (path: string) => path.startsWith(prefix);
const signed = (url: string, body: object, headers: (raw: string) => Record<string, string>) => {
  const raw = JSON.stringify(body);
  return ctx.app.inject({ method: "POST", url, payload: raw, headers: { "content-type": "application/json", ...headers(raw) } });
};
const rzpSig = (raw: string) => ({ "x-razorpay-signature": hmacSha256("rzp_whsec", raw) });
const stripeSig = (raw: string) => {
  const t = Math.floor(Date.now() / 1000);
  return { "stripe-signature": `t=${t},v1=${hmacSha256("whsec_stripe", `${t}.${raw}`)}` };
};
const credits = async (api: ReturnType<typeof client>) => (await api.get("/v1/billing")).body.creditsTotal as number;

describe("payment verification without webhooks", () => {
  it("Razorpay credits: confirms the payment with Razorpay, captures it if needed and grants once", async () => {
    rzp().intercept({ path: "/v1/orders", method: "POST" }).reply(200, { id: "order_v1" }, json);
    const s = await signup(ctx.app);
    const api = client(ctx.app, s);
    const amount = priceFor(50_000);
    await api.post("/v1/billing/checkout", { credits: 50_000, provider: "razorpay" });
    const before = await credits(api);

    expect((await api.post("/v1/billing/razorpay/verify", { orderId: "order_v1", paymentId: "pay_v1", signature: "forged" })).status).toBe(400);
    const signature = hmacSha256("rzp_secret", "order_v1|pay_v1");
    // A payment for a different amount doesn't settle the order.
    rzp().intercept({ path: "/v1/payments/pay_v1", method: "GET" }).reply(200, { id: "pay_v1", order_id: "order_v1", status: "captured", amount: 100, currency: "INR" }, json);
    expect((await api.post("/v1/billing/razorpay/verify", { orderId: "order_v1", paymentId: "pay_v1", signature })).body.status).toBe("pending");
    expect(await credits(api)).toBe(before);

    // Authorized but not captured (auto-capture off in the dashboard): Medha captures it.
    let capture: unknown;
    rzp().intercept({ path: "/v1/payments/pay_v1", method: "GET" }).reply(200, { id: "pay_v1", order_id: "order_v1", status: "authorized", amount, currency: "INR" }, json);
    rzp().intercept({ path: "/v1/payments/pay_v1/capture", method: "POST" }).reply((o) => ((capture = JSON.parse(String(o.body))), { statusCode: 200, data: { id: "pay_v1", status: "captured", amount, currency: "INR" }, responseOptions: json }));
    const r = (await api.post("/v1/billing/razorpay/verify", { orderId: "order_v1", paymentId: "pay_v1", signature })).body;
    expect(capture).toEqual({ amount, currency: "INR" });
    expect(r).toMatchObject({ kind: "credits", status: "paid", credits: 50_000 });
    expect(r.balance.creditsTotal).toBe(before + 50_000);

    // A second confirmation and the webhook change nothing.
    expect((await api.post("/v1/billing/razorpay/verify", { orderId: "order_v1", paymentId: "pay_v1", signature })).body.status).toBe("paid");
    expect((await signed("/v1/hooks/razorpay", { event: "order.paid", payload: { order: { entity: { id: "order_v1" } }, payment: { entity: { id: "pay_v1" } } } }, rzpSig)).statusCode).toBe(200);
    expect(await credits(api)).toBe(before + 50_000);
    expect((await api.get("/v1/billing/invoices")).body.data).toHaveLength(1);
  });

  it("Stripe credits: the session from the success redirect is checked with Stripe", async () => {
    let form = "";
    stripe().intercept({ path: "/v1/checkout/sessions", method: "POST" }).reply((o) => ((form = decodeURIComponent(String(o.body))), { statusCode: 200, data: { id: "cs_pay_v", url: "https://checkout.stripe.com/c/cs_pay_v" }, responseOptions: json }));
    const s = await signup(ctx.app);
    const api = client(ctx.app, s);
    const c = (await api.post("/v1/billing/checkout", { credits: 100_000, provider: "stripe" })).body;
    expect(c).toMatchObject({ provider: "stripe", sessionId: "cs_pay_v" });
    expect(form).toContain("success_url=http://web.test/settings/billing?checkout=success&session_id={CHECKOUT_SESSION_ID}");
    const amount = priceFor(100_000);
    const session = (payment_status: string) => ({ id: "cs_pay_v", mode: "payment", status: "complete", payment_status, amount_total: amount, currency: "inr", metadata: { paymentId: c.paymentId } });
    const before = await credits(api);

    expect((await api.post("/v1/billing/stripe/verify", { sessionId: "not-a-session" })).status).toBe(400);
    stripe().intercept({ path: starts("/v1/checkout/sessions/cs_pay_v"), method: "GET" }).reply(200, session("unpaid"), json);
    expect((await api.post("/v1/billing/stripe/verify", { sessionId: "cs_pay_v" })).body.status).toBe("pending");

    // Another workspace can't claim the session.
    stripe().intercept({ path: starts("/v1/checkout/sessions/cs_pay_v"), method: "GET" }).reply(200, session("paid"), json);
    expect((await client(ctx.app, await signup(ctx.app)).post("/v1/billing/stripe/verify", { sessionId: "cs_pay_v" })).status).toBe(404);

    stripe().intercept({ path: starts("/v1/checkout/sessions/cs_pay_v"), method: "GET" }).reply(200, session("paid"), json);
    const r = (await api.post("/v1/billing/stripe/verify", { sessionId: "cs_pay_v" })).body;
    expect(r).toMatchObject({ kind: "credits", status: "paid", credits: 100_000 });
    expect(r.balance.creditsTotal).toBe(before + 100_000);
    expect((await signed("/v1/hooks/stripe", { type: "checkout.session.completed", data: { object: { id: "cs_pay_v", payment_status: "paid", mode: "payment" } } }, stripeSig)).statusCode).toBe(200);
    expect(await credits(api)).toBe(before + 100_000);
  });

  it("Stripe subscription: activates from the checkout session and renews in the billing cycle", async () => {
    stripe().intercept({ path: "/v1/checkout/sessions", method: "POST" }).reply(200, { id: "cs_sub_v", url: "https://checkout.stripe.com/c/cs_sub_v" }, json);
    const s = await signup(ctx.app);
    const api = client(ctx.app, s);
    expect((await api.post("/v1/billing/subscribe", { plan: "growth", interval: "month", provider: "stripe" })).body).toMatchObject({ mode: "checkout", sessionId: "cs_sub_v" });
    const meta = { workspaceId: s.workspaceId, plan: "growth", interval: "month" };
    const sub = (invoice: object) => ({ id: "sub_v", status: "active", metadata: meta, latest_invoice: invoice });
    const p1 = { start: Math.floor(Date.now() / 1000), end: Math.floor(Date.now() / 1000) + 30 * 86400 };
    const before = await credits(api);

    stripe().intercept({ path: starts("/v1/checkout/sessions/cs_sub_v"), method: "GET" }).reply(200, { id: "cs_sub_v", mode: "subscription", status: "complete", payment_status: "paid", metadata: meta, subscription: sub({ id: "in_v1", status: "paid", lines: { data: [{ period: p1 }] } }) }, json);
    const r = (await api.post("/v1/billing/stripe/verify", { sessionId: "cs_sub_v" })).body;
    expect(r).toMatchObject({ kind: "subscription", status: "paid", plan: "growth" });
    expect(r.subscription).toMatchObject({ plan: "growth", status: "active", provider: "stripe", pendingPlan: null });
    expect(r.balance.creditsTotal).toBe(before + planById.growth.credits);

    // The same invoice through the webhook is a no-op.
    const hook = { type: "invoice.paid", data: { object: { id: "in_v1", subscription: "sub_v", subscription_details: { metadata: meta }, lines: { data: [{ period: p1 }] } } } };
    expect((await signed("/v1/hooks/stripe", hook, stripeSig)).statusCode).toBe(200);
    expect(await credits(api)).toBe(before + planById.growth.credits);
    expect((await api.get("/v1/billing/invoices")).body.data).toHaveLength(1);

    // The period ends and no webhook arrives: the billing cycle asks Stripe and finds the renewal.
    await db.update(subscriptions).set({ currentPeriodEnd: new Date(Date.now() - 60_000) }).where(eq(subscriptions.workspaceId, s.workspaceId));
    const p2 = { start: p1.end, end: p1.end + 30 * 86400 };
    stripe().intercept({ path: starts("/v1/subscriptions/sub_v"), method: "GET" }).reply(200, sub({ id: "in_v2", status: "paid", lines: { data: [{ period: p2 }] } }), json);
    await billingCycle();
    expect((await api.get("/v1/billing/plans")).body.subscription).toMatchObject({ plan: "growth", status: "active", provider: "stripe" });
    expect((await api.get("/v1/billing/invoices")).body.data).toHaveLength(2);
    expect(await credits(api)).toBe(before + 2 * planById.growth.credits);
  });

  it("Razorpay subscription: the Checkout handler's payment activates the plan once", async () => {
    rzp().intercept({ path: "/v1/plans", method: "POST" }).reply(200, { id: "plan_v" }, json);
    rzp().intercept({ path: "/v1/subscriptions", method: "POST" }).reply(200, { id: "sub_rv", short_url: "https://rzp.io/i/x" }, json);
    const s = await signup(ctx.app);
    const api = client(ctx.app, s);
    expect((await api.post("/v1/billing/subscribe", { plan: "business", interval: "year", provider: "razorpay" })).body).toMatchObject({ mode: "checkout", subscriptionId: "sub_rv" });
    const notes = { workspaceId: s.workspaceId, plan: "business", interval: "year" };
    const now = Math.floor(Date.now() / 1000);
    const before = await credits(api);

    expect((await api.post("/v1/billing/razorpay/subscription/verify", { subscriptionId: "sub_rv", paymentId: "pay_rv", signature: "forged" })).status).toBe(400);
    rzp().intercept({ path: "/v1/subscriptions/sub_rv", method: "GET" }).reply(200, { id: "sub_rv", status: "active", notes, current_start: now, current_end: now + 365 * 86400 }, json);
    rzp().intercept({ path: "/v1/payments/pay_rv", method: "GET" }).reply(200, { id: "pay_rv", status: "captured", amount: 100 }, json);
    const r = (await api.post("/v1/billing/razorpay/subscription/verify", { subscriptionId: "sub_rv", paymentId: "pay_rv", signature: hmacSha256("rzp_secret", "pay_rv|sub_rv") })).body;
    expect(r).toMatchObject({ kind: "subscription", status: "paid", plan: "business" });
    expect(r.subscription).toMatchObject({ plan: "business", interval: "year", status: "active", provider: "razorpay", pendingPlan: null });
    expect(r.balance.creditsTotal).toBe(before + planById.business.credits * 12);

    const hook = { event: "subscription.charged", payload: { subscription: { entity: { id: "sub_rv", notes, current_start: now, current_end: now + 365 * 86400 } }, payment: { entity: { id: "pay_rv" } } } };
    expect((await signed("/v1/hooks/razorpay", hook, rzpSig)).statusCode).toBe(200);
    expect((await api.get("/v1/billing/invoices")).body.data).toHaveLength(1);
    expect(await credits(api)).toBe(before + planById.business.credits * 12);
  });

  it("reconciles checkouts the browser never reported", async () => {
    rzp().intercept({ path: "/v1/orders", method: "POST" }).reply(200, { id: "order_rc" }, json);
    stripe().intercept({ path: "/v1/checkout/sessions", method: "POST" }).reply(200, { id: "cs_rc", url: "https://checkout.stripe.com/c/cs_rc" }, json);
    const s = await signup(ctx.app);
    const api = client(ctx.app, s);
    const amount = priceFor(50_000);
    await api.post("/v1/billing/checkout", { credits: 50_000, provider: "razorpay" });
    const before = await credits(api);

    // The billing page asks on load: a failed attempt, then a captured retry.
    rzp().intercept({ path: "/v1/orders/order_rc/payments", method: "GET" }).reply(200, { items: [{ id: "pay_x", order_id: "order_rc", status: "failed", amount, currency: "INR" }, { id: "pay_ok", order_id: "order_rc", status: "captured", amount, currency: "INR" }] }, json);
    expect((await api.post("/v1/billing/reconcile", {})).body.completed).toBe(1);
    expect(await credits(api)).toBe(before + 50_000);

    // The background pass picks up a Stripe checkout the same way.
    const c = (await api.post("/v1/billing/checkout", { credits: 50_000, provider: "stripe" })).body;
    stripe().intercept({ path: starts("/v1/checkout/sessions/cs_rc"), method: "GET" }).reply(200, { id: "cs_rc", mode: "payment", status: "complete", payment_status: "paid", amount_total: amount, currency: "inr", metadata: { paymentId: c.paymentId } }, json);
    expect(await reconcileAll()).toBeGreaterThanOrEqual(1);
    expect(await credits(api)).toBe(before + 100_000);
    // Nothing is left to check for this workspace.
    expect((await api.post("/v1/billing/reconcile", {})).body.completed).toBe(0);
  });

  it("Razorpay without Subscriptions: plans are prepaid orders, confirmed with Razorpay and renewed by the customer", async () => {
    // The account refuses the Plans API (Subscriptions not enabled): Medha falls back to a one-time order.
    rzp().intercept({ path: "/v1/plans", method: "POST" }).reply(401, { error: "Unauthorized" }, json);
    let order: { amount: number; currency: string; notes: Record<string, string> } = { amount: 0, currency: "", notes: {} };
    rzp().intercept({ path: "/v1/orders", method: "POST" }).reply((o) => ((order = JSON.parse(String(o.body))), { statusCode: 200, data: { id: "order_pl1" }, responseOptions: json }));
    const s = await signup(ctx.app);
    const api = client(ctx.app, s);
    const c = (await api.post("/v1/billing/subscribe", { plan: "growth", interval: "month", provider: "razorpay" })).body;
    expect(c).toMatchObject({ mode: "checkout", provider: "razorpay", prepaid: true, orderId: "order_pl1", keyId: expect.any(String) });
    expect(order.notes).toEqual({ workspaceId: s.workspaceId, plan: "growth", interval: "month", kind: "plan" });
    expect(order.amount).toBe(c.amount);
    const orderEntity = (id: string) => ({ id, amount: order.amount, currency: "INR", status: "attempted", notes: order.notes, created_at: Math.floor(Date.now() / 1000) });
    const before = await credits(api);

    const signature = hmacSha256("rzp_secret", "order_pl1|pay_pl1");
    expect((await api.post("/v1/billing/razorpay/plan/verify", { orderId: "order_pl1", paymentId: "pay_pl1", signature: "forged" })).status).toBe(400);
    // Another workspace can't use this workspace's order.
    rzp().intercept({ path: "/v1/orders/order_pl1", method: "GET" }).reply(200, orderEntity("order_pl1"), json);
    expect((await client(ctx.app, await signup(ctx.app)).post("/v1/billing/razorpay/plan/verify", { orderId: "order_pl1", paymentId: "pay_pl1", signature })).status).toBe(400);

    // Authorized only: Medha captures it, then activates the plan once.
    let captured = false;
    rzp().intercept({ path: "/v1/orders/order_pl1", method: "GET" }).reply(200, orderEntity("order_pl1"), json);
    rzp().intercept({ path: "/v1/payments/pay_pl1", method: "GET" }).reply(200, { id: "pay_pl1", order_id: "order_pl1", status: "authorized", amount: order.amount, currency: "INR" }, json);
    rzp().intercept({ path: "/v1/payments/pay_pl1/capture", method: "POST" }).reply(() => ((captured = true), { statusCode: 200, data: { id: "pay_pl1", status: "captured", amount: order.amount, currency: "INR" }, responseOptions: json }));
    const r = (await api.post("/v1/billing/razorpay/plan/verify", { orderId: "order_pl1", paymentId: "pay_pl1", signature })).body;
    expect(captured).toBe(true);
    expect(r).toMatchObject({ kind: "subscription", status: "paid", plan: "growth" });
    expect(r.subscription).toMatchObject({ plan: "growth", interval: "month", status: "active", provider: "razorpay", prepaid: true, pendingPlan: null });
    expect(r.balance.creditsTotal).toBe(before + planById.growth.credits);
    const end1 = new Date(r.subscription.currentPeriodEnd).getTime();
    expect(end1 - Date.now()).toBeGreaterThan(27 * 86400_000);

    // Confirming the same payment again changes nothing.
    rzp().intercept({ path: "/v1/orders/order_pl1", method: "GET" }).reply(200, orderEntity("order_pl1"), json);
    rzp().intercept({ path: "/v1/payments/pay_pl1", method: "GET" }).reply(200, { id: "pay_pl1", order_id: "order_pl1", status: "captured", amount: order.amount, currency: "INR" }, json);
    expect((await api.post("/v1/billing/razorpay/plan/verify", { orderId: "order_pl1", paymentId: "pay_pl1", signature })).body.status).toBe("paid");
    expect(await credits(api)).toBe(before + planById.growth.credits);
    expect((await api.get("/v1/billing/invoices")).body.data).toHaveLength(1);

    // Renewing early (tab closed before the handler ran): the reconciliation pass finds the payment,
    // and the new month starts where the paid one ends. Medha doesn't retry the Plans API meanwhile.
    rzp().intercept({ path: "/v1/orders", method: "POST" }).reply(200, { id: "order_pl2" }, json);
    expect((await api.post("/v1/billing/subscribe", { plan: "growth", interval: "month", provider: "razorpay" })).body).toMatchObject({ prepaid: true, orderId: "order_pl2" });
    rzp().intercept({ path: "/v1/orders/order_pl2", method: "GET" }).reply(200, orderEntity("order_pl2"), json);
    rzp().intercept({ path: "/v1/orders/order_pl2/payments", method: "GET" }).reply(200, { items: [{ id: "pay_pl2", order_id: "order_pl2", status: "captured", amount: order.amount, currency: "INR" }] }, json);
    expect((await api.post("/v1/billing/reconcile", {})).body.completed).toBe(1);
    const sub = (await api.get("/v1/billing/plans")).body.subscription;
    expect(new Date(sub.currentPeriodEnd).getTime() - end1).toBeGreaterThan(27 * 86400_000);
    expect(sub).toMatchObject({ plan: "growth", status: "active", prepaid: true, pendingPlan: null });
    expect((await api.get("/v1/billing/invoices")).body.data).toHaveLength(2);
    expect(await credits(api)).toBe(before + 2 * planById.growth.credits);

    // Not renewed: past due after the period, Starter after the 7-day grace.
    await db.update(subscriptions).set({ currentPeriodEnd: new Date(Date.now() - 60_000) }).where(eq(subscriptions.workspaceId, s.workspaceId));
    await billingCycle();
    expect((await api.get("/v1/billing/plans")).body.subscription).toMatchObject({ plan: "growth", status: "past_due" });
    await db.update(subscriptions).set({ currentPeriodEnd: new Date(Date.now() - 8 * 86400_000) }).where(eq(subscriptions.workspaceId, s.workspaceId));
    await billingCycle();
    expect((await api.get("/v1/billing/plans")).body.subscription).toMatchObject({ plan: "starter", status: "active" });
  });

  it("plan changes: upgrades start now with credit for unused time; downgrades wait for the period end and can be undone", async () => {
    rzp().intercept({ path: "/v1/plans", method: "POST" }).reply(401, { error: "Unauthorized" }, json).persist();
    const orders = new Map<string, { amount: number; currency: string; notes: Record<string, string> }>();
    let n = 0;
    rzp().intercept({ path: "/v1/orders", method: "POST" }).reply((o) => {
      const id = `order_pc${++n}`;
      orders.set(id, JSON.parse(String(o.body)));
      return { statusCode: 200, data: { id }, responseOptions: json };
    }).persist();
    const pay = async (api: ReturnType<typeof client>, orderId: string) => {
      const o = orders.get(orderId)!;
      rzp().intercept({ path: `/v1/orders/${orderId}`, method: "GET" }).reply(200, { id: orderId, ...o, status: "paid", created_at: Math.floor(Date.now() / 1000) }, json);
      rzp().intercept({ path: `/v1/payments/pay_${orderId}`, method: "GET" }).reply(200, { id: `pay_${orderId}`, order_id: orderId, status: "captured", amount: o.amount, currency: "INR" }, json);
      return (await api.post("/v1/billing/razorpay/plan/verify", { orderId, paymentId: `pay_${orderId}`, signature: hmacSha256("rzp_secret", `${orderId}|pay_${orderId}`) })).body;
    };
    const s = await signup(ctx.app);
    const api = client(ctx.app, s);
    const plans = async () => (await api.get("/v1/billing/plans")).body.subscription;

    // From the trial: a new purchase at full price.
    expect((await api.get("/v1/billing/quote?plan=growth&interval=month")).body).toMatchObject({ kind: "new", credit: 0, subtotal: planById.growth.price });
    const c1 = (await api.post("/v1/billing/subscribe", { plan: "growth", interval: "month", provider: "razorpay" })).body;
    expect((await pay(api, c1.orderId)).subscription).toMatchObject({ plan: "growth", status: "active", prepaid: true });

    // Upgrade: starts now, the unused Growth month comes off the price, and the invoice says so.
    const q = (await api.get("/v1/billing/quote?plan=business&interval=month")).body;
    expect(q.kind).toBe("upgrade");
    expect(q.credit).toBeGreaterThan(planById.growth.price! - 10);
    expect(q.due).toBe(planById.business.price! - q.credit);
    const c2 = (await api.post("/v1/billing/subscribe", { plan: "business", interval: "month", provider: "razorpay" })).body;
    expect(orders.get(c2.orderId)!.notes).toMatchObject({ plan: "business", from: "growth" });
    expect(c2.amount).toBeLessThan(Math.round(planById.business.price! * 1.18 * 100));
    expect((await pay(api, c2.orderId)).subscription).toMatchObject({ plan: "business", status: "active" });
    const inv = (await api.get("/v1/billing/invoices")).body.data.find((i: { description: string }) => i.description.includes("Business"));
    expect(inv.description).toContain("unused time on Growth");
    expect(inv.subtotal).toBe(planById.business.price! - Number(orders.get(c2.orderId)!.notes.credit));

    // Downgrade: scheduled for the period end, nothing charged, undoable.
    expect((await api.get("/v1/billing/quote?plan=growth&interval=month")).body.kind).toBe("downgrade");
    const ordersBefore = orders.size;
    expect((await api.post("/v1/billing/subscribe", { plan: "growth", interval: "month", provider: "razorpay" })).body).toMatchObject({ mode: "scheduled" });
    expect(orders.size).toBe(ordersBefore);
    expect(await plans()).toMatchObject({ plan: "business", scheduledPlan: "growth", scheduledInterval: "month" });
    expect((await api.del("/v1/billing/scheduled-change")).body).toMatchObject({ plan: "business", scheduledPlan: null });
    await api.post("/v1/billing/subscribe", { plan: "growth", interval: "month", provider: "razorpay" });
    // Choosing the current prepaid plan again is a renewal.
    expect((await api.get("/v1/billing/quote?plan=business&interval=month")).body.kind).toBe("renew");

    // The period ends: the workspace moves to Growth and has the grace period to pay for it.
    await db.update(subscriptions).set({ currentPeriodEnd: new Date(Date.now() - 60_000) }).where(eq(subscriptions.workspaceId, s.workspaceId));
    await billingCycle();
    expect(await plans()).toMatchObject({ plan: "growth", status: "past_due", prepaid: true, scheduledPlan: null });
    expect((await api.get("/v1/billing/quote?plan=growth&interval=month")).body).toMatchObject({ kind: "new", credit: 0 });
    const c3 = (await api.post("/v1/billing/subscribe", { plan: "growth", interval: "month", provider: "razorpay" })).body;
    expect((await pay(api, c3.orderId)).subscription).toMatchObject({ plan: "growth", status: "active" });

    // Monthly → yearly is an upgrade with credit.
    expect((await api.get("/v1/billing/quote?plan=growth&interval=year")).body).toMatchObject({ kind: "upgrade" });
  });
});
