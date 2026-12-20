import { and, desc, eq, gte, isNull, lt, or } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { db, withoutTenant } from "../db/client.js";
import { announcements, supportGrants, workspaces } from "../db/schema.js";
import { assertFound, badRequest, forbidden } from "../lib/errors.js";
import { auth } from "../plugins/auth.js";
import { audit } from "../services/audit.js";
import { flagsFor, maintenanceBanners } from "../services/controls.js";
import { platformLog } from "../services/platform.js";

/**
 * Client-app side of what the Anvita console controls: support access requests (owners approve,
 * deny or revoke them), platform announcements and maintenance banners, and the feature flags
 * in effect for the workspace.
 */

/** The tenant side of support access: see, approve, deny and revoke Anvita support grants. */
export const supportAccessRoutes: FastifyPluginAsyncZod = async (app) => {
  const tags = ["security"];
  app.get("/workspace/support-access", { preHandler: app.authorize("workspace:read"), schema: { tags } }, async (req) => {
    const a = auth(req);
    const rows = await db.select().from(supportGrants).where(eq(supportGrants.workspaceId, a.workspaceId)).orderBy(desc(supportGrants.createdAt)).limit(50);
    const now = new Date();
    return { data: rows.map((g) => ({ id: g.id, staffName: g.staffName, reason: g.reason, hours: g.hours, status: g.endedAt && g.status === "active" ? "ended" : g.status === "active" && g.expiresAt && g.expiresAt < now ? "expired" : g.status, decidedBy: g.decidedBy, expiresAt: g.expiresAt?.toISOString() ?? null, endedAt: g.endedAt?.toISOString() ?? null, createdAt: g.createdAt.toISOString() })) };
  });
  app.post("/workspace/support-access/:id/:action", { preHandler: app.authorize("workspace:manage"), schema: { tags, params: z.object({ id: z.string(), action: z.enum(["approve", "deny", "revoke"]) }) } }, async (req) => {
    const a = auth(req);
    if (a.role !== "owner" && req.params.action === "approve") throw forbidden("Only owners can approve support access");
    const [g] = await db.select().from(supportGrants).where(and(eq(supportGrants.id, req.params.id), eq(supportGrants.workspaceId, a.workspaceId)));
    assertFound(g, "Support request");
    const now = new Date();
    if (g.endedAt && req.params.action !== "deny") throw badRequest("Anvita already ended this session");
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


/** Announcements and maintenance banners for the signed-in user's workspace, plus its feature flags. */
export const platformNoticeRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get("/announcements", { preHandler: app.authenticateUser, schema: { tags: ["platform"] } }, async (req) => {
    const a = auth(req);
    const now = new Date();
    const [rows, banners, ws] = await withoutTenant(() =>
      Promise.all([
        db.select().from(announcements).where(and(lt(announcements.startsAt, new Date(now.getTime() + 1000)), or(isNull(announcements.endsAt), gte(announcements.endsAt, now)))).orderBy(desc(announcements.createdAt)).limit(20),
        maintenanceBanners(),
        a.workspaceId ? db.select({ id: workspaces.id, plan: workspaces.plan, region: workspaces.region }).from(workspaces).where(eq(workspaces.id, a.workspaceId)).then((r) => r[0]) : Promise.resolve(undefined),
      ]),
    );
    const shown = rows.filter((x) => {
      const t = x.target;
      if (!t || t.kind === "all") return true;
      if (!ws) return false;
      if (t.kind === "plans") return (t.plans ?? []).some((p) => p.toLowerCase() === ws.plan.toLowerCase());
      if (t.kind === "regions") return (t.regions ?? []).includes(ws.region);
      return (t.clientIds ?? []).includes(ws.id);
    });
    return {
      data: [
        ...banners.map((k) => ({ id: k.id, title: k.message ?? "Anvita is under maintenance", body: "", level: "critical" as const, dismissible: false, endsAt: k.expiresAt.toISOString() })),
        ...shown.slice(0, 5).map((x) => ({ id: x.id, title: x.title, body: x.body, level: x.level, dismissible: x.dismissible, endsAt: x.endsAt?.toISOString() ?? null })),
      ],
    };
  });

  app.get("/workspace/flags", { preHandler: app.authorize("workspace:read"), schema: { tags: ["workspace"] } }, async (req) => ({ flags: await flagsFor(auth(req).workspaceId) }));
};
