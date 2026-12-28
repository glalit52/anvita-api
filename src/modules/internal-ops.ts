import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { config } from "../config.js";
import { db, withoutTenant } from "../db/client.js";
import { announcements, connections, featureFlagOverrides, featureFlags, invoices, killSwitches, memberships, runs, subscriptions, supportGrants, users, workspaces } from "../db/schema.js";
import { AppError, assertFound, badRequest, conflict, forbidden, notFound, unauthorized } from "../lib/errors.js";
import { newId, randomString } from "../lib/ids.js";
import { safeEqual, sha256 } from "../lib/crypto.js";
import { audit } from "../services/audit.js";
import { grant } from "../services/credits.js";
import { sendEmail } from "../services/email.js";
import { enqueue } from "../jobs/queue.js";
import { notify } from "../services/notifications.js";
import { planById, type PlanId } from "../services/plans.js";
import { forgetWorkspaceStatus, platformLog, signSupportToken } from "../services/platform.js";
import { forgetControls } from "../services/controls.js";
import { ipAllowed } from "../services/security.js";
import { revokeAllSessions } from "../services/sessions.js";
import { activatePeriod, downgradeToStarter, getSubscription } from "../services/subscriptions.js";
import { createWorkspace } from "../services/workspace.js";
import { installPack, packById, uninstallPack } from "../services/packs.js";
import { tenantAdminOpsRoutes } from "./internal-ops-tenant.js";

/**
 * Internal ops API (/v1/internal/ops), called only by the Anvita console API. It is the one
 * way the console changes tenant data, so tenant-side business rules (invoices, credit grants,
 * the tenant's own audit trail, notifications) stay in this service. Authenticated with a shared
 * service token (OPS_API_TOKEN) and, optionally, an IP allowlist. The console API authenticates
 * staff, enforces roles and the two-person rule, and passes the acting staff member in
 * `X-Ops-Actor` (base64url JSON) so tenant audit entries name who did it.
 */

interface Actor { id: string; email: string; name: string; role: string }
declare module "fastify" {
  interface FastifyRequest {
    opsActor?: Actor;
  }
}

const DAY = 86_400_000;
const PLAN = z.enum(["starter", "growth", "business", "enterprise"]);
const reason = z.string().trim().min(3).max(500);

function readActor(req: FastifyRequest): Actor {
  const raw = req.headers["x-ops-actor"];
  if (typeof raw !== "string") throw badRequest("X-Ops-Actor header is required");
  try {
    const a = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<Actor>;
    if (!a.id || !a.email || !a.name || !a.role) throw new Error("incomplete");
    return { id: String(a.id), email: String(a.email), name: String(a.name).slice(0, 100), role: String(a.role) };
  } catch {
    throw badRequest("X-Ops-Actor must be base64url JSON with id, email, name and role");
  }
}

