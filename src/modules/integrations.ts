import { assertFlag, forgetControls, INTEGRATION_PAUSE_KEYS, integrationsPaused } from "../services/controls.js";
import { notify } from "../services/notifications.js";
import { workspaces } from "../db/schema.js";
import { sql as dsql } from "drizzle-orm";
import { and, asc, eq } from "drizzle-orm";
import { assertFeature } from "../services/plans.js";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { appById, apps, SYSTEM_APPS } from "../catalog/index.js";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { connections, mcpServers, memberships } from "../db/schema.js";
import { decrypt, encrypt } from "../lib/crypto.js";
import { assertFound, badRequest } from "../lib/errors.js";
import { newId } from "../lib/ids.js";
import { auth } from "../plugins/auth.js";
import { resumeRunsWaitingForApp } from "../runtime/agent.js";
import { connectorFor, oauthConfigured } from "../connectors/index.js";
import { authorizeUrl, exchangeCode, readState, type ConnectState } from "../connectors/oauth.js";
import { ConnectorError } from "../connectors/types.js";
import { listMcpTools } from "../connectors/mcp.js";
import { guideFor } from "../connectors/guides.js";
import { apiKeyCredentials, retestConnection, saveConnection } from "../services/connections.js";
import { can } from "../services/rbac.js";
import { audit } from "../services/audit.js";
import { publish } from "../services/events.js";
import { serializeConnection, serializeMcp } from "../services/serializers.js";

const scope = z.enum(["workspace", "user", "shared"]);
const credentials = z.record(z.string(), z.string().max(4000)).optional();


