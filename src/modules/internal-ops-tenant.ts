import { and, asc, desc, eq, ne, sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { SYSTEM_APPS } from "../catalog/index.js";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { apiKeys, channelEndpoints, connections, customApis, mcpServers, memberships, policies, runs, ssoConfigs, webhookDeliveries, webhooks, workerVersions, workers, workspaceExports, workspaces } from "../db/schema.js";
import { AppError, assertFound, conflict } from "../lib/errors.js";
import { newId, randomString } from "../lib/ids.js";
import { sha256 } from "../lib/crypto.js";
import { enqueue } from "../jobs/queue.js";
import { verifyAuditChain } from "../services/audit.js";
import { vectorsReady } from "../services/embeddings.js";
import { sendEmail } from "../services/email.js";
import { publish } from "../services/events.js";
import { saveApiKey } from "../services/model-settings.js";
import { notify } from "../services/notifications.js";
import { assertLimit, planById, type PlanId } from "../services/plans.js";
import { cancelRun } from "../services/runs.js";
import { serializeConnection } from "../services/serializers.js";
import { revokeAllSessions } from "../services/sessions.js";
import { cancelSubscription, getSubscription, resumeSubscription } from "../services/subscriptions.js";
import { EXPORT_ATTEMPTS, EXPORT_JOB, serializeExport } from "../services/workspace-exports.js";

/**
 * Tenant admin over the internal ops API (/v1/internal/ops/tenants/:id/…): what a client's own
 * workspace admin can do, done by Anvita staff from the console. Registered by internalOpsRoutes,
 * so the service token, IP allowlist and X-Ops-Actor checks apply. Every target is looked up
 * inside the tenant (another workspace's id is a 404), every write takes a reason, is recorded in
 * the client's audit trail as "Medha · name", and tells the workspace's admins.
 */

type App = Parameters<FastifyPluginAsyncZod>[0];
type Workspace = typeof workspaces.$inferSelect;

export interface OpsHelpers {
  opts: { config: { tenant: false; rateLimit: false }; schema: { hide: true } };
  actor: (req: FastifyRequest) => { id: string; email: string; name: string; role: string };
  by: (req: FastifyRequest) => string;
  log: (req: FastifyRequest, action: string, o?: { workspaceId?: string | null; target?: string; payload?: unknown }) => Promise<unknown>;
  tenantAudit: (workspaceId: string, req: FastifyRequest, action: string, target: string) => Promise<unknown>;
  findWs: (id: string) => Promise<Workspace>;
  ops: <T>(fn: () => Promise<T>) => Promise<T>;
  reason: z.ZodString;
}

/** Roles staff may give; ownership only moves by transfer. */
const ASSIGNABLE = z.enum(["admin", "builder", "member", "viewer"]);
const INVITE_DAYS = 14;

export async function tenantAdminOpsRoutes(app: App, h: OpsHelpers) {
  const { opts, actor, by, log, tenantAudit, findWs, ops, reason } = h;
  const id = z.string().min(1).max(64);
  const body = z.object({ reason });

  /** Writes are refused while the workspace waits to be purged (exports are still allowed). */
  const writable = async (wsId: string) => {
    const ws = await findWs(wsId);
    if (ws.status === "pending_deletion") throw conflict("This client is scheduled for deletion; cancel the deletion first");
    return ws;
  };

  /** The client's audit trail, a notification to its admins, and the platform log. */
  const record = async (req: FastifyRequest, ws: Workspace, why: string, a: { action: string; target: string; title: string; href: string; audited?: boolean }) => {
    if (!a.audited) await tenantAudit(ws.id, req, a.action, `${a.target} · ${why}`);
    await notify({ workspaceId: ws.id, appId: "anvita", title: `Medha support ${a.title}`, meta: why, href: a.href, minRole: "admin" }).catch(() => {});
    await log(req, `tenant.${a.action}`, { workspaceId: ws.id, target: `${ws.name} · ${a.target}`, payload: { reason: why } });
  };

  /** The client's own seat limit (members + pending invites), as a 409 the console can show. */
  const assertSeat = async (wsId: string) => {
    try {
      await assertLimit(wsId, "members");
    } catch (e) {
      if (!(e instanceof AppError) || e.code !== "plan_limit") throw e;
      const d = e.details as { max: number; plan: PlanId; upgradeTo?: string };
      throw new AppError(409, "plan_limit", `No seats left: this client's ${planById[d.plan]?.name ?? d.plan} plan includes ${d.max} members and every seat is taken (pending invites count). Change their plan or remove someone first.`, e.details);
    }
  };

  const member = async (wsId: string, memberId: string) => assertFound((await db.select().from(memberships).where(and(eq(memberships.id, memberId), eq(memberships.workspaceId, wsId))))[0], "Member");

  const sendInvite = async (ws: Workspace, m: { name: string; email: string; role: string }, link: string, req: FastifyRequest) =>
    sendEmail({ to: m.email, subject: `You're invited to ${ws.name} on Medha`, text: `Hi ${m.name},\n\nYou've been invited to join ${ws.name} on Medha as ${m.role}.\n\nAccept the invite: ${link}\n\nThis link expires in ${INVITE_DAYS} days.` }, req.log).catch((err) => {
      req.log.warn({ err }, "invite email failed");
      return false;
    });

  // ─── Members ───

  app.post(
    "/internal/ops/tenants/:id/members",
    { ...opts, schema: { ...opts.schema, params: z.object({ id }), body: z.object({ name: z.string().trim().min(1).max(100), email: z.string().trim().toLowerCase().email(), role: ASSIGNABLE, reason }) } },
    async (req, reply) =>
      ops(async () => {
        const ws = await writable(req.params.id);
        const b = req.body;
        const [dup] = await db.select({ id: memberships.id }).from(memberships).where(and(eq(memberships.workspaceId, ws.id), sql`lower(${memberships.email}) = ${b.email}`));
        if (dup) throw conflict("This person is already a member or invited");
        await assertSeat(ws.id);
        const token = `inv_${randomString(40)}`;
        const [m] = await db.insert(memberships).values({ id: newId("mem"), workspaceId: ws.id, email: b.email, name: b.name, role: b.role, status: "invited", inviteTokenHash: sha256(token), invitedBy: actor(req).email }).returning();
        const inviteLink = `${config.WEB_URL}/invite/${token}`;
        const emailSent = await sendInvite(ws, m, inviteLink, req);
        await record(req, ws, b.reason, { action: "member.invited", target: `${b.email} as ${b.role}`, title: `invited ${b.email} as ${b.role}`, href: "/settings/members" });
        return reply.status(201).send({ id: m.id, inviteLink, emailSent });
      }),
  );

  app.patch("/internal/ops/tenants/:id/members/:memberId", { ...opts, schema: { ...opts.schema, params: z.object({ id, memberId: id }), body: z.object({ role: ASSIGNABLE, reason }) } }, async (req) =>
    ops(async () => {
      const ws = await writable(req.params.id);
      const m = await member(ws.id, req.params.memberId);
      if (m.role === "owner") throw conflict("The owner's role can't be changed; transfer ownership first");
      if (m.role === req.body.role) throw conflict(`${m.email} is already ${m.role}`);
      await db.update(memberships).set({ role: req.body.role }).where(eq(memberships.id, m.id));
      await record(req, ws, req.body.reason, { action: "member.role_changed", target: `${m.email} → ${req.body.role}`, title: `changed ${m.email}'s role to ${req.body.role}`, href: "/settings/members" });
      return { ok: true, role: req.body.role };
    }),
  );

  app.post(
    "/internal/ops/tenants/:id/members/:memberId/:action",
    { ...opts, schema: { ...opts.schema, params: z.object({ id, memberId: id, action: z.enum(["deactivate", "reactivate", "remove", "resend-invite", "sign-out"]) }), body } },
    async (req) =>
      ops(async () => {
        const ws = await writable(req.params.id);
        const m = await member(ws.id, req.params.memberId);
        const why = req.body.reason;
        const href = "/settings/members";
        switch (req.params.action) {
          case "deactivate": {
            if (m.role === "owner") throw conflict("The owner can't be deactivated; transfer ownership first");
            if (m.status === "suspended") throw conflict(`${m.email} is already deactivated`);
            // Access is checked against the membership on every request, so this takes effect at once.
            await db.update(memberships).set({ status: "suspended" }).where(eq(memberships.id, m.id));
            await record(req, ws, why, { action: "member.deactivated", target: m.email, title: `deactivated ${m.email}`, href });
            return { ok: true, status: "suspended" };
          }
          case "reactivate": {
            if (m.status !== "suspended") throw conflict(`${m.email} isn't deactivated`);
            await assertSeat(ws.id);
            const status = m.userId ? "active" : "invited";
            await db.update(memberships).set({ status }).where(eq(memberships.id, m.id));
            await record(req, ws, why, { action: "member.reactivated", target: m.email, title: `reactivated ${m.email}`, href });
            return { ok: true, status };
          }
          case "remove": {
            if (m.role === "owner") throw conflict("The owner can't be removed; transfer ownership first");
            await db.delete(memberships).where(eq(memberships.id, m.id));
            await record(req, ws, why, { action: "member.removed", target: m.email, title: `removed ${m.email} from the workspace`, href });
            return { ok: true };
          }
          case "resend-invite": {
            if (m.status !== "invited") throw conflict(`${m.email} isn't waiting on an invite`);
            const token = `inv_${randomString(40)}`;
            // Invites expire 14 days after created_at (see /auth/accept-invite), so a resend restarts that window.
            await db.update(memberships).set({ inviteTokenHash: sha256(token), createdAt: new Date() }).where(eq(memberships.id, m.id));
            const inviteLink = `${config.WEB_URL}/invite/${token}`;
            const emailSent = await sendInvite(ws, m, inviteLink, req);
            await record(req, ws, why, { action: "member.invite_resent", target: m.email, title: `sent ${m.email} a new invite link`, href });
            return { inviteLink, emailSent };
          }
          case "sign-out": {
            if (!m.userId) throw conflict(`${m.email} hasn't joined yet`);
            // Sessions belong to the person, not the workspace (as in POST /members/:id/sign-out).
            const revoked = await revokeAllSessions(m.userId);
            await record(req, ws, why, { action: "member.signed_out", target: m.email, title: `signed ${m.email} out of every device`, href });
            return { ok: true, revoked };
          }
        }
      }),
  );

  app.post("/internal/ops/tenants/:id/transfer-ownership", { ...opts, schema: { ...opts.schema, params: z.object({ id }), body: z.object({ memberId: id, reason }) } }, async (req) =>
    ops(async () => {
      const ws = await writable(req.params.id);
      const m = await member(ws.id, req.body.memberId);
      if (m.role === "owner") throw conflict(`${m.email} is already the owner`);
      if (m.status !== "active" || !m.userId) throw conflict("The new owner must be an active member who has signed in");
      const previous = await db.transaction(async (tx) => {
        const old = await tx.update(memberships).set({ role: "admin" }).where(and(eq(memberships.workspaceId, ws.id), eq(memberships.role, "owner"), ne(memberships.id, m.id))).returning({ email: memberships.email });
        await tx.update(memberships).set({ role: "owner" }).where(eq(memberships.id, m.id));
        return old.map((o) => o.email);
      });
      await record(req, ws, req.body.reason, { action: "workspace.ownership_transferred", target: `${previous.join(", ") || "no owner"} → ${m.email}`, title: `made ${m.email} the owner${previous.length ? ` (${previous.join(", ")} is now an admin)` : ""}`, href: "/settings/members" });
      return { ok: true, ownerId: m.id, previousOwners: previous };
    }),
  );

  // ─── Workers and runs ───

  app.post("/internal/ops/tenants/:id/workers/:workerId/:action", { ...opts, schema: { ...opts.schema, params: z.object({ id, workerId: id, action: z.enum(["pause", "resume"]) }), body } }, async (req) =>
    ops(async () => {
      const ws = await writable(req.params.id);
      const w = assertFound((await db.select().from(workers).where(and(eq(workers.id, req.params.workerId), eq(workers.workspaceId, ws.id))))[0], "Worker");
      let status: typeof w.status;
      if (req.params.action === "pause") {
        if (w.status !== "live" && w.status !== "canary") throw conflict(`${w.name} is ${w.status}; only a live Worker can be paused`);
        status = "paused";
      } else {
        if (w.status !== "paused") throw conflict(`${w.name} isn't paused`);
        if (w.version === 0) throw conflict(`${w.name} was never published`);
        // As POST /workers/:id/status: a Worker mid-rollout resumes as canary.
        status = w.baselineVersion ? "canary" : "live";
      }
      await db.update(workers).set({ status, updatedAt: new Date() }).where(eq(workers.id, w.id));
      const verb = req.params.action === "pause" ? "paused" : "resumed";
      await record(req, ws, req.body.reason, { action: `worker.${verb}`, target: w.name, title: `${verb} the Worker ${w.name}`, href: `/workers/${w.id}` });
      return { ok: true, status };
    }),
  );

  app.post("/internal/ops/tenants/:id/runs/:runId/cancel", { ...opts, schema: { ...opts.schema, params: z.object({ id, runId: id }), body } }, async (req) =>
    ops(async () => {
      const ws = await writable(req.params.id);
      const r = assertFound((await db.select({ id: runs.id, status: runs.status }).from(runs).where(and(eq(runs.id, req.params.runId), eq(runs.workspaceId, ws.id))))[0], "Run");
      if (r.status !== "queued" && r.status !== "running") throw conflict(`This run is ${r.status.replace("_", " ")}; only queued or running runs can be cancelled`);
      const done = await cancelRun(ws.id, r.id, { name: by(req), actorType: "system", ip: req.ip }, ["queued", "running"]);
      if (!done) throw conflict("This run finished before it could be cancelled");
      await record(req, ws, req.body.reason, { action: "run.cancelled", target: r.id, title: `cancelled run ${r.id}`, href: `/runs/${r.id}`, audited: true });
      return { ok: true, status: "cancelled" };
    }),
  );

  // ─── Connections ───

  app.post("/internal/ops/tenants/:id/connections/:connectionId/:action", { ...opts, schema: { ...opts.schema, params: z.object({ id, connectionId: id, action: z.enum(["disconnect", "force-reauth"]) }), body } }, async (req) =>
    ops(async () => {
      const ws = await writable(req.params.id);
      const c = assertFound((await db.select().from(connections).where(and(eq(connections.id, req.params.connectionId), eq(connections.workspaceId, ws.id))))[0], "Connection");
      if (SYSTEM_APPS.has(c.appId)) throw conflict("Built-in apps can't be disconnected or re-authorised");
      if (req.params.action === "disconnect") {
        await db.delete(connections).where(eq(connections.id, c.id));
        await publish({ workspaceId: ws.id, type: "connection.deleted", data: { appId: c.appId } });
        await record(req, ws, req.body.reason, { action: "connection.revoked", target: c.appId, title: `disconnected ${c.appId}`, href: "/integrations" });
        return { ok: true };
      }
      if (c.status === "expired") throw conflict(`${c.appId} is already waiting to be reconnected`);
      const [u] = await db.update(connections).set({ status: "expired", statusDetail: `Reconnect required by Medha: ${req.body.reason}` }).where(eq(connections.id, c.id)).returning();
      await publish({ workspaceId: ws.id, type: "connection.updated", data: serializeConnection(u) });
      await record(req, ws, req.body.reason, { action: "connection.reauth_required", target: c.appId, title: `asked for ${c.appId} to be reconnected`, href: "/integrations" });
      return { ok: true, status: "expired" };
    }),
  );

  // ─── On/off switches: MCP servers, custom APIs, channels, webhooks, policies ───

  type Toggle = { what: string; audit: string; href: string; find: (ws: string, id: string) => Promise<{ label: string; on: boolean } | undefined>; set: (id: string, on: boolean) => Promise<unknown> };
  const first = <T>(rows: T[]) => rows[0];
  const TOGGLES: Record<string, Toggle> = {
    "mcp-servers": {
      what: "MCP server",
      audit: "mcp.server",
      href: "/integrations",
      find: async (ws, x) => first(await db.select({ label: mcpServers.name, on: mcpServers.enabled }).from(mcpServers).where(and(eq(mcpServers.id, x), eq(mcpServers.workspaceId, ws)))),
      set: (x, on) => db.update(mcpServers).set({ enabled: on }).where(eq(mcpServers.id, x)),
    },
    "custom-apis": {
      what: "Custom API",
      audit: "custom_api",
      href: "/integrations",
      find: async (ws, x) => first(await db.select({ label: customApis.name, on: customApis.enabled }).from(customApis).where(and(eq(customApis.id, x), eq(customApis.workspaceId, ws)))),
      set: (x, on) => db.update(customApis).set({ enabled: on, updatedAt: new Date() }).where(eq(customApis.id, x)),
    },
    channels: {
      what: "Channel",
      audit: "channel",
      href: "/integrations",
      find: async (ws, x) => {
        const r = first(await db.select({ kind: channelEndpoints.kind, name: channelEndpoints.name, on: channelEndpoints.enabled }).from(channelEndpoints).where(and(eq(channelEndpoints.id, x), eq(channelEndpoints.workspaceId, ws))));
        return r && { label: `${r.kind} · ${r.name}`, on: r.on };
      },
      set: (x, on) => db.update(channelEndpoints).set({ enabled: on }).where(eq(channelEndpoints.id, x)),
    },
    webhooks: {
      what: "Webhook",
      audit: "webhook",
      href: "/settings/developers",
      find: async (ws, x) => first(await db.select({ label: webhooks.url, on: webhooks.active }).from(webhooks).where(and(eq(webhooks.id, x), eq(webhooks.workspaceId, ws)))),
      set: (x, on) => db.update(webhooks).set({ active: on }).where(eq(webhooks.id, x)),
    },
    policies: {
      what: "Policy",
      audit: "policy",
      href: "/governance",
      find: async (ws, x) => first(await db.select({ label: policies.name, on: policies.enabled }).from(policies).where(and(eq(policies.id, x), eq(policies.workspaceId, ws)))),
      set: (x, on) => db.update(policies).set({ enabled: on }).where(eq(policies.id, x)),
    },
  };
  for (const [path, t] of Object.entries(TOGGLES)) {
    app.post(`/internal/ops/tenants/:id/${path}/:targetId/:action`, { ...opts, schema: { ...opts.schema, params: z.object({ id, targetId: id, action: z.enum(["enable", "disable"]) }), body } }, async (req) =>
      ops(async () => {
        const ws = await writable(req.params.id);
        const row = assertFound(await t.find(ws.id, req.params.targetId), t.what);
        const on = req.params.action === "enable";
        if (row.on === on) throw conflict(`${t.what} ${row.label} is already ${on ? "enabled" : "disabled"}`);
        await t.set(req.params.targetId, on);
        const verb = on ? "enabled" : "disabled";
        await record(req, ws, req.body.reason, { action: `${t.audit}.${verb}`, target: row.label, title: `${verb} the ${t.what.toLowerCase()} ${row.label}`, href: t.href });
        return { ok: true, enabled: on };
      }),
    );
  }

  // ─── Security ───

  app.post("/internal/ops/tenants/:id/api-keys/:keyId/revoke", { ...opts, schema: { ...opts.schema, params: z.object({ id, keyId: id }), body } }, async (req) =>
    ops(async () => {
      const ws = await writable(req.params.id);
      const k = assertFound((await db.select().from(apiKeys).where(and(eq(apiKeys.id, req.params.keyId), eq(apiKeys.workspaceId, ws.id))))[0], "API key");
      if (k.revokedAt) throw conflict(`The API key ${k.name} is already revoked`);
      await db.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.id, k.id));
      await record(req, ws, req.body.reason, { action: "api_key.revoked", target: k.name, title: `revoked the API key ${k.name}`, href: "/settings/developers" });
      return { ok: true };
    }),
  );

  app.post("/internal/ops/tenants/:id/sso/unenforce", { ...opts, schema: { ...opts.schema, params: z.object({ id }), body } }, async (req) =>
    ops(async () => {
      const ws = await writable(req.params.id);
      const [s] = await db.select().from(ssoConfigs).where(eq(ssoConfigs.workspaceId, ws.id));
      if (!s?.enforced) throw conflict("Single sign-on isn't enforced for this client");
      await db.update(ssoConfigs).set({ enforced: false, updatedAt: new Date() }).where(eq(ssoConfigs.workspaceId, ws.id));
      await record(req, ws, req.body.reason, { action: "sso.enforcement_removed", target: "SAML", title: "stopped enforcing single sign-on (passwords work again)", href: "/settings/security" });
      return { ok: true };
    }),
  );

  app.post("/internal/ops/tenants/:id/scim-token/revoke", { ...opts, schema: { ...opts.schema, params: z.object({ id }), body } }, async (req) =>
    ops(async () => {
      const ws = await writable(req.params.id);
      const [s] = await db.select().from(ssoConfigs).where(eq(ssoConfigs.workspaceId, ws.id));
      if (!s?.scimTokenHash) throw conflict("This client has no SCIM token");
      await db.update(ssoConfigs).set({ scimTokenHash: null, scimTokenHint: null, updatedAt: new Date() }).where(eq(ssoConfigs.workspaceId, ws.id));
      await record(req, ws, req.body.reason, { action: "scim.token_revoked", target: `SCIM …${s.scimTokenHint ?? ""}`, title: "revoked the SCIM provisioning token", href: "/settings/security" });
      return { ok: true };
    }),
  );

  app.post("/internal/ops/tenants/:id/model-key/remove", { ...opts, schema: { ...opts.schema, params: z.object({ id }), body } }, async (req) =>
    ops(async () => {
      const ws = await writable(req.params.id);
      if (!ws.modelKeyEnc && !ws.modelKeyHint) throw conflict("This client doesn't use its own model key");
      await saveApiKey(ws.id, null);
      await record(req, ws, req.body.reason, { action: "models.key_removed", target: `Anthropic key …${ws.modelKeyHint ?? ""}`, title: "removed your Anthropic API key (model calls use Medha credits again)", href: "/settings/models" });
      return { ok: true };
    }),
  );

  // ─── Subscription ───

  app.post("/internal/ops/tenants/:id/subscription/:action", { ...opts, schema: { ...opts.schema, params: z.object({ id, action: z.enum(["cancel", "resume"]) }), body } }, async (req) =>
    ops(async () => {
      const ws = await writable(req.params.id);
      const s = await getSubscription(ws.id);
      const why = req.body.reason;
      if (req.params.action === "cancel") {
        if (s.plan === "starter") throw conflict("This client is on the free plan; there's nothing to cancel");
        if (s.status === "trialing") throw conflict(`This client is on a trial that ends on ${s.currentPeriodEnd.toISOString().slice(0, 10)} without charge; change the plan instead`);
        if (s.cancelAtPeriodEnd) throw conflict("This subscription is already set to cancel at the end of the period");
        // The client's own path: cancels at the provider too, downgrades at period end (billing cycle).
        const u = await cancelSubscription(ws.id, by(req), { actorType: "system", reason: why });
        await record(req, ws, why, { action: "billing.cancelled", target: s.plan, title: `cancelled your subscription; it ends on ${u.currentPeriodEnd.toISOString().slice(0, 10)}`, href: "/settings/billing", audited: true });
        return { ok: true, cancelAtPeriodEnd: true, currentPeriodEnd: u.currentPeriodEnd.toISOString() };
      }
      if (!s.cancelAtPeriodEnd) throw conflict("This subscription isn't set to cancel");
      if (s.provider === "razorpay") throw conflict("Razorpay subscriptions can't be resumed after cancelling; the client has to subscribe again");
      await resumeSubscription(ws.id, by(req), { actorType: "system", reason: why });
      await record(req, ws, why, { action: "billing.resumed", target: s.plan, title: "resumed your subscription; it renews as usual", href: "/settings/billing", audited: true });
      return { ok: true, cancelAtPeriodEnd: false };
    }),
  );

  // ─── Worker versions, webhook deliveries, knowledge index ───

  /** As the client's own "Restore" in Versions: puts a published version's graph back into the Worker. */
  app.post("/internal/ops/tenants/:id/workers/:workerId/restore-version", { ...opts, schema: { ...opts.schema, params: z.object({ id, workerId: id }), body: z.object({ version: z.coerce.number().int().min(1), reason }) } }, async (req) =>
    ops(async () => {
      const ws = await writable(req.params.id);
      const w = assertFound((await db.select().from(workers).where(and(eq(workers.id, req.params.workerId), eq(workers.workspaceId, ws.id))))[0], "Worker");
      const [v] = await db.select().from(workerVersions).where(and(eq(workerVersions.workerId, w.id), eq(workerVersions.workspaceId, ws.id), eq(workerVersions.version, req.body.version)));
      const snap = assertFound(v, "Version").snapshot as Partial<typeof workers.$inferSelect>;
      await db.update(workers).set({ nodes: snap.nodes, edges: snap.edges, instructions: snap.instructions, apps: snap.apps, description: snap.description, updatedAt: new Date() }).where(eq(workers.id, w.id));
      await record(req, ws, req.body.reason, { action: "worker.restored", target: `${w.name} → v${v.version}`, title: `restored the Worker ${w.name} to version ${v.version}`, href: `/workers/${w.id}` });
      return { ok: true, version: v.version };
    }),
  );

  /** Sends a failed webhook delivery again, through the same queue and signing as the first try. */
  app.post("/internal/ops/tenants/:id/webhook-deliveries/:deliveryId/retry", { ...opts, schema: { ...opts.schema, params: z.object({ id, deliveryId: id }), body } }, async (req) =>
    ops(async () => {
      const ws = await writable(req.params.id);
      const d = assertFound((await db.select().from(webhookDeliveries).where(and(eq(webhookDeliveries.id, req.params.deliveryId), eq(webhookDeliveries.workspaceId, ws.id))))[0], "Delivery");
      if (d.status !== "failed") throw conflict(d.status === "delivered" ? "This delivery already succeeded" : "This delivery is still being sent");
      const [hook] = await db.select({ url: webhooks.url, active: webhooks.active }).from(webhooks).where(eq(webhooks.id, d.webhookId));
      if (!hook?.active) throw conflict("This webhook is turned off; turn it on before retrying its deliveries");
      await db.update(webhookDeliveries).set({ status: "pending", lastError: null }).where(eq(webhookDeliveries.id, d.id));
      await enqueue("webhook.deliver", { deliveryId: d.id }, { maxAttempts: 8 });
      await record(req, ws, req.body.reason, { action: "webhook.retried", target: `${d.event} → ${hook.url}`, title: `retried a failed ${d.event} webhook delivery`, href: "/settings/developers" });
      return { ok: true, status: "pending" };
    }),
  );

  /** As Knowledge → "Reindex": embeds every chunk that isn't in the semantic index yet. */
  app.post("/internal/ops/tenants/:id/knowledge/reindex", { ...opts, schema: { ...opts.schema, params: z.object({ id }), body } }, async (req, reply) =>
    ops(async () => {
      const ws = await writable(req.params.id);
      if (!(await vectorsReady())) throw conflict("Semantic search isn't available on this deployment: enable pgvector and set VOYAGE_API_KEY or OPENAI_API_KEY");
      await enqueue("kb.embed", { workspaceId: ws.id }, { maxAttempts: 5 });
      await record(req, ws, req.body.reason, { action: "knowledge.reindexed", target: "knowledge index", title: "started reindexing this workspace's knowledge for search", href: "/knowledge" });
      return reply.status(202).send({ queued: true });
    }),
  );

  // ─── Data exports ───

  app.post("/internal/ops/tenants/:id/exports", { ...opts, schema: { ...opts.schema, params: z.object({ id }), body } }, async (req, reply) =>
    ops(async () => {
      const ws = await findWs(req.params.id);
      const [owner] = await db.select({ email: memberships.email }).from(memberships).where(and(eq(memberships.workspaceId, ws.id), eq(memberships.role, "owner"), eq(memberships.status, "active"))).orderBy(asc(memberships.createdAt)).limit(1);
      if (!owner) throw conflict("This client has no active owner to send the export to");
      const a = actor(req);
      const [e] = await db.insert(workspaceExports).values({ id: newId("exp"), workspaceId: ws.id, requestedBy: by(req), requestedByEmail: a.email, reason: req.body.reason, deliveredTo: owner.email }).returning();
      await enqueue(EXPORT_JOB, { exportId: e.id }, { maxAttempts: EXPORT_ATTEMPTS });
      await record(req, ws, req.body.reason, { action: "workspace.export_requested", target: `to ${owner.email}`, title: `requested an export of this workspace's data; it will be emailed to ${owner.email}`, href: "/settings" });
      return reply.status(201).send({ id: e.id });
    }),
  );

  app.get("/internal/ops/tenants/:id/exports", { ...opts, schema: { ...opts.schema, params: z.object({ id }) } }, async (req) =>
    ops(async () => {
      const ws = await findWs(req.params.id);
      const rows = await db.select().from(workspaceExports).where(eq(workspaceExports.workspaceId, ws.id)).orderBy(desc(workspaceExports.requestedAt)).limit(50);
      return { data: rows.map(serializeExport) };
    }),
  );

  // ─── Audit ───

  app.get("/internal/ops/tenants/:id/audit/verify", { ...opts, schema: { ...opts.schema, params: z.object({ id }) } }, async (req) =>
    ops(async () => {
      const ws = await findWs(req.params.id);
      const r = await verifyAuditChain(ws.id);
      return { ok: r.ok, checked: r.checked, ...(r.brokenAt !== undefined ? { brokenAt: r.brokenAt } : {}) };
    }),
  );
}