export const internalOpsRoutes: FastifyPluginAsyncZod = async (app) => {
  const token = config.OPS_API_TOKEN;
  if (!token) {
    app.log.info("internal ops API disabled (OPS_API_TOKEN unset)");
    return;
  }
  const allowed = config.OPS_ALLOWED_IPS.split(",").map((s) => s.trim()).filter(Boolean);

  app.addHook("onRequest", async (req) => {
    if (!req.url.startsWith("/v1/internal/ops/")) return;
    const h = req.headers.authorization ?? "";
    if (!h.startsWith("Bearer ") || !safeEqual(h.slice(7), token)) throw unauthorized("Invalid service token");
    if (allowed.length && !ipAllowed(req.ip, allowed)) throw forbidden("This address may not call the ops API");
    req.opsActor = readActor(req);
  });

  const opts = { config: { tenant: false, rateLimit: false }, schema: { hide: true } } as const;
  const actor = (req: FastifyRequest) => req.opsActor!;
  const by = (req: FastifyRequest) => `Medha · ${actor(req).name}`;
  const log = (req: FastifyRequest, action: string, o: { workspaceId?: string | null; target?: string; payload?: unknown } = {}) =>
    platformLog({ actorUserId: actor(req).id, actorEmail: actor(req).email, action, ip: req.ip, ...o });
  const idParam = z.object({ id: z.string().min(1).max(64) });
  const tenantAudit = (workspaceId: string, req: FastifyRequest, action: string, target: string) =>
    withoutTenant(() => audit({ workspaceId, actor: by(req), actorType: "system", action, target, ip: req.ip }));
  const findWs = async (id: string) => assertFound((await db.select().from(workspaces).where(eq(workspaces.id, id)))[0], "Client");
  const ops = <T>(fn: () => Promise<T>) => withoutTenant(fn);

  // ─── Clients ───

  app.post(
    "/internal/ops/tenants",
    {
      ...opts,
      schema: {
        ...opts.schema,
        body: z.object({
          name: z.string().trim().min(1).max(100),
          industry: z.string().trim().max(60).default(""),
          region: z.string().trim().min(1).max(60).default("India (Mumbai)"),
          plan: PLAN.default("business"),
          trialDays: z.number().int().min(0).max(90).default(0),
          ownerName: z.string().trim().min(1).max(100),
          ownerEmail: z.string().trim().toLowerCase().email(),
          packs: z.array(z.string().max(60)).max(12).default([]),
          supportAccess: z.enum(["ask", "always", "never"]).default("ask"),
        }),
      },
    },
    async (req, reply) =>
      ops(async () => {
        const b = req.body;
        const [existing] = await db.select().from(users).where(sql`lower(${users.email}) = ${b.ownerEmail}`);
        let inviteLink: string | null = null;
        const id = await db.transaction(async (tx) => {
          const wsId = await createWorkspace(tx, { name: b.name, owner: { userId: existing?.id ?? (null as unknown as string), name: existing?.name ?? b.ownerName, email: b.ownerEmail } });
          await tx.update(workspaces).set({ industry: b.industry, region: b.region, settings: sql`${workspaces.settings} || ${JSON.stringify({ "support.access": b.supportAccess })}::jsonb` }).where(eq(workspaces.id, wsId));
          if (!existing) {
            const t = `inv_${randomString(40)}`;
            await tx.update(memberships).set({ status: "invited", inviteTokenHash: sha256(t), invitedBy: actor(req).email }).where(and(eq(memberships.workspaceId, wsId), eq(memberships.role, "owner")));
            inviteLink = `${config.WEB_URL}/invite/${t}`;
          }
          return wsId;
        });
        if (b.plan === "starter") await downgradeToStarter(id, "set by Medha");
        else if (b.trialDays > 0) {
          const end = new Date(Date.now() + b.trialDays * DAY);
          await db.update(subscriptions).set({ plan: b.plan, status: "trialing", trialEndsAt: end, currentPeriodEnd: end, updatedAt: new Date() }).where(eq(subscriptions.workspaceId, id));
          await db.update(workspaces).set({ plan: b.plan, renewsAt: end }).where(eq(workspaces.id, id));
        } else await activatePeriod(id, { plan: b.plan, interval: "month", provider: "manual", invoiceStatus: "due" });
        if (b.packs.length) {
          const { installPack } = await import("../services/packs.js");
          for (const p of b.packs) await installPack(id, p, { userId: null, name: "Medha onboarding" }).catch((err) => req.log.warn({ err, pack: p }, "pack install failed"));
        }
        const emailSent = inviteLink
          ? await sendEmail({ to: b.ownerEmail, subject: `Your Medha workspace “${b.name}” is ready`, text: `Hi ${b.ownerName},\n\nYour Medha workspace “${b.name}” is ready. Accept your invite to set it up: ${inviteLink}\n\nThe link expires in 14 days.` }).catch(() => false)
          : false;
        await log(req, "tenant.created", { workspaceId: id, target: `${b.name} for ${b.ownerEmail}`, payload: { plan: b.plan, trialDays: b.trialDays, packs: b.packs } });
        return reply.status(201).send({ id, inviteLink, emailSent, existingUser: !!existing });
      }),
  );

  app.patch(
    "/internal/ops/tenants/:id",
    {
      ...opts,
      schema: {
        ...opts.schema,
        params: idParam,
        body: z.object({
          plan: PLAN.optional(),
          interval: z.enum(["month", "year"]).default("month"),
          extendTrialDays: z.number().int().min(1).max(90).optional(),
          notes: z.string().max(5000).optional(),
          supportAccess: z.enum(["ask", "always", "never"]).optional(),
          // Workspace settings, validated as PATCH /workspace does (industry is console-only).
          name: z.string().trim().min(1).max(100).optional(),
          industry: z.string().trim().max(60).optional(),
          domains: z.array(z.string().trim().toLowerCase().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/, "Domains look like acme.in")).max(20).optional(),
          packs: z.array(z.string().max(60)).max(12).optional(),
          reason: z.string().trim().max(500).optional(),
        }),
      },
    },
    async (req) =>
      ops(async () => {
        const ws = await findWs(req.params.id);
        const b = req.body;
        const settings = b.name !== undefined || b.industry !== undefined || b.domains !== undefined || b.packs !== undefined;
        if (settings) {
          if (!b.reason || b.reason.length < 3) throw badRequest("Give a reason for this change", { field: "reason" });
          if (ws.status === "pending_deletion") throw conflict("This client is scheduled for deletion; cancel the deletion first");
          const unknown = (b.packs ?? []).filter((p) => !packById[p]);
          if (unknown.length) throw badRequest(`Unknown pack: ${unknown.join(", ")}`, { field: "packs" });
        }
        if (b.plan) {
          if (b.plan === "starter") await downgradeToStarter(ws.id, "changed by Medha");
          else await activatePeriod(ws.id, { plan: b.plan, interval: b.interval, provider: "manual", invoiceStatus: "due" });
          await tenantAudit(ws.id, req, "billing.plan_changed_by_anvita", planById[b.plan].name);
        }
        if (b.extendTrialDays) {
          const sub = await getSubscription(ws.id);
          const base = sub.status === "trialing" ? sub.currentPeriodEnd : new Date();
          const end = new Date(base.getTime() + b.extendTrialDays * DAY);
          await db.update(subscriptions).set({ status: "trialing", trialEndsAt: end, currentPeriodEnd: end, updatedAt: new Date() }).where(eq(subscriptions.workspaceId, ws.id));
          await db.update(workspaces).set({ renewsAt: end }).where(eq(workspaces.id, ws.id));
          await tenantAudit(ws.id, req, "billing.trial_extended", `${b.extendTrialDays} days, until ${end.toISOString().slice(0, 10)}`);
        }
        const set: Partial<typeof workspaces.$inferInsert> = {};
        if (b.notes !== undefined) set.platformNotes = b.notes;
        if (b.industry !== undefined) set.industry = b.industry;
        if (b.name !== undefined) set.name = b.name;
        if (b.domains !== undefined) set.domains = [...new Set(b.domains)];
        if (b.supportAccess) set.settings = { ...ws.settings, "support.access": b.supportAccess };
        if (Object.keys(set).length) await db.update(workspaces).set(set).where(eq(workspaces.id, ws.id));
        if (b.supportAccess && b.supportAccess !== ws.settings["support.access"]) await tenantAudit(ws.id, req, "support.policy_changed_by_anvita", b.supportAccess);
        const changed = [
          b.name !== undefined && b.name !== ws.name && `name → ${b.name}`,
          b.industry !== undefined && b.industry !== ws.industry && `industry → ${b.industry || "none"}`,
          b.domains !== undefined && `domains → ${b.domains.join(", ") || "none"}`,
        ].filter(Boolean) as string[];
        // Packs: install what's new, uninstall what was dropped, with the client's own pack logic.
        const packs = { installed: [] as string[], removed: [] as string[] };
        if (b.packs) {
          const want = new Set(b.packs);
          const pin = { userId: null, name: by(req) };
          for (const p of ws.installedPacks.filter((x) => !want.has(x))) {
            await uninstallPack(ws.id, p, pin);
            packs.removed.push(p);
          }
          for (const p of [...want].filter((x) => !ws.installedPacks.includes(x))) {
            try {
              await installPack(ws.id, p, pin);
            } catch (e) {
              if (e instanceof AppError && e.code === "plan_limit") throw new AppError(409, "plan_limit", e.message.replace(/^.*? adds/, `The ${packById[p].name} pack adds`).replace("your ", "this client's "), e.details);
              throw e;
            }
            packs.installed.push(p);
          }
        }
        if (changed.length) await tenantAudit(ws.id, req, "workspace.updated", `${changed.join(", ")} · ${b.reason}`);
        if (changed.length || packs.installed.length || packs.removed.length) {
          const what = [...changed, packs.installed.length && `installed ${packs.installed.join(", ")}`, packs.removed.length && `removed ${packs.removed.join(", ")}`].filter(Boolean).join("; ");
          await notify({ workspaceId: ws.id, appId: "anvita", title: `Medha support updated workspace settings: ${what}`, meta: b.reason, href: "/settings", minRole: "admin" }).catch(() => {});
        }
        await log(req, "tenant.updated", { workspaceId: ws.id, target: ws.name, payload: b });
        return { ok: true, ...(b.packs ? { packs } : {}) };
      }),
  );

  app.post("/internal/ops/tenants/:id/credits", { ...opts, schema: { ...opts.schema, params: idParam, body: z.object({ credits: z.number().int().min(-10_000_000).max(10_000_000).refine((n) => n !== 0, "credits can't be 0"), reason }) } }, async (req) =>
    ops(async () => {
      const ws = await findWs(req.params.id);
      const { credits } = req.body;
      await grant(ws.id, credits, credits > 0 ? "adjustment" : "refund", { by: actor(req).email, reason: req.body.reason, platform: true });
      await tenantAudit(ws.id, req, "billing.credits_adjusted", `${credits > 0 ? "+" : ""}${credits.toLocaleString("en-IN")} credits · ${req.body.reason}`);
      await log(req, "tenant.credits", { workspaceId: ws.id, target: ws.name, payload: req.body });
      return { ok: true };
    }),
  );

  const resumeHeld = async (workspaceId: string | null) => {
    const held = await db.select({ id: runs.id }).from(runs).where(and(workspaceId ? eq(runs.workspaceId, workspaceId) : undefined, inArray(runs.status, ["queued", "running"])));
    for (const r of held) await enqueue("run.advance", { runId: r.id });
    return held.length;
  };

  app.post("/internal/ops/tenants/:id/suspend", { ...opts, schema: { ...opts.schema, params: idParam, body: z.object({ reason }) } }, async (req) =>
    ops(async () => {
      const ws = await findWs(req.params.id);
      if (ws.status === "pending_deletion") throw conflict("This client is scheduled for deletion; cancel the deletion first");
      await db.update(workspaces).set({ status: "suspended", statusReason: req.body.reason }).where(eq(workspaces.id, ws.id));
      forgetWorkspaceStatus(ws.id);
      await tenantAudit(ws.id, req, "workspace.suspended", req.body.reason);
      await log(req, "tenant.suspended", { workspaceId: ws.id, target: ws.name, payload: req.body });
      return { status: "suspended" };
    }),
  );

  app.post("/internal/ops/tenants/:id/reactivate", { ...opts, schema: { ...opts.schema, params: idParam, body: z.object({ reason }) } }, async (req) =>
    ops(async () => {
      const ws = await findWs(req.params.id);
      if (ws.status === "pending_deletion") throw conflict("This client is scheduled for deletion; cancel the deletion first");
      await db.update(workspaces).set({ status: "active", statusReason: null }).where(eq(workspaces.id, ws.id));
      forgetWorkspaceStatus(ws.id);
      const resumed = await resumeHeld(ws.id);
      await tenantAudit(ws.id, req, "workspace.reactivated", req.body.reason);
      await log(req, "tenant.reactivated", { workspaceId: ws.id, target: ws.name, payload: { ...req.body, resumedRuns: resumed } });
      return { status: "active", resumedRuns: resumed };
    }),
  );

  /** Suspends the client and deletes everything after 30 days (the daily purge job). */
  app.post("/internal/ops/tenants/:id/schedule-deletion", { ...opts, schema: { ...opts.schema, params: idParam, body: z.object({ reason, days: z.number().int().min(1).max(90).default(30) }) } }, async (req) =>
    ops(async () => {
      const ws = await findWs(req.params.id);
      const when = new Date(Date.now() + req.body.days * DAY);
      await db.update(workspaces).set({ status: "pending_deletion", statusReason: req.body.reason, deletionScheduledAt: when }).where(eq(workspaces.id, ws.id));
      forgetWorkspaceStatus(ws.id);
      await tenantAudit(ws.id, req, "workspace.deletion_scheduled", `${when.toISOString().slice(0, 10)} · ${req.body.reason}`);
      await log(req, "tenant.deletion_scheduled", { workspaceId: ws.id, target: ws.name, payload: { reason: req.body.reason, at: when.toISOString() } });
      return { status: "pending_deletion", deletionScheduledAt: when.toISOString() };
    }),
  );

  app.post("/internal/ops/tenants/:id/cancel-deletion", { ...opts, schema: { ...opts.schema, params: idParam, body: z.object({ reason }) } }, async (req) =>
    ops(async () => {
      const ws = await findWs(req.params.id);
      if (ws.status !== "pending_deletion") throw conflict("This client isn't scheduled for deletion");
      // Restored suspended: someone reactivates it deliberately.
      await db.update(workspaces).set({ status: "suspended", statusReason: `Deletion cancelled: ${req.body.reason}`, deletionScheduledAt: null }).where(eq(workspaces.id, ws.id));
      forgetWorkspaceStatus(ws.id);
      await tenantAudit(ws.id, req, "workspace.deletion_cancelled", req.body.reason);
      await log(req, "tenant.deletion_cancelled", { workspaceId: ws.id, target: ws.name, payload: req.body });
      return { status: "suspended" };
    }),
  );

  // ─── Tenant admin: members, Workers, integrations, security, billing, exports, audit ───

  await tenantAdminOpsRoutes(app, { opts, actor, by, log, tenantAudit, findWs, ops, reason });

  // ─── Users ───

  app.post("/internal/ops/users/:id/:action", { ...opts, schema: { ...opts.schema, params: z.object({ id: z.string(), action: z.enum(["sign-out", "reset-mfa", "block", "unblock"]) }), body: z.object({ reason }) } }, async (req) =>
    ops(async () => {
      const [u] = await db.select().from(users).where(eq(users.id, req.params.id));
      assertFound(u, "User");
      const r = req.body.reason;
      switch (req.params.action) {
        case "sign-out":
          await revokeAllSessions(u.id);
          break;
        case "reset-mfa":
          await db.update(users).set({ mfaEnabled: false, totpSecretEnc: null, totpPendingEnc: null, totpLastStep: null, mfaEnrolledAt: null, recoveryCodes: [], recoveryCodesAt: null }).where(eq(users.id, u.id));
          await revokeAllSessions(u.id);
          await sendEmail({ to: u.email, subject: "Your Medha 2-step verification was reset", text: `Hi ${u.name},\n\nMedha support reset 2-step verification on your account (${r}). Sign in and set it up again. If you didn't ask for this, reply to this email right away.` }).catch(() => false);
          break;
        case "block":
          await db.update(users).set({ blockedAt: new Date(), blockedReason: r }).where(eq(users.id, u.id));
          await revokeAllSessions(u.id);
          break;
        case "unblock":
          await db.update(users).set({ blockedAt: null, blockedReason: null }).where(eq(users.id, u.id));
          break;
      }
      await log(req, `user.${req.params.action.replace("-", "_")}`, { target: u.email, payload: req.body });
      return { ok: true };
    }),
  );

  // ─── Announcements ───

  const target = z.object({ kind: z.enum(["all", "plans", "regions", "clients"]), plans: z.array(z.string().max(40)).max(10).optional(), regions: z.array(z.string().max(60)).max(10).optional(), clientIds: z.array(z.string().max(64)).max(500).optional() });
  app.post(
    "/internal/ops/announcements",
    { ...opts, schema: { ...opts.schema, body: z.object({ title: z.string().trim().min(3).max(140), body: z.string().max(2000).default(""), level: z.enum(["info", "warning", "critical"]).default("info"), target: target.default({ kind: "all" }), dismissible: z.boolean().default(true), startsAt: z.string().datetime().optional(), endsAt: z.string().datetime().nullable().optional() }) } },
    async (req, reply) =>
      ops(async () => {
        const b = req.body;
        const startsAt = b.startsAt ? new Date(b.startsAt) : new Date();
        const endsAt = b.endsAt ? new Date(b.endsAt) : null;
        if (endsAt && endsAt <= startsAt) throw badRequest("The end must be after the start");
        const [a] = await db.insert(announcements).values({ id: newId("ann"), title: b.title, body: b.body, level: b.level, target: b.target, dismissible: b.dismissible, startsAt, endsAt, createdBy: actor(req).email }).returning();
        await log(req, "announcement.created", { target: a.title });
        return reply.status(201).send(a);
      }),
  );
  app.post("/internal/ops/announcements/:id/end", { ...opts, schema: { ...opts.schema, params: idParam } }, async (req) =>
    ops(async () => {
      const [a] = await db.update(announcements).set({ endsAt: new Date() }).where(eq(announcements.id, req.params.id)).returning();
      assertFound(a, "Announcement");
      await log(req, "announcement.ended", { target: a.title });
      return { ok: true };
    }),
  );
  app.delete("/internal/ops/announcements/:id", { ...opts, schema: { ...opts.schema, params: idParam } }, async (req, reply) =>
    ops(async () => {
      const [a] = await db.delete(announcements).where(eq(announcements.id, req.params.id)).returning();
      assertFound(a, "Announcement");
      await log(req, "announcement.deleted", { target: a.title });
      return reply.status(204).send();
    }),
  );

  // ─── Invoices ───

  app.post("/internal/ops/invoices/:id/:action", { ...opts, schema: { ...opts.schema, params: z.object({ id: z.string(), action: z.enum(["mark-paid", "void", "resend"]) }), body: z.object({ reason: z.string().trim().max(300).optional() }).default({}) } }, async (req) =>
    ops(async () => {
      const [inv] = await db.select().from(invoices).where(eq(invoices.id, req.params.id));
      assertFound(inv, "Invoice");
      const r = req.body.reason?.trim() || null;
      if (req.params.action === "mark-paid") {
        if (inv.status !== "due") throw conflict(`This invoice is already ${inv.status}`);
        await db.update(invoices).set({ status: "paid", paidAt: new Date(), providerRef: inv.providerRef ?? (r ? `manual:${inv.id}:${r.slice(0, 80)}` : null) }).where(eq(invoices.id, inv.id));
        // Paying the subscription invoice clears a past-due subscription.
        if (inv.kind === "subscription") await db.update(subscriptions).set({ status: "active", updatedAt: new Date() }).where(and(eq(subscriptions.workspaceId, inv.workspaceId), eq(subscriptions.status, "past_due")));
        await tenantAudit(inv.workspaceId, req, "billing.invoice_paid", `${inv.number}${r ? ` · ${r}` : ""}`);
      } else if (req.params.action === "void") {
        if (inv.status === "paid") throw conflict("A paid invoice can't be voided; issue a credit note instead");
        if (inv.status === "void") throw conflict("This invoice is already void");
        if (!r || r.length < 3) throw badRequest("Give a reason for voiding the invoice");
        await db.update(invoices).set({ status: "void" }).where(eq(invoices.id, inv.id));
        await tenantAudit(inv.workspaceId, req, "billing.invoice_voided", `${inv.number} · ${r}`);
      } else {
        if (inv.status === "void") throw conflict("A void invoice can't be sent");
        const owners = await db.select({ email: memberships.email }).from(memberships).where(and(eq(memberships.workspaceId, inv.workspaceId), inArray(memberships.role, ["owner", "admin"]), inArray(memberships.status, ["active", "invited"])));
        const to = (inv.buyer as Record<string, string>).email || owners[0]?.email;
        if (!to) throw conflict("This client has no billing email or active owner");
        const sent = await sendEmail({ to, subject: `Medha invoice ${inv.number}`, text: `Hello,\n\nInvoice ${inv.number} for ${inv.currency} ${inv.total.toFixed(2)} is ${inv.status === "paid" ? "paid — thank you" : `due${inv.dueAt ? ` on ${inv.dueAt.toISOString().slice(0, 10)}` : ""}`}. Download it from Settings → Billing in Medha.\n\nMedha billing` }).catch(() => false);
        await log(req, "invoice.resent", { workspaceId: inv.workspaceId, target: inv.number, payload: { to, sent } });
        return { ok: true, sent };
      }
      await log(req, `invoice.${req.params.action.replace("-", "_")}`, { workspaceId: inv.workspaceId, target: inv.number, payload: req.body });
      return { ok: true };
    }),
  );

  // ─── Feature flags ───

  const keyParam = z.object({ key: z.string().regex(/^[a-z0-9_.-]{2,64}$/) });
  app.put("/internal/ops/flags/:key", { ...opts, schema: { ...opts.schema, params: keyParam, body: z.object({ defaultOn: z.boolean(), description: z.string().max(300).optional(), reason }) } }, async (req) =>
    ops(async () => {
      const [cur] = await db.select().from(featureFlags).where(eq(featureFlags.key, req.params.key));
      const description = req.body.description ?? cur?.description ?? "";
      await db.insert(featureFlags).values({ key: req.params.key, description, defaultOn: req.body.defaultOn, updatedBy: actor(req).email, updatedAt: new Date() }).onConflictDoUpdate({ target: featureFlags.key, set: { defaultOn: req.body.defaultOn, description, updatedBy: actor(req).email, updatedAt: new Date() } });
      forgetControls();
      await log(req, "flag.default_set", { target: `${req.params.key} = ${req.body.defaultOn}`, payload: req.body });
      return { ok: true };
    }),
  );
  const overrideParams = keyParam.extend({ workspaceId: z.string().min(1).max(64) });
  app.put("/internal/ops/flags/:key/overrides/:workspaceId", { ...opts, schema: { ...opts.schema, params: overrideParams, body: z.object({ value: z.boolean(), reason }) } }, async (req) =>
    ops(async () => {
      const [f] = await db.select().from(featureFlags).where(eq(featureFlags.key, req.params.key));
      if (!f) throw notFound("Flag");
      const ws = await findWs(req.params.workspaceId);
      const row = { key: f.key, workspaceId: ws.id, value: req.body.value, reason: req.body.reason, setBy: actor(req).email, setAt: new Date() };
      await db.insert(featureFlagOverrides).values(row).onConflictDoUpdate({ target: [featureFlagOverrides.key, featureFlagOverrides.workspaceId], set: { value: row.value, reason: row.reason, setBy: row.setBy, setAt: row.setAt } });
      forgetControls();
      await log(req, "flag.override_set", { workspaceId: ws.id, target: `${f.key} = ${req.body.value}`, payload: req.body });
      return { ok: true };
    }),
  );
  app.delete("/internal/ops/flags/:key/overrides/:workspaceId", { ...opts, schema: { ...opts.schema, params: overrideParams, querystring: z.object({ reason }) } }, async (req, reply) =>
    ops(async () => {
      const [gone] = await db.delete(featureFlagOverrides).where(and(eq(featureFlagOverrides.key, req.params.key), eq(featureFlagOverrides.workspaceId, req.params.workspaceId))).returning();
      if (!gone) throw notFound("Override");
      forgetControls();
      await log(req, "flag.override_removed", { workspaceId: req.params.workspaceId, target: req.params.key, payload: req.query });
      return reply.status(204).send();
    }),
  );

  // ─── Kill switches ───

  app.post(
    "/internal/ops/kill-switches",
    { ...opts, schema: { ...opts.schema, body: z.object({ kind: z.enum(["pause_workers", "disable_connector", "force_reauth", "maintenance_banner"]), target: z.string().trim().min(1).max(64).nullable().default(null), reason, message: z.string().trim().max(500).nullable().default(null), durationHours: z.number().int().min(1).max(72) }) } },
    async (req, reply) =>
      ops(async () => {
        const b = req.body;
        if ((b.kind === "disable_connector" || b.kind === "force_reauth") && !b.target) throw badRequest("Choose the app this applies to");
        if (b.kind === "maintenance_banner" && !b.message) throw badRequest("Write the banner message");
        if (b.kind === "pause_workers" && b.target) await findWs(b.target);
        const now = new Date();
        const [k] = await db.insert(killSwitches).values({ id: newId("ks"), kind: b.kind, target: b.target, reason: b.reason, message: b.message, activatedBy: actor(req).email, activatedAt: now, expiresAt: new Date(now.getTime() + b.durationHours * 3_600_000) }).returning();
        forgetControls();
        let affected = 0;
        if (b.kind === "force_reauth") {
          const rows = await db.update(connections).set({ status: "expired", statusDetail: `Reconnect required by Medha: ${b.reason}` }).where(and(eq(connections.appId, b.target!), eq(connections.status, "healthy"))).returning({ ws: connections.workspaceId });
          affected = rows.length;
          for (const ws of new Set(rows.map((r) => r.ws))) await notify({ workspaceId: ws, appId: b.target!, title: `Reconnect ${b.target} — Medha asked every workspace to sign in to it again`, meta: b.reason, href: "/integrations", minRole: "admin" }).catch(() => {});
        }
        await log(req, "killswitch.activated", { workspaceId: b.kind === "pause_workers" ? b.target : null, target: `${b.kind}${b.target ? ` · ${b.target}` : ""}`, payload: { ...b, affected } });
        return reply.status(201).send({ ...k, affected });
      }),
  );
  app.post("/internal/ops/kill-switches/:id/lift", { ...opts, schema: { ...opts.schema, params: idParam, body: z.object({ reason }) } }, async (req) =>
    ops(async () => {
      const [k] = await db.update(killSwitches).set({ liftedAt: new Date(), liftedBy: actor(req).email }).where(and(eq(killSwitches.id, req.params.id), isNull(killSwitches.liftedAt))).returning();
      if (!k) throw notFound("Active kill switch");
      forgetControls();
      const resumed = k.kind === "pause_workers" ? await resumeHeld(k.target) : 0;
      await log(req, "killswitch.lifted", { workspaceId: k.kind === "pause_workers" ? k.target : null, target: `${k.kind}${k.target ? ` · ${k.target}` : ""}`, payload: { ...req.body, resumedRuns: resumed } });
      return { ok: true, resumedRuns: resumed };
    }),
  );

  // ─── Support access ───

  app.post(
    "/internal/ops/tenants/:id/support-grants",
    { ...opts, schema: { ...opts.schema, params: idParam, body: z.object({ reason: z.string().trim().min(10).max(500), hours: z.number().int().min(1).max(8) }) } },
    async (req, reply) =>
      ops(async () => {
        const ws = await findWs(req.params.id);
        const policy = String(ws.settings["support.access"] ?? "ask");
        if (policy === "never") throw new AppError(403, "support_access_disabled", "This client doesn't allow Medha support access");
        const auto = policy === "always";
        const now = new Date();
        const a = actor(req);
        const [g] = await db
          .insert(supportGrants)
          .values({ id: newId("sup"), workspaceId: ws.id, staffUserId: a.id, staffName: a.name, staffEmail: a.email, reason: req.body.reason, hours: req.body.hours, status: auto ? "active" : "requested", decidedBy: auto ? "standing consent" : null, decidedAt: auto ? now : null, expiresAt: auto ? new Date(now.getTime() + req.body.hours * 3_600_000) : null })
          .returning();
        await tenantAudit(ws.id, req, auto ? "support.access_granted" : "support.access_requested", `${req.body.hours}h · ${req.body.reason}`);
        if (!auto) await notify({ workspaceId: ws.id, appId: "anvita", title: `Medha Support asks for ${req.body.hours}h read-only access: ${req.body.reason}`, meta: "Settings → Security → Support access", href: "/settings/security", minRole: "owner" }).catch(() => {});
        await log(req, auto ? "support.granted" : "support.requested", { workspaceId: ws.id, target: ws.name, payload: req.body });
        return reply.status(201).send({ ...g, policy });
      }),
  );

  const ownGrant = async (req: FastifyRequest, id: string) => {
    const [g] = await db.select().from(supportGrants).where(eq(supportGrants.id, id));
    assertFound(g, "Support session");
    if (g.staffUserId !== actor(req).id) throw forbidden("This support session belongs to someone else");
    return g;
  };

  /** A short-lived, read-only token for the client app, scoped to the grant's workspace. */
  app.post("/internal/ops/support-grants/:id/token", { ...opts, schema: { ...opts.schema, params: idParam } }, async (req) =>
    ops(async () => {
      const g = await ownGrant(req, req.params.id);
      if (g.status === "requested") throw conflict("The client hasn't approved this request yet");
      if (g.status !== "active" || g.endedAt || !g.expiresAt || g.expiresAt < new Date()) throw conflict("This support session isn't active any more");
      const accessToken = await signSupportToken({ staffId: g.staffUserId, workspaceId: g.workspaceId, grantId: g.id, expiresAt: g.expiresAt });
      await tenantAudit(g.workspaceId, req, "support.session_started", g.reason);
      await log(req, "support.session_started", { workspaceId: g.workspaceId, target: g.id });
      return { accessToken, workspaceId: g.workspaceId, expiresAt: g.expiresAt.toISOString(), clientAppUrl: config.WEB_URL };
    }),
  );

  app.post("/internal/ops/support-grants/:id/end", { ...opts, schema: { ...opts.schema, params: idParam } }, async (req) =>
    ops(async () => {
      const g = await ownGrant(req, req.params.id);
      if (g.endedAt || ["denied", "revoked", "expired"].includes(g.status)) return { ok: true };
      const now = new Date();
      await db.update(supportGrants).set(g.status === "requested" ? { status: "revoked", decidedBy: actor(req).name, decidedAt: now, endedAt: now } : { endedAt: now, expiresAt: now }).where(eq(supportGrants.id, g.id));
      await tenantAudit(g.workspaceId, req, "support.session_ended", g.reason);
      await log(req, "support.session_ended", { workspaceId: g.workspaceId, target: g.id });
      return { ok: true };
    }),
  );
};
