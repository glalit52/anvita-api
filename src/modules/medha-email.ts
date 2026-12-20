import { eq } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { workspaces } from "../db/schema.js";
import { badRequest } from "../lib/errors.js";
import { safeEqual } from "../lib/crypto.js";
import { auth } from "../plugins/auth.js";
import { parseInbound } from "../channels/email.js";
import { firstDelivery } from "../channels/common.js";
import { handleMedhaEmail, medhaAddress, recipientsOf, startMedhaEmailRun } from "../channels/medha-email.js";
import { audit } from "../services/audit.js";

const tags = ["channels"];

export const medhaEmailRoutes: FastifyPluginAsyncZod = async (app) => {
  /** Medha's address for this workspace and whether inbound mail is set up on this deployment. */
  app.get("/medha-email", { preHandler: app.authorize("workspace:read"), schema: { tags } }, async (req) => {
    const [ws] = await db.select({ slug: workspaces.slug, settings: workspaces.settings }).from(workspaces).where(eq(workspaces.id, auth(req).workspaceId));
    const s = (ws?.settings ?? {}) as Record<string, unknown>;
    return { address: medhaAddress(ws!.slug), enabled: s["medhaEmail.enabled"] !== false, inboundConfigured: !!config.MEDHA_EMAIL_WEBHOOK_SECRET, emailConfigured: !!config.RESEND_API_KEY };
  });

  /** Runs the same pipeline as a real email from you: opens a conversation and Medha answers (by email too, when email is configured). */
  app.post("/medha-email/test", { preHandler: app.authorize("chat:write"), schema: { tags, body: z.object({}).passthrough().default({}) } }, async (req, reply) => {
    const a = auth(req);
    if (!a.userId || !a.email) throw badRequest("Send the test while signed in as a person, not with an API key");
    const [ws] = await db.select({ slug: workspaces.slug, settings: workspaces.settings }).from(workspaces).where(eq(workspaces.id, a.workspaceId));
    if ((ws?.settings as Record<string, unknown>)?.["medhaEmail.enabled"] === false) throw badRequest("Turn on Medha's email first");
    const r = await startMedhaEmailRun(
      a.workspaceId,
      { from: a.email.toLowerCase(), fromName: a.userName, subject: "Test from the Medha email settings", text: "This is a test of Medha's email address. Reply with a one-line confirmation that you received it and what you can do over email.", messageId: null },
      { userId: a.userId, name: a.userName, email: a.email.toLowerCase(), role: a.role },
    );
    await audit({ workspaceId: a.workspaceId, actor: a.userName, actorId: a.userId, action: "medha_email.tested", target: medhaAddress(ws!.slug), ip: req.ip });
    return reply.status(202).send({ ...r, address: medhaAddress(ws!.slug), replyByEmail: !!config.RESEND_API_KEY });
  });
};

/** One webhook for every workspace's Medha address; the provider posts all mail for the domain here. */
export const medhaEmailHookRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 10 * 1024 * 1024 }, (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(String(body)))));

  app.post("/hooks/medha-email/:secret", { schema: { hide: true, params: z.object({ secret: z.string() }) }, config: { rateLimit: false, tenant: false } }, async (req, reply) => {
    if (!config.MEDHA_EMAIL_WEBHOOK_SECRET || !safeEqual(req.params.secret, config.MEDHA_EMAIL_WEBHOOK_SECRET)) return reply.status(404).send({ error: { code: "not_found", message: "Not found" } });
    let body = (req.body ?? {}) as Record<string, unknown>;
    if (req.isMultipart()) {
      body = {};
      for await (const part of req.parts()) if (part.type === "field") body[part.fieldname] = part.value;
    }
    const mail = parseInbound(body);
    if (!mail) return reply.status(400).send({ error: { code: "bad_request", message: "No sender in the payload" } });
    // Providers retry; the Message-Id makes the delivery idempotent.
    if (mail.messageId && !(await firstDelivery(`medha-email:${mail.messageId}`))) return { ignored: "duplicate" };
    return handleMedhaEmail(mail, recipientsOf(body));
  });
};
