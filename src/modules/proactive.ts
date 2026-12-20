import { assertFlag, flagOn } from "../services/controls.js";
import { and, desc, eq } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { db } from "../db/client.js";
import { automationSuggestions } from "../db/schema.js";
import { assertFound, badRequest } from "../lib/errors.js";
import { auth } from "../plugins/auth.js";
import { audit } from "../services/audit.js";
import { monthUsage, spendLimits } from "../services/credits.js";
import { mineWorkspace } from "../services/suggestions.js";

const serialize = (s: typeof automationSuggestions.$inferSelect) => ({
  id: s.id,
  title: s.title,
  evidence: s.evidence,
  prompt: s.prompt,
  examples: s.examples,
  apps: s.apps,
  templateId: s.templateId,
  occurrences: s.occurrences,
  status: s.status,
  createdAt: s.createdAt.toISOString(),
});

/** Suggested automations (the proactive engine) and the workspace's spend limits. */
export const proactiveRoutes: FastifyPluginAsyncZod = async (app) => {
  const tags = ["proactive"];

  app.get("/suggestions", { preHandler: app.authorize("workspace:read"), schema: { tags } }, async (req) => (!(await flagOn(auth(req).workspaceId, "proactive_suggestions")) ? { data: [] } : {
    data: (await db.select().from(automationSuggestions).where(and(eq(automationSuggestions.workspaceId, auth(req).workspaceId), eq(automationSuggestions.status, "open"))).orderBy(desc(automationSuggestions.occurrences)).limit(10)).map(serialize),
  }));

  /** Look for new patterns now (also runs daily for every workspace). */
  app.post("/suggestions/refresh", { preHandler: app.authorize("workers:write"), config: { rateLimit: { max: 6, timeWindow: "1 minute" } }, schema: { tags } }, async (req) => {
    await assertFlag(auth(req).workspaceId, "proactive_suggestions", "Suggestions");
    return { created: await mineWorkspace(auth(req).workspaceId) };
  });

  app.post("/suggestions/:id/:action", { preHandler: app.authorize("workers:write"), schema: { tags, params: z.object({ id: z.string(), action: z.enum(["accept", "dismiss"]) }) } }, async (req) => {
    const a = auth(req);
    const [s] = await db.select().from(automationSuggestions).where(and(eq(automationSuggestions.id, req.params.id), eq(automationSuggestions.workspaceId, a.workspaceId)));
    assertFound(s, "Suggestion");
    if (s.status !== "open") throw badRequest(`Already ${s.status}`);
    const [u] = await db.update(automationSuggestions).set({ status: req.params.action === "accept" ? "accepted" : "dismissed", decidedBy: a.userName, updatedAt: new Date() }).where(eq(automationSuggestions.id, s.id)).returning();
    await audit({ workspaceId: a.workspaceId, actor: a.userName, actorId: a.userId, action: `suggestion.${u.status}`, target: s.title, ip: req.ip });
    return serialize(u);
  });

  app.get("/billing/limits", { preHandler: app.authorize("workspace:read"), schema: { tags } }, async (req) => {
    const ws = auth(req).workspaceId;
    const [limits, used] = await Promise.all([spendLimits(ws), monthUsage(ws)]);
    return { ...limits, usedThisMonth: used, remainingThisMonth: limits.monthlyCap ? Math.max(0, limits.monthlyCap - used) : null };
  });
};
