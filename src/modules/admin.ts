import { and, count, desc, eq, gte, ilike, inArray, isNull, lt, or, sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { announcements, connections, invoices, jobs, memberships, platformAudit, platformStaff, refreshTokens, runs, subscriptions, supportGrants, users, webhookDeliveries, workers, workspaces } from "../db/schema.js";
import { AppError, assertFound, badRequest, forbidden, notFound } from "../lib/errors.js";
import { newId, randomString } from "../lib/ids.js";
import { sha256 } from "../lib/crypto.js";
import { auth } from "../plugins/auth.js";
import { audit } from "../services/audit.js";
import { getBalance, grant } from "../services/credits.js";
import { sendEmail } from "../services/email.js";
import { enqueue } from "../jobs/queue.js";
import { notify } from "../services/notifications.js";
import { PLANS, planById, periodPrice, type PlanId } from "../services/plans.js";
import { forgetWorkspaceStatus, platformLog, signSupportToken, staffCan, staffRole, type StaffRole } from "../services/platform.js";
import { revokeAllSessions } from "../services/sessions.js";
import { activatePeriod, downgradeToStarter, getSubscription } from "../services/subscriptions.js";
import { createWorkspace } from "../services/workspace.js";

/**
 * Platform operator console API (/v1/admin). Only Sakha staff, signed in with 2-step
 * verification or SSO. Tenant content (chats, files, records) is never exposed here: support
 * staff see it only through a time-boxed, read-only support session the tenant approved.
 */

interface Staff { userId: string; email: string | null; name: string; role: StaffRole }
declare module "fastify" {
  interface FastifyRequest {
    staff?: Staff;
  }
}

const DAY = 86_400_000;

export const adminRoutes: FastifyPluginAsyncZod = async (app) => {
  const tags = ["admin"];

  const requireStaff = (need: StaffRole | "any" = "any") => async (req: FastifyRequest) => {
    await app.authenticateUser(req);
    const a = auth(req);
    const role = await staffRole(a.userId!, a.email);
    if (!role) throw notFound("Route"); // don't reveal the console exists
    if (config.PLATFORM_REQUIRE_MFA && !["pwd+otp", "sso"].includes(a.amr ?? "")) throw new AppError(403, "mfa_required", "Platform staff must sign in with 2-step verification");
    if (!staffCan(role, need)) throw forbidden(`Requires the ${need} staff role`);
    req.staff = { userId: a.userId!, email: a.email, name: a.userName, role };
  };
  const st = (req: FastifyRequest) => req.staff!;
  const log = (req: FastifyRequest, action: string, o: { workspaceId?: string | null; target?: string; payload?: unknown } = {}) => platformLog({ actorUserId: st(req).userId, actorEmail: st(req).email, action, ip: req.ip, ...o });
  const idParam = z.object({ id: z.string() });

  app.get("/admin/me", { preHandler: requireStaff(), schema: { tags } }, async (req) => st(req));

  // ─── Overview ───
  app.get("/admin/overview", { preHandler: requireStaff(), schema: { tags } }, async () => {
    const now = new Date();
    const [byStatus, byPlan, subs, signups, active7, runs24, failed24, credits30, due] = await Promise.all([
      db.select({ status: workspaces.status, n: count() }).from(workspaces).groupBy(workspaces.status),
      db.select({ plan: subscriptions.plan, status: subscriptions.status, n: count() }).from(subscriptions).groupBy(subscriptions.plan, subscriptions.status),
      db.select().from(subscriptions).where(and(eq(subscriptions.status, "active"), inArray(subscriptions.provider, ["razorpay", "stripe", "manual"]))),
      db.select({ n: count() }).from(workspaces).where(gte(workspaces.createdAt, new Date(now.getTime() - 7 * DAY))),
      db.select({ n: sql<number>`count(distinct ${runs.workspaceId})::int` }).from(runs).where(gte(runs.createdAt, new Date(now.getTime() - 7 * DAY))),
      db.select({ n: count() }).from(runs).where(gte(runs.createdAt, new Date(now.getTime() - DAY))),
      db.select({ n: count() }).from(runs).where(and(eq(runs.status, "failed"), gte(runs.createdAt, new Date(now.getTime() - DAY)))),
      db.execute(sql`select coalesce(-sum(delta),0)::int as used from credit_ledger where delta < 0 and created_at >= ${new Date(now.getTime() - 30 * DAY).toISOString()}::timestamptz`) as unknown as Promise<{ used: number }[]>,
      db.select({ n: count() }).from(jobs).where(and(eq(jobs.status, "queued"), lt(jobs.runAt, now))),
    ]);
    // Monthly recurring revenue (INR, before GST): yearly plans count a tenth of their annual price… as a 12th.
    const mrr = subs.reduce((a, s) => {
      const p = planById[s.plan as PlanId];
      if (!p?.price) return a;
      return a + (s.interval === "year" ? periodPrice(p, "year") / 12 : p.price);
    }, 0);
    return {
      tenants: { total: byStatus.reduce((a, r) => a + r.n, 0), byStatus: Object.fromEntries(byStatus.map((r) => [r.status, r.n])) },
      plans: byPlan,
      mrr: Math.round(mrr),
      arr: Math.round(mrr * 12),
      signups7d: signups[0].n,
      activeTenants7d: active7[0].n,
      runs24h: runs24[0].n,
      failedRuns24h: failed24[0].n,
      creditsUsed30d: (await credits30)[0]?.used ?? 0,
      jobsDue: due[0].n,
    };
  });

  // ─── Tenants ───
  app.get("/admin/tenants", { preHandler: requireStaff(), schema: { tags, querystring: z.object({ q: z.string().max(100).optional(), status: z.string().optional(), plan: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0) }) } }, async (req) => {
    const conds = [];
    if (req.query.q) conds.push(or(ilike(workspaces.name, `%${req.query.q}%`), ilike(workspaces.slug, `%${req.query.q}%`), eq(workspaces.id, req.query.q), sql`${req.query.q.toLowerCase()} = any(${workspaces.domains})`));
    if (req.query.status) conds.push(eq(workspaces.status, req.query.status as "active"));
    if (req.query.plan) conds.push(eq(workspaces.plan, req.query.plan));
    const rows = await db.select().from(workspaces).where(conds.length ? and(...conds) : undefined).orderBy(desc(workspaces.createdAt)).limit(req.query.limit).offset(req.query.offset);
    const ids = rows.map((r) => r.id);
    if (!ids.length) return { data: [], total: 0 };
    const [members, wks, runs30, owners, totalRow] = await Promise.all([
      db.select({ ws: memberships.workspaceId, n: count() }).from(memberships).where(and(inArray(memberships.workspaceId, ids), eq(memberships.status, "active"))).groupBy(memberships.workspaceId),
      db.select({ ws: workers.workspaceId, n: count() }).from(workers).where(inArray(workers.workspaceId, ids)).groupBy(workers.workspaceId),
      db.select({ ws: runs.workspaceId, n: count(), last: sql<string>`max(${runs.createdAt})` }).from(runs).where(and(inArray(runs.workspaceId, ids), gte(runs.createdAt, new Date(Date.now() - 30 * DAY)))).groupBy(runs.workspaceId),
      db.select({ ws: memberships.workspaceId, email: memberships.email }).from(memberships).where(and(inArray(memberships.workspaceId, ids), eq(memberships.role, "owner"))),
      db.select({ n: count() }).from(workspaces).where(conds.length ? and(...conds) : undefined),
    ]);
    const by = <T extends { ws: string }>(xs: T[]) => new Map(xs.map((x) => [x.ws, x]));
    const m = by(members), w = by(wks), r = by(runs30);
    return {
      total: totalRow[0].n,
      data: await Promise.all(
        rows.map(async (ws) => ({
          id: ws.id,
          name: ws.name,
          slug: ws.slug,
          plan: ws.plan,
          status: ws.status,
          region: ws.region,
          createdAt: ws.createdAt.toISOString(),
          owner: owners.find((o) => o.ws === ws.id)?.email ?? null,
          members: m.get(ws.id)?.n ?? 0,
          workers: w.get(ws.id)?.n ?? 0,
          runs30d: r.get(ws.id)?.n ?? 0,
          lastActivity: r.get(ws.id)?.last ?? null,
          credits: await getBalance(ws.id),
        })),
      ),
    };
  });

  app.get("/admin/tenants/:id", { preHandler: requireStaff(), schema: { tags, params: idParam } }, async (req) => {
    const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, req.params.id));
    assertFound(ws, "Tenant");
    const [members, sub, invs, grants, recent, runStats, conns] = await Promise.all([
      db.select({ id: memberships.id, name: memberships.name, email: memberships.email, role: memberships.role, status: memberships.status, lastActiveAt: memberships.lastActiveAt }).from(memberships).where(eq(memberships.workspaceId, ws.id)),
      getSubscription(ws.id),
      db.select().from(invoices).where(eq(invoices.workspaceId, ws.id)).orderBy(desc(invoices.issuedAt)).limit(12),
      db.select().from(supportGrants).where(eq(supportGrants.workspaceId, ws.id)).orderBy(desc(supportGrants.createdAt)).limit(10),
      db.select().from(platformAudit).where(eq(platformAudit.targetWorkspaceId, ws.id)).orderBy(desc(platformAudit.createdAt)).limit(30),
      db.select({ status: runs.status, n: count() }).from(runs).where(and(eq(runs.workspaceId, ws.id), gte(runs.createdAt, new Date(Date.now() - 30 * DAY)))).groupBy(runs.status),
      db.select({ appId: connections.appId, status: connections.status, mode: connections.mode }).from(connections).where(eq(connections.workspaceId, ws.id)),
    ]);
    await log(req, "tenant.viewed", { workspaceId: ws.id, target: ws.name });
    return {
      id: ws.id,
      name: ws.name,
      slug: ws.slug,
      plan: ws.plan,
      status: ws.status,
      statusReason: ws.statusReason,
      deletionScheduledAt: ws.deletionScheduledAt?.toISOString() ?? null,
      region: ws.region,
      domains: ws.domains,
      createdAt: ws.createdAt.toISOString(),
      flags: ws.platformFlags,
      notes: ws.platformNotes ?? "",
      supportAccess: String((ws.settings as Record<string, unknown>)["support.access"] ?? "ask"),
      installedPacks: ws.installedPacks,
      subscription: { plan: sub.plan, interval: sub.interval, status: sub.status, provider: sub.provider, currentPeriodEnd: sub.currentPeriodEnd.toISOString(), trialEndsAt: sub.trialEndsAt?.toISOString() ?? null, cancelAtPeriodEnd: sub.cancelAtPeriodEnd },
      credits: await getBalance(ws.id),
      members: members.map((x) => ({ ...x, lastActiveAt: x.lastActiveAt?.toISOString() ?? null })),
      runs30d: Object.fromEntries(runStats.map((r) => [r.status, r.n])),
      connections: conns,
      invoices: invs.map((i) => ({ id: i.id, number: i.number, kind: i.kind, status: i.status, total: i.total, issuedAt: i.issuedAt.toISOString() })),
      supportGrants: grants.map((g) => ({ id: g.id, staffName: g.staffName, reason: g.reason, status: g.status, hours: g.hours, expiresAt: g.expiresAt?.toISOString() ?? null, createdAt: g.createdAt.toISOString() })),
      platformAudit: recent.map((e) => ({ id: e.id, actor: e.actorEmail, action: e.action, target: e.target, at: e.createdAt.toISOString() })),
    };
  });

  /** Create a workspace for a client; the owner gets an invite (or is added if they already have an account). */
  app.post("/admin/tenants", { preHandler: requireStaff("superadmin"), schema: { tags, body: z.object({ name: z.string().trim().min(1).max(100), ownerEmail: z.string().trim().toLowerCase().email(), ownerName: z.string().trim().min(1).max(100), plan: z.enum(["starter", "growth", "business", "enterprise"]).default("business"), trialDays: z.number().int().min(0).max(90).optional(), packs: z.array(z.string()).max(12).optional() }) } }, async (req, reply) => {
    const b = req.body;
    const [existing] = await db.select().from(users).where(sql`lower(${users.email}) = ${b.ownerEmail}`);
    let inviteLink: string | null = null;
    const id = await db.transaction(async (tx) => {
      const wsId = await createWorkspace(tx, { name: b.name, owner: { userId: existing?.id ?? (null as unknown as string), name: existing?.name ?? b.ownerName, email: b.ownerEmail } });
      if (!existing) {
        const token = `inv_${randomString(40)}`;
        await tx.update(memberships).set({ status: "invited", inviteTokenHash: sha256(token), invitedBy: st(req).userId }).where(and(eq(memberships.workspaceId, wsId), eq(memberships.role, "owner")));
        inviteLink = `${config.WEB_URL}/invite/${token}`;
      }
      return wsId;
    });
    if (b.plan !== "business" || b.trialDays !== undefined) {
      if (b.plan === "starter") await downgradeToStarter(id, "set by Sakha");
      else if (b.trialDays) {
        const end = new Date(Date.now() + b.trialDays * DAY);
        await db.update(subscriptions).set({ plan: b.plan, status: "trialing", trialEndsAt: end, currentPeriodEnd: end, updatedAt: new Date() }).where(eq(subscriptions.workspaceId, id));
        await db.update(workspaces).set({ plan: b.plan, renewsAt: end }).where(eq(workspaces.id, id));
      } else await activatePeriod(id, { plan: b.plan, interval: "month", provider: "manual", invoiceStatus: "due" });
    }
    if (b.packs?.length) {
      const { installPack } = await import("../services/packs.js");
      for (const p of b.packs) await installPack(id, p, { userId: null, name: "Sakha onboarding" }).catch(() => {});
    }
    const emailSent = inviteLink ? await sendEmail({ to: b.ownerEmail, subject: `Your Sakha workspace “${b.name}” is ready`, text: `Hi ${b.ownerName},\n\nYour Sakha workspace “${b.name}” is ready. Accept your invite to set it up: ${inviteLink}\n\nThe link expires in 14 days.` }).catch(() => false) : false;
    await log(req, "tenant.created", { workspaceId: id, target: `${b.name} for ${b.ownerEmail}`, payload: { plan: b.plan, trialDays: b.trialDays, packs: b.packs } });
    return reply.status(201).send({ id, inviteLink, emailSent, existingUser: !!existing });
  });

  app.patch("/admin/tenants/:id", { preHandler: requireStaff("any"), schema: { tags, params: idParam, body: z.object({ plan: z.enum(["starter", "growth", "business", "enterprise"]).optional(), interval: z.enum(["month", "year"]).default("month"), extendTrialDays: z.number().int().min(1).max(90).optional(), flags: z.record(z.string(), z.boolean()).optional(), notes: z.string().max(5000).optional() }) } }, async (req) => {
    const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, req.params.id));
    assertFound(ws, "Tenant");
    const s = st(req);
    const b = req.body;
    if ((b.plan || b.extendTrialDays) && !staffCan(s.role, "billing")) throw forbidden("Plan changes need the billing or super admin role");
    if (b.flags && s.role !== "superadmin") throw forbidden("Feature flags need the super admin role");
    if (b.plan) {
      if (b.plan === "starter") await downgradeToStarter(ws.id, "changed by Sakha");
      else await activatePeriod(ws.id, { plan: b.plan, interval: b.interval, provider: "manual", invoiceStatus: "due" });
    }
    if (b.extendTrialDays) {
      const sub = await getSubscription(ws.id);
      const base = sub.status === "trialing" ? sub.currentPeriodEnd : new Date();
      const end = new Date(base.getTime() + b.extendTrialDays * DAY);
      await db.update(subscriptions).set({ status: "trialing", trialEndsAt: end, currentPeriodEnd: end, updatedAt: new Date() }).where(eq(subscriptions.workspaceId, ws.id));
      await db.update(workspaces).set({ renewsAt: end }).where(eq(workspaces.id, ws.id));
    }
    if (b.flags || b.notes !== undefined) await db.update(workspaces).set({ ...(b.flags ? { platformFlags: { ...ws.platformFlags, ...b.flags } } : {}), ...(b.notes !== undefined ? { platformNotes: b.notes } : {}) }).where(eq(workspaces.id, ws.id));
    await log(req, "tenant.updated", { workspaceId: ws.id, target: ws.name, payload: b });
    if (b.plan) await audit({ workspaceId: ws.id, actor: "Sakha", actorType: "system", action: "billing.plan_changed_by_anvita", target: planById[b.plan].name });
    return { ok: true };
  });

  app.post("/admin/tenants/:id/credits", { preHandler: requireStaff("billing"), schema: { tags, params: idParam, body: z.object({ credits: z.number().int().min(-10_000_000).max(10_000_000).refine((n) => n !== 0), reason: z.string().trim().min(3).max(300) }) } }, async (req) => {
    const [ws] = await db.select({ id: workspaces.id, name: workspaces.name }).from(workspaces).where(eq(workspaces.id, req.params.id));
    assertFound(ws, "Tenant");
    await grant(ws.id, req.body.credits, req.body.credits > 0 ? "adjustment" : "refund", { by: st(req).email, reason: req.body.reason, platform: true });
    await audit({ workspaceId: ws.id, actor: "Sakha", actorType: "system", action: "billing.credits_adjusted", target: `${req.body.credits > 0 ? "+" : ""}${req.body.credits.toLocaleString("en-IN")} credits · ${req.body.reason}` });
    await log(req, "tenant.credits", { workspaceId: ws.id, target: ws.name, payload: req.body });
    return getBalance(ws.id);
  });

  app.post("/admin/tenants/:id/suspend", { preHandler: requireStaff("superadmin"), schema: { tags, params: idParam, body: z.object({ reason: z.string().trim().min(3).max(300) }) } }, async (req) => {
    const [ws] = await db.update(workspaces).set({ status: "suspended", statusReason: req.body.reason }).where(eq(workspaces.id, req.params.id)).returning();
    assertFound(ws, "Tenant");
    forgetWorkspaceStatus(ws.id);
    await audit({ workspaceId: ws.id, actor: "Sakha", actorType: "system", action: "workspace.suspended", target: req.body.reason });
    await log(req, "tenant.suspended", { workspaceId: ws.id, target: ws.name, payload: req.body });
    return { status: ws.status };
  });

  app.post("/admin/tenants/:id/reactivate", { preHandler: requireStaff("superadmin"), schema: { tags, params: idParam } }, async (req) => {
    const [ws] = await db.update(workspaces).set({ status: "active", statusReason: null, deletionScheduledAt: null }).where(eq(workspaces.id, req.params.id)).returning();
    assertFound(ws, "Tenant");
    forgetWorkspaceStatus(ws.id);
    // Runs held while suspended pick up again.
    const held = await db.select({ id: runs.id }).from(runs).where(and(eq(runs.workspaceId, ws.id), inArray(runs.status, ["queued", "running"])));
    for (const r of held) await enqueue("run.advance", { runId: r.id });
    await audit({ workspaceId: ws.id, actor: "Sakha", actorType: "system", action: "workspace.reactivated", target: ws.name });
    await log(req, "tenant.reactivated", { workspaceId: ws.id, target: ws.name, payload: { resumedRuns: held.length } });
    return { status: ws.status, resumedRuns: held.length };
  });

  /** Schedule deletion in 30 days (the tenant is suspended meanwhile and can be restored). */
  app.post("/admin/tenants/:id/delete", { preHandler: requireStaff("superadmin"), schema: { tags, params: idParam, body: z.object({ reason: z.string().trim().min(3).max(300), confirmName: z.string() }) } }, async (req) => {
    const [cur] = await db.select().from(workspaces).where(eq(workspaces.id, req.params.id));
    assertFound(cur, "Tenant");
    if (req.body.confirmName !== cur.name) throw badRequest("Type the workspace name exactly to confirm");
    const when = new Date(Date.now() + 30 * DAY);
    await db.update(workspaces).set({ status: "pending_deletion", statusReason: req.body.reason, deletionScheduledAt: when }).where(eq(workspaces.id, cur.id));
    forgetWorkspaceStatus(cur.id);
    await log(req, "tenant.deletion_scheduled", { workspaceId: cur.id, target: cur.name, payload: { reason: req.body.reason, at: when.toISOString() } });
    return { status: "pending_deletion", deletionScheduledAt: when.toISOString() };
  });

  // ─── Support access ───
  app.post("/admin/tenants/:id/support-access", { preHandler: requireStaff("support"), schema: { tags, params: idParam, body: z.object({ reason: z.string().trim().min(10).max(500), hours: z.number().int().min(1).max(72).default(4) }) } }, async (req, reply) => {
    const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, req.params.id));
    assertFound(ws, "Tenant");
    const policy = String((ws.settings as Record<string, unknown>)["support.access"] ?? "ask");
    if (policy === "never") throw forbidden("This workspace doesn't allow support access");
    const auto = policy === "always";
    const now = new Date();
    const [g] = await db
      .insert(supportGrants)
      .values({ id: newId("sup"), workspaceId: ws.id, staffUserId: st(req).userId, staffName: st(req).name, reason: req.body.reason, hours: req.body.hours, status: auto ? "active" : "requested", decidedBy: auto ? "standing consent" : null, decidedAt: auto ? now : null, expiresAt: auto ? new Date(now.getTime() + req.body.hours * 3_600_000) : null })
      .returning();
    await audit({ workspaceId: ws.id, actor: `Sakha Support · ${st(req).name}`, actorType: "system", action: auto ? "support.access_granted" : "support.access_requested", target: `${req.body.hours}h · ${req.body.reason}` });
    if (!auto) await notify({ workspaceId: ws.id, appId: "anvita", title: `Sakha Support asks for ${req.body.hours}h read-only access: ${req.body.reason}`, meta: "Settings → Security → Support access", href: "/settings/security", minRole: "owner" });
    await log(req, auto ? "support.granted" : "support.requested", { workspaceId: ws.id, target: ws.name, payload: req.body });
    return reply.status(201).send({ id: g.id, status: g.status, expiresAt: g.expiresAt?.toISOString() ?? null });
  });

  /** Start a read-only support session for an active grant: a short-lived token scoped to that workspace. */
  app.post("/admin/support-grants/:id/session", { preHandler: requireStaff("support"), schema: { tags, params: idParam } }, async (req) => {
    const [g] = await db.select().from(supportGrants).where(eq(supportGrants.id, req.params.id));
    assertFound(g, "Support grant");
    if (g.staffUserId !== st(req).userId) throw forbidden("This grant was issued to someone else");
    if (g.status !== "active" || !g.expiresAt || g.expiresAt < new Date()) throw badRequest(g.status === "requested" ? "The workspace owner hasn't approved this yet" : "This grant isn't active");
    const token = await signSupportToken({ staffUserId: g.staffUserId, workspaceId: g.workspaceId, grantId: g.id, expiresAt: g.expiresAt });
    await audit({ workspaceId: g.workspaceId, actor: `Sakha Support · ${st(req).name}`, actorType: "system", action: "support.session_started", target: g.reason });
    await log(req, "support.session_started", { workspaceId: g.workspaceId, target: g.id });
    return { accessToken: token, workspaceId: g.workspaceId, expiresAt: g.expiresAt.toISOString(), readOnly: true };
  });

  // ─── Users ───
  app.get("/admin/users", { preHandler: requireStaff(), schema: { tags, querystring: z.object({ q: z.string().trim().min(2).max(100) }) } }, async (req) => {
    const rows = await db.select().from(users).where(or(ilike(users.email, `%${req.query.q}%`), ilike(users.name, `%${req.query.q}%`), eq(users.id, req.query.q))).limit(50);
    const ids = rows.map((u) => u.id);
    const ms = ids.length ? await db.select({ userId: memberships.userId, workspaceId: memberships.workspaceId, role: memberships.role, status: memberships.status, name: workspaces.name }).from(memberships).innerJoin(workspaces, eq(workspaces.id, memberships.workspaceId)).where(inArray(memberships.userId, ids)) : [];
    const sess = ids.length ? await db.select({ userId: refreshTokens.userId, n: sql<number>`count(distinct ${refreshTokens.sessionId})::int` }).from(refreshTokens).where(and(inArray(refreshTokens.userId, ids), isNull(refreshTokens.revokedAt), gte(refreshTokens.expiresAt, new Date()))).groupBy(refreshTokens.userId) : [];
    return {
      data: rows.map((u) => ({ id: u.id, name: u.name, email: u.email, mfaEnabled: u.mfaEnabled, blocked: !!u.blockedAt, blockedReason: u.blockedReason, lastActiveAt: u.lastActiveAt?.toISOString() ?? null, createdAt: u.createdAt.toISOString(), activeSessions: sess.find((s) => s.userId === u.id)?.n ?? 0, workspaces: ms.filter((m) => m.userId === u.id).map((m) => ({ id: m.workspaceId, name: m.name, role: m.role, status: m.status })) })),
    };
  });

  const userAction = (path: string, need: StaffRole, run: (u: typeof users.$inferSelect, reason: string) => Promise<void>, action: string) =>
    app.post(`/admin/users/:id/${path}`, { preHandler: requireStaff(need), schema: { tags, params: idParam, body: z.object({ reason: z.string().trim().min(3).max(300) }) } }, async (req) => {
      const [u] = await db.select().from(users).where(eq(users.id, req.params.id));
      assertFound(u, "User");
      if (u.id === st(req).userId) throw badRequest("You can't do that to your own account");
      await run(u, req.body.reason);
      await log(req, action, { target: u.email, payload: req.body });
      return { ok: true };
    });
  userAction("sign-out", "support", async (u) => void (await revokeAllSessions(u.id)), "user.signed_out");
  userAction(
    "reset-mfa",
    "support",
    async (u, reason) => {
      await db.update(users).set({ mfaEnabled: false, totpSecretEnc: null, totpPendingEnc: null, recoveryCodes: [] }).where(eq(users.id, u.id));
      await revokeAllSessions(u.id);
      await sendEmail({ to: u.email, subject: "Your Sakha 2-step verification was reset", text: `Hi ${u.name},\n\nAnvita support reset 2-step verification on your account (${reason}). Sign in and set it up again. If you didn't ask for this, reply to this email right away.` }).catch(() => false);
    },
    "user.mfa_reset",
  );
  userAction(
    "block",
    "superadmin",
    async (u, reason) => {
      await db.update(users).set({ blockedAt: new Date(), blockedReason: reason }).where(eq(users.id, u.id));
      await revokeAllSessions(u.id);
    },
    "user.blocked",
  );
  userAction("unblock", "superadmin", async (u) => void (await db.update(users).set({ blockedAt: null, blockedReason: null }).where(eq(users.id, u.id))), "user.unblocked");

  // ─── Platform health ───
  app.get("/admin/health", { preHandler: requireStaff(), schema: { tags } }, async () => {
    const since = new Date(Date.now() - DAY);
    const [jobStats, failedJobs, failedRuns, webhooks, connErrors] = await Promise.all([
      db.execute(sql`select type, count(*) filter (where status='queued' and run_at <= now())::int as due, count(*) filter (where status='queued' and run_at > now())::int as scheduled, count(*) filter (where status='running')::int as running, count(*) filter (where status='failed' and run_at >= ${since.toISOString()}::timestamptz)::int as failed_24h from jobs group by type order by due desc`) as unknown as Promise<Record<string, unknown>[]>,
      db.select({ id: jobs.id, type: jobs.type, error: jobs.lastError, at: jobs.runAt }).from(jobs).where(and(eq(jobs.status, "failed"), gte(jobs.runAt, since))).orderBy(desc(jobs.runAt)).limit(20),
      db.select({ error: runs.error, n: count() }).from(runs).where(and(eq(runs.status, "failed"), gte(runs.createdAt, since))).groupBy(runs.error).orderBy(desc(count())).limit(10),
      db.select({ status: webhookDeliveries.status, n: count() }).from(webhookDeliveries).where(gte(webhookDeliveries.createdAt, since)).groupBy(webhookDeliveries.status),
      db.select({ appId: connections.appId, n: count() }).from(connections).where(eq(connections.status, "error")).groupBy(connections.appId).orderBy(desc(count())),
    ]);
    return { jobs: await jobStats, failedJobs: failedJobs.map((j) => ({ ...j, at: j.at.toISOString() })), failedRunReasons: failedRuns, webhookDeliveries24h: Object.fromEntries(webhooks.map((w) => [w.status, w.n])), connectorErrors: connErrors };
  });

  // ─── Announcements ───
  app.get("/admin/announcements", { preHandler: requireStaff(), schema: { tags } }, async () => ({ data: await db.select().from(announcements).orderBy(desc(announcements.createdAt)).limit(100) }));
  app.post("/admin/announcements", { preHandler: requireStaff("superadmin"), schema: { tags, body: z.object({ title: z.string().trim().min(3).max(140), body: z.string().max(1000).default(""), level: z.enum(["info", "warning", "critical"]).default("info"), startsAt: z.string().datetime().optional(), endsAt: z.string().datetime().nullable().optional() }) } }, async (req, reply) => {
    const [a] = await db.insert(announcements).values({ id: newId("ann"), title: req.body.title, body: req.body.body, level: req.body.level, startsAt: req.body.startsAt ? new Date(req.body.startsAt) : new Date(), endsAt: req.body.endsAt ? new Date(req.body.endsAt) : null, createdBy: st(req).email }).returning();
    await log(req, "announcement.created", { target: a.title });
    return reply.status(201).send(a);
  });
  app.delete("/admin/announcements/:id", { preHandler: requireStaff("superadmin"), schema: { tags, params: idParam } }, async (req, reply) => {
    await db.delete(announcements).where(eq(announcements.id, req.params.id));
    await log(req, "announcement.deleted", { target: req.params.id });
    return reply.status(204).send();
  });

  // ─── Staff ───
  app.get("/admin/staff", { preHandler: requireStaff("superadmin"), schema: { tags } }, async () => ({
    data: (await db.select({ userId: platformStaff.userId, role: platformStaff.role, createdAt: platformStaff.createdAt, createdBy: platformStaff.createdBy, name: users.name, email: users.email, mfaEnabled: users.mfaEnabled }).from(platformStaff).innerJoin(users, eq(users.id, platformStaff.userId))).map((s) => ({ ...s, createdAt: s.createdAt.toISOString() })),
  }));
  app.post("/admin/staff", { preHandler: requireStaff("superadmin"), schema: { tags, body: z.object({ email: z.string().trim().toLowerCase().email(), role: z.enum(["superadmin", "support", "billing"]) }) } }, async (req, reply) => {
    const [u] = await db.select().from(users).where(sql`lower(${users.email}) = ${req.body.email}`);
    if (!u) throw badRequest("That person needs a Sakha account first");
    await db.insert(platformStaff).values({ userId: u.id, role: req.body.role, createdBy: st(req).email }).onConflictDoUpdate({ target: platformStaff.userId, set: { role: req.body.role } });
    await log(req, "staff.added", { target: `${u.email} as ${req.body.role}` });
    return reply.status(201).send({ userId: u.id, role: req.body.role });
  });
  app.delete("/admin/staff/:id", { preHandler: requireStaff("superadmin"), schema: { tags, params: idParam } }, async (req, reply) => {
    if (req.params.id === st(req).userId) throw badRequest("You can't remove yourself");
    await db.delete(platformStaff).where(eq(platformStaff.userId, req.params.id));
    await log(req, "staff.removed", { target: req.params.id });
    return reply.status(204).send();
  });

  app.get("/admin/audit", { preHandler: requireStaff(), schema: { tags, querystring: z.object({ workspaceId: z.string().optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }) } }, async (req) => ({
    data: (await db.select().from(platformAudit).where(req.query.workspaceId ? eq(platformAudit.targetWorkspaceId, req.query.workspaceId) : undefined).orderBy(desc(platformAudit.createdAt)).limit(req.query.limit)).map((e) => ({ ...e, createdAt: e.createdAt.toISOString() })),
  }));

  // ─── Shown to every signed-in user ───
  app.get("/announcements", { preHandler: app.authenticateUser, schema: { tags: ["platform"] } }, async () => {
    const now = new Date();
    const rows = await db.select().from(announcements).where(and(lt(announcements.startsAt, new Date(now.getTime() + 1000)), or(isNull(announcements.endsAt), gte(announcements.endsAt, now)))).orderBy(desc(announcements.createdAt)).limit(5);
    return { data: rows.map((a) => ({ id: a.id, title: a.title, body: a.body, level: a.level })) };
  });
};