export const integrationRoutes: FastifyPluginAsyncZod = async (app) => {
  const tags = ["integrations"];

  app.get("/apps", { preHandler: app.authorize("workspace:read"), schema: { tags, querystring: z.object({ q: z.string().optional(), category: z.string().optional() }) } }, async (req) => {
    const a = auth(req);
    const conns = await db.select({ appId: connections.appId, status: connections.status, mode: connections.mode }).from(connections).where(eq(connections.workspaceId, a.workspaceId));
    const byApp = new Map(conns.map((c) => [c.appId, c]));
    const q = req.query.q?.toLowerCase();
    return {
      data: apps
        .filter((x) => (!q || `${x.name} ${x.description}`.toLowerCase().includes(q)) && (!req.query.category || x.category === req.query.category))
        .map((x) => {
          const c = connectorFor(x.id);
          return {
            ...x,
            connection: byApp.get(x.id)?.mode === "demo" && !SYSTEM_APPS.has(x.id) ? "error" : byApp.get(x.id)?.status ?? null,
            mode: SYSTEM_APPS.has(x.id) ? "live" : byApp.get(x.id)?.mode ?? null,
            auth: {
              oauth: !!c?.oauth,
              oauthConfigured: oauthConfigured(x.id),
              oauthNeeds: c?.oauth?.needs ?? [],
              apiKey: c?.apiKey ? { fields: c.apiKey.fields, help: c.apiKey.help } : null,
              guide: guideFor(x.id),
              live: !!c || SYSTEM_APPS.has(x.id),
            },
          };
        }),
    };
  });

  // ─── Integration kill switch: stop Medha and every Worker from using any connected app ───
  // For incidents (a leaked token, a breached provider). Enforced in the tool gateway; Slack,
  // Teams and other channels keep working so people can still talk to Medha.

  app.get("/connections/pause", { preHandler: app.authorize("workspace:read"), schema: { tags } }, async (req) => {
    const p = await integrationsPaused(auth(req).workspaceId);
    return { paused: !!p, since: p?.since ?? null, reason: p?.reason ?? null, by: p?.by ?? null };
  });

  app.post("/connections/pause-all", { preHandler: app.authorize("connections:write"), schema: { tags, body: z.object({ reason: z.string().trim().min(3, "Say why (at least 3 characters)").max(300) }) } }, async (req) => {
    const a = auth(req);
    const current = await integrationsPaused(a.workspaceId);
    if (current) return { paused: true, since: current.since, reason: current.reason, by: current.by };
    const since = new Date().toISOString();
    const patch = { "integrations.killSwitch": since, "integrations.killSwitchReason": req.body.reason, "integrations.killSwitchBy": a.userName };
    await db.update(workspaces).set({ settings: dsql`${workspaces.settings} || ${JSON.stringify(patch)}::jsonb` }).where(eq(workspaces.id, a.workspaceId));
    forgetControls();
    await audit({ workspaceId: a.workspaceId, actor: a.userName, actorId: a.userId, action: "integrations.kill_switch.engaged", target: req.body.reason, ip: req.ip });
    await notify({ workspaceId: a.workspaceId, appId: "anvita", title: `${a.userName} paused every connected app: ${req.body.reason}`, meta: "Medha and Workers can't use integrations until an admin resumes them", href: "/integrations", minRole: "admin" }).catch(() => {});
    await publish({ workspaceId: a.workspaceId, type: "workspace.settings", data: patch });
    return { paused: true, since, reason: req.body.reason, by: a.userName };
  });

  app.post("/connections/resume-all", { preHandler: app.authorize("connections:write"), schema: { tags, body: z.object({}).passthrough().default({}) } }, async (req) => {
    const a = auth(req);
    const current = await integrationsPaused(a.workspaceId);
    if (!current) return { paused: false };
    await db.update(workspaces).set({ settings: dsql`${workspaces.settings} - ${INTEGRATION_PAUSE_KEYS[0]}::text - ${INTEGRATION_PAUSE_KEYS[1]}::text - ${INTEGRATION_PAUSE_KEYS[2]}::text` }).where(eq(workspaces.id, a.workspaceId));
    forgetControls();
    await audit({ workspaceId: a.workspaceId, actor: a.userName, actorId: a.userId, action: "integrations.kill_switch.released", target: `paused since ${current.since}`, ip: req.ip });
    await notify({ workspaceId: a.workspaceId, appId: "anvita", title: `${a.userName} resumed every connected app`, meta: current.reason ? `Paused for: ${current.reason}` : undefined, href: "/integrations", minRole: "admin" }).catch(() => {});
    await publish({ workspaceId: a.workspaceId, type: "workspace.settings", data: Object.fromEntries(INTEGRATION_PAUSE_KEYS.map((k) => [k, ""])) });
    return { paused: false };
  });

  app.get("/connections", { preHandler: app.authorize("workspace:read"), schema: { tags } }, async (req) => {
    const rows = await db.select().from(connections).where(eq(connections.workspaceId, auth(req).workspaceId)).orderBy(asc(connections.createdAt));
    return { data: rows.map(serializeConnection) };
  });

  /**
   * Connect (or reconnect) an app with API-key style credentials (validated against the app's
   * spec and tested live). OAuth apps use
   * `POST /connections/:appId/authorize` instead. Runs waiting on the app resume automatically.
   */
  app.post("/connections", { preHandler: app.authorize("connections:write"), schema: { tags, body: z.object({ appId: z.string(), scope: scope.default("workspace"), credentials, sharedWith: z.array(z.string()).max(50).optional() }) } }, async (req, reply) => {
    const a = auth(req);
    if (!appById[req.body.appId]) throw badRequest(`Unknown app ${req.body.appId}`);
    const creds = req.body.credentials && Object.keys(req.body.credentials).length ? apiKeyCredentials(req.body.appId, req.body.credentials) : null;
    const row = await saveConnection({ workspaceId: a.workspaceId, appId: req.body.appId, scope: req.body.scope, userId: a.userId, userName: a.userName, sharedWith: req.body.sharedWith, credentials: creds, ip: req.ip });
    return reply.status(201).send(serializeConnection(row));
  });

  /** Start OAuth: returns the provider URL to send the browser to. */
  app.post(
    "/connections/:appId/authorize",
    { preHandler: app.authorize("connections:write"), schema: { tags, params: z.object({ appId: z.string() }), body: z.object({ scope: scope.default("workspace"), sharedWith: z.array(z.string()).max(50).optional(), returnTo: z.string().max(500).default("/integrations"), extra: z.record(z.string(), z.string().max(300)).default({}) }) } },
    async (req) => {
      const a = auth(req);
      if (!a.userId) throw badRequest("Connect apps from a signed-in session");
      const returnTo = req.body.returnTo.startsWith("/") && !req.body.returnTo.startsWith("//") ? req.body.returnTo : "/integrations";
      try {
        return { url: await authorizeUrl({ workspaceId: a.workspaceId, userId: a.userId, userName: a.userName, appId: req.params.appId, scope: req.body.scope, sharedWith: req.body.scope === "shared" ? req.body.sharedWith : undefined, returnTo, extra: req.body.extra }) };
      } catch (e) {
        if (e instanceof ConnectorError) throw badRequest(e.message);
        throw e;
      }
    },
  );

  /** OAuth redirect target (public): exchange the code, save the connection, send the user back to the app. */
  app.get("/oauth/callback", { schema: { hide: true, security: [], querystring: z.object({ code: z.string().optional(), state: z.string().optional(), error: z.string().optional(), error_description: z.string().optional(), shop: z.string().optional(), realmId: z.string().max(40).optional(), admin_consent: z.string().max(10).optional(), tenant: z.string().max(64).optional() }) } }, async (req, reply) => {
    // A Microsoft admin approving Medha for their whole organization (admin-consent link) lands
    // here with no connection in progress: confirm it on a plain page instead of an error.
    if (!req.query.state && !req.query.code) return reply.type("text/html; charset=utf-8").send(adminConsentPage(req.query.admin_consent?.toLowerCase() === "true" && !req.query.error, req.query.error_description ?? req.query.error));
    const back = (path: string, params: Record<string, string>) => reply.redirect(`${config.WEB_URL}${path}${path.includes("?") ? "&" : "?"}${new URLSearchParams(params)}`);
    let state: ConnectState | null = null;
    try {
      if (!req.query.state) throw new ConnectorError("Missing state");
      state = await readState(req.query.state);
      if (req.query.error || !req.query.code) throw new ConnectorError(req.query.error_description ?? req.query.error ?? "Authorization was cancelled");
      // QuickBooks identifies the company in the callback, not the token response.
      const creds = await exchangeCode(state, req.query.code, req.query.realmId ? { realmId: req.query.realmId } : {});
      // The user may have left the workspace while on the provider's consent screen.
      const [m] = await db.select({ role: memberships.role }).from(memberships).where(and(eq(memberships.workspaceId, state.workspaceId), eq(memberships.userId, state.userId), eq(memberships.status, "active")));
      if (!m || !can(m.role, "connections:write")) throw new ConnectorError("You no longer have permission to connect apps in this workspace");
      const connection = await saveConnection({ workspaceId: state.workspaceId, appId: state.appId, scope: state.scope, sharedWith: state.sharedWith, userId: state.userId, userName: state.userName, credentials: creds, ip: req.ip });
      if (connection.status !== "healthy") {
        // Signed in, but the app can't be used yet (e.g. the Google API is switched off). The
        // connection is kept so it can be re-tested after the fix without signing in again.
        const detail = connection.statusDetail ?? "Connection verification failed. Reconnect to resume the run.";
        const help = /https:\/\/\S+/.exec(detail)?.[0];
        return back(state.returnTo, { connect_error: detail.slice(0, 600), app: state.appId, ...(help ? { connect_help: help } : {}) });
      }
      return back(state.returnTo, { connected: state.appId });
    } catch (e) {
      req.log.warn({ err: e }, "oauth callback failed");
      return back(state?.returnTo ?? "/integrations", { connect_error: (e as Error).message.slice(0, 200), app: state?.appId ?? "" });
    }
  });

  app.patch("/connections/:appId", { preHandler: app.authorize("connections:write"), schema: { tags, params: z.object({ appId: z.string() }), body: z.object({ scope: scope.optional(), sharedWith: z.array(z.string()).max(50).optional(), status: z.enum(["healthy", "expired", "error"]).optional() }) } }, async (req) => {
    const a = auth(req);
    const [row] = await db.update(connections).set(req.body).where(and(eq(connections.workspaceId, a.workspaceId), eq(connections.appId, req.params.appId))).returning();
    assertFound(row, "Connection");
    await publish({ workspaceId: a.workspaceId, type: "connection.updated", data: serializeConnection(row) });
    if (row.status === "healthy") await resumeRunsWaitingForApp(a.workspaceId, row.appId);
    return serializeConnection(row);
  });

  /** Re-check stored credentials against the app (refreshing OAuth tokens if needed). */
  app.post("/connections/:appId/test", { preHandler: app.authorize("connections:write"), schema: { tags, params: z.object({ appId: z.string() }) } }, async (req) => {
    const r = assertFound(await retestConnection(auth(req).workspaceId, req.params.appId), "Connection");
    return { ok: r.ok, mode: r.row.mode, detail: r.detail, connection: serializeConnection(r.row) };
  });

  app.delete("/connections/:appId", { preHandler: app.authorize("connections:write"), schema: { tags, params: z.object({ appId: z.string() }) } }, async (req, reply) => {
    const a = auth(req);
    if (SYSTEM_APPS.has(req.params.appId)) throw badRequest("Built-in apps can't be disconnected");
    const [row] = await db.delete(connections).where(and(eq(connections.workspaceId, a.workspaceId), eq(connections.appId, req.params.appId))).returning();
    assertFound(row, "Connection");
    await audit({ workspaceId: a.workspaceId, actor: a.userName, actorId: a.userId, action: "connection.revoked", target: req.params.appId, ip: req.ip });
    await publish({ workspaceId: a.workspaceId, type: "connection.deleted", data: { appId: req.params.appId } });
    return reply.status(204).send();
  });

  // ─── MCP servers ───

  /** Connect and run tools/list; returns the fields to store. */
  const discover = async (url: string, token: string | null) => {
    try {
      const r = await listMcpTools(url, token);
      return { status: "healthy" as const, tools: r.tools.length, toolDefs: r.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as Record<string, unknown>, annotations: t.annotations as Record<string, unknown> | undefined })), lastError: null, lastCheckedAt: new Date() };
    } catch (e) {
      return { status: "error" as const, lastError: (e as Error).message.slice(0, 300), lastCheckedAt: new Date() };
    }
  };

  app.get("/mcp-servers", { preHandler: app.authorize("workspace:read"), schema: { tags } }, async (req) => {
    const rows = await db.select().from(mcpServers).where(eq(mcpServers.workspaceId, auth(req).workspaceId)).orderBy(asc(mcpServers.createdAt));
    return { data: rows.map(serializeMcp) };
  });

  app.post(
    "/mcp-servers",
    {
      preHandler: app.authorize("connections:write"),
      schema: { tags, body: z.object({ name: z.string().trim().min(1).max(100), url: z.string().url().refine((u) => u.startsWith("https://") || (config.NODE_ENV !== "production" && /^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(u)), "Use an https:// URL"), auth: z.enum(["oauth", "bearer", "none"]).default("none"), token: z.string().max(4000).optional() }) },
    },
    async (req, reply) => {
      const a = auth(req);
      await assertFeature(a.workspaceId, "mcp");
      await assertFlag(a.workspaceId, "mcp_servers", "MCP servers");
      if (req.body.auth === "oauth" && !req.body.token) throw badRequest("Paste an access token for this server (interactive MCP OAuth isn't supported yet)");
      const found = await discover(req.body.url, req.body.token ?? null);
      const [row] = await db.insert(mcpServers).values({ id: newId("mcp"), workspaceId: a.workspaceId, name: req.body.name, url: req.body.url, auth: req.body.auth, tokenEnc: req.body.token ? encrypt(req.body.token) : null, ...found }).returning();
      await audit({ workspaceId: a.workspaceId, actor: a.userName, actorId: a.userId, action: "mcp.server.added", target: `${req.body.url} (${row.tools} tools)`, ip: req.ip });
      return reply.status(201).send(serializeMcp(row));
    },
  );

  app.post("/mcp-servers/:id/check", { preHandler: app.authorize("connections:write"), schema: { tags, params: z.object({ id: z.string() }) } }, async (req) => {
    const a = auth(req);
    const row = assertFound((await db.select().from(mcpServers).where(and(eq(mcpServers.id, req.params.id), eq(mcpServers.workspaceId, a.workspaceId))))[0], "MCP server");
    const found = await discover(row.url, row.tokenEnc ? decrypt(row.tokenEnc) : null);
    const [u] = await db.update(mcpServers).set(found).where(eq(mcpServers.id, row.id)).returning();
    return serializeMcp(u);
  });

  app.patch("/mcp-servers/:id", { preHandler: app.authorize("connections:write"), schema: { tags, params: z.object({ id: z.string() }), body: z.object({ enabled: z.boolean().optional(), name: z.string().trim().min(1).max(100).optional() }) } }, async (req) => {
    const a = auth(req);
    const [u] = await db.update(mcpServers).set(req.body).where(and(eq(mcpServers.id, req.params.id), eq(mcpServers.workspaceId, a.workspaceId))).returning();
    return serializeMcp(assertFound(u, "MCP server"));
  });

  app.delete("/mcp-servers/:id", { preHandler: app.authorize("connections:write"), schema: { tags, params: z.object({ id: z.string() }) } }, async (req, reply) => {
    const a = auth(req);
    const [row] = await db.delete(mcpServers).where(and(eq(mcpServers.id, req.params.id), eq(mcpServers.workspaceId, a.workspaceId))).returning();
    assertFound(row, "MCP server");
    await audit({ workspaceId: a.workspaceId, actor: a.userName, actorId: a.userId, action: "mcp.server.removed", target: row.url, ip: req.ip });
    return reply.status(204).send();
  });
};

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** The page an organization's admin sees after approving (or declining) Medha's Microsoft access. */
function adminConsentPage(ok: boolean, detail?: string) {
  const title = ok ? "Medha is approved for your organization" : "Medha wasn't approved";
  const body = ok
    ? "People in your organization can now connect Outlook and Microsoft Teams to Medha without an approval screen. You can close this tab."
    : `Microsoft said: ${esc((detail ?? "the approval was cancelled").slice(0, 300))}. You can try the approval link again, or close this tab.`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0f1a;color:#e6e9f2;font:15px/1.55 system-ui,-apple-system,Segoe UI,sans-serif}main{max-width:440px;padding:32px;border:1px solid #232a3b;border-radius:16px;background:#111727}h1{font-size:19px;margin:0 0 10px}p{margin:0 0 18px;color:#a9b1c6}a{color:#7aa2ff}</style></head><body><main><h1>${ok ? "✓ " : ""}${title}</h1><p>${body}</p><a href="${esc(config.WEB_URL)}">Open Medha</a></main></body></html>`;
}