/** The tenant side of support access: see, approve, deny and revoke Sakha support grants. */
export const supportAccessRoutes: FastifyPluginAsyncZod = async (app) => {
  const tags = ["security"];
  app.get("/workspace/support-access", { preHandler: app.authorize("workspace:read"), schema: { tags } }, async (req) => {
    const a = auth(req);
    const rows = await db.select().from(supportGrants).where(eq(supportGrants.workspaceId, a.workspaceId)).orderBy(desc(supportGrants.createdAt)).limit(50);
    const now = new Date();
    return { data: rows.map((g) => ({ id: g.id, staffName: g.staffName, reason: g.reason, hours: g.hours, status: g.status === "active" && g.expiresAt && g.expiresAt < now ? "expired" : g.status, decidedBy: g.decidedBy, expiresAt: g.expiresAt?.toISOString() ?? null, createdAt: g.createdAt.toISOString() })) };
  });
  app.post("/workspace/support-access/:id/:action", { preHandler: app.authorize("workspace:manage"), schema: { tags, params: z.object({ id: z.string(), action: z.enum(["approve", "deny", "revoke"]) }) } }, async (req) => {
    const a = auth(req);
    if (a.role !== "owner" && req.params.action === "approve") throw forbidden("Only owners can approve support access");
    const [g] = await db.select().from(supportGrants).where(and(eq(supportGrants.id, req.params.id), eq(supportGrants.workspaceId, a.workspaceId)));
    assertFound(g, "Support request");
    const now = new Date();
    const next =
      req.params.action === "approve"
        ? (g.status !== "requested" ? (() => { throw badRequest(`Already ${g.status}`); })() : { status: "active" as const, decidedBy: a.userName, decidedAt: now, expiresAt: new Date(now.getTime() + g.hours * 3_600_000) })
        : req.params.action === "deny"
          ? { status: "denied" as const, decidedBy: a.userName, decidedAt: now }
          : { status: "revoked" as const, decidedBy: a.userName, decidedAt: now, expiresAt: now };
    const [u] = await db.update(supportGrants).set(next).where(eq(supportGrants.id, g.id)).returning();
    await audit({ workspaceId: a.workspaceId, actor: a.userName, actorId: a.userId, action: `support.access_${req.params.action === "approve" ? "approved" : req.params.action === "deny" ? "denied" : "revoked"}`, target: `${g.staffName} · ${g.reason}`, ip: req.ip });
    await platformLog({ actorUserId: a.userId, actorEmail: a.email, action: `support.${req.params.action}d_by_tenant`, workspaceId: a.workspaceId, target: g.id });
    return { id: u.id, status: u.status, expiresAt: u.expiresAt?.toISOString() ?? null };
  });
};

export { PLANS };
