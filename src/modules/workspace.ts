import { and, asc, eq, ne, sql } from "drizzle-orm";
import { assertFeature, assertLimit } from "../services/plans.js";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { memberships, ssoConfigs, users, workspaces } from "../db/schema.js";
import { sha256 } from "../lib/crypto.js";
import { assertFound, badRequest, conflict, forbidden } from "../lib/errors.js";
import { newId, randomString } from "../lib/ids.js";
import { auth } from "../plugins/auth.js";
import { audit } from "../services/audit.js";
import { forgetModelSettings } from "../services/model-settings.js";
import { forgetPolicy, ipAllowed, policyFrom, REGULATED_MODES, securityPolicy, validRange } from "../services/security.js";
import { revokeAllSessions } from "../services/sessions.js";
import { getBalance } from "../services/credits.js";
import { sendEmail } from "../services/email.js";
import { roleAtLeast } from "../services/rbac.js";
import { serializeMember } from "../services/serializers.js";

const role = z.enum(["owner", "admin", "builder", "member", "viewer"]);

export const workspaceRoutes: FastifyPluginAsyncZod = async (app) => {
  const tags = ["workspace"];

  app.get("/workspace", { preHandler: app.authorize("workspace:read"), schema: { tags } }, async (req) => {
    const a = auth(req);
    const ws = assertFound((await db.select().from(workspaces).where(eq(workspaces.id, a.workspaceId)))[0], "Workspace");
    const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(memberships).where(eq(memberships.workspaceId, ws.id));
    return { id: ws.id, name: ws.name, slug: ws.slug, plan: ws.plan, region: ws.region, domains: ws.domains, renewsOn: ws.renewsAt?.toISOString() ?? null, members: n, installedPacks: ws.installedPacks, role: a.role, ...(await getBalance(ws.id)) };
  });

  app.patch("/workspace", { preHandler: app.authorize("workspace:manage"), schema: { tags, body: z.object({ name: z.string().trim().min(1).max(100).optional(), region: z.string().max(64).optional(), domains: z.array(z.string().trim().toLowerCase().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/)).max(20).optional() }) } }, async (req) => {
    const a = auth(req);
    const [ws] = await db.update(workspaces).set(req.body).where(eq(workspaces.id, a.workspaceId)).returning();
    await audit({ workspaceId: a.workspaceId, actor: a.userName, actorId: a.userId, action: "workspace.updated", target: Object.keys(req.body).join(", "), ip: req.ip });
    return { id: ws.id, name: ws.name, region: ws.region, domains: ws.domains };
  });

  /** Free-form workspace settings (the web app's `useSetting` keys). */
  /**
   * Compliance posture: which controls are on, for regulated-data mode and for security reviews.
   * Each check is "ok", "warn" (recommended, off) or "info".
   */
  app.get("/workspace/compliance", { preHandler: app.authorize("workspace:read"), schema: { tags } }, async (req) => {
    const ws = auth(req).workspaceId;
    const [row] = await db.select({ settings: workspaces.settings, region: workspaces.region }).from(workspaces).where(eq(workspaces.id, ws));
    const settings = (row?.settings ?? {}) as Record<string, unknown>;
    const p = await securityPolicy(ws);
    const [sso] = await db.select({ enabled: ssoConfigs.enabled }).from(ssoConfigs).where(eq(ssoConfigs.workspaceId, ws));
    const members = await db.select({ mfa: users.mfaEnabled }).from(memberships).innerJoin(users, eq(users.id, memberships.userId)).where(and(eq(memberships.workspaceId, ws), eq(memberships.status, "active")));
    const withMfa = members.filter((m) => m.mfa).length;
    const mode = String(settings["compliance.mode"] ?? "off");
    const c = (id: string, label: string, ok: boolean, detail: string, required = p.regulated) => ({ id, label, status: ok ? "ok" : required ? "warn" : "info", detail });
    return {
      mode,
      regulated: p.regulated,
      checks: [
        c("pii", "PII redaction in logs and audit", p.piiRedaction, p.regulated ? "Always on in regulated-data mode" : "Aadhaar, PAN, phone, card and bank numbers are masked"),
        c("approvals", "Human approval for anything sent outside", p.regulated, p.regulated ? "Every external action waits for an admin" : "Set by your policies"),
        c("web", "Web search", !p.allowWeb || !p.regulated, p.allowWeb ? "Agents may search the web" : "Off: prompts stay inside Anvita"),
        c("mfa", "2-step verification required", p.mfa, `${withMfa} of ${members.length} members use it${p.mfa ? "" : "; require it in Settings → Security"}`),
        c("sso", "Single sign-on", !!sso?.enabled, sso?.enabled ? "SAML SSO is on" : "Not configured"),
        c("retention", "Data retention period", !!p.retentionDays, p.retentionDays ? `Conversations deleted after ${p.retentionDays} days` : "Kept until deleted"),
        c("session", "Session time limit", !!p.sessionHours, p.sessionHours ? `Sign in again after ${p.sessionHours} h` : "No limit"),
        c("ip", "IP allowlist", !!p.ipAllowlist, p.ipAllowlist ? `${p.ipAllowlist.length} ranges` : "Any network", false),
        { id: "region", label: "Data region", status: "info", detail: row?.region ?? "India (Mumbai)" },
        { id: "audit", label: "Audit log", status: "ok", detail: "Every action, approval and setting change is recorded" },
      ],
    };
  });

  app.get("/workspace/settings", { preHandler: app.authorize("workspace:read"), schema: { tags } }, async (req) => {
    const [ws] = await db.select({ settings: workspaces.settings }).from(workspaces).where(eq(workspaces.id, auth(req).workspaceId));
    return ws?.settings ?? {};
  });

  app.patch("/workspace/settings", { preHandler: app.authorize("workspace:manage"), schema: { tags, body: z.record(z.string().max(100), z.union([z.string().max(2000), z.number(), z.boolean()])) } }, async (req) => {
    const a = auth(req);
    // The integration kill switch has its own audited routes; the web app may echo these keys back.
    const b = Object.fromEntries(Object.entries(req.body).filter(([k]) => !k.startsWith("integrations.killSwitch")));
    if (!Object.keys(b).length) return (await db.select({ settings: workspaces.settings }).from(workspaces).where(eq(workspaces.id, a.workspaceId)))[0]?.settings ?? {};
    if (b["support.access"] !== undefined && !["ask", "always", "never"].includes(String(b["support.access"]))) throw badRequest("support.access must be ask, always or never");
    if (b["compliance.mode"] !== undefined && !["off", "healthcare", "regulated"].includes(String(b["compliance.mode"]))) throw badRequest("compliance.mode must be off, healthcare or regulated");
    if (b["security.piiRedaction"] === false) {
      const [cur] = await db.select({ settings: workspaces.settings }).from(workspaces).where(eq(workspaces.id, a.workspaceId));
      const mode = String(b["compliance.mode"] ?? (cur?.settings as Record<string, unknown>)?.["compliance.mode"] ?? "off");
      if (REGULATED_MODES.includes(mode)) throw badRequest("PII redaction stays on while regulated-data mode is on");
    }
    if (REGULATED_MODES.includes(String(b["compliance.mode"] ?? ""))) await assertFeature(a.workspaceId, "piiRedaction");
    // Plan features
    if (b["security.ipAllowlist"] === true) await assertFeature(a.workspaceId, "ipAllowlist");
    if (b["security.piiRedaction"] === true) await assertFeature(a.workspaceId, "piiRedaction");
    if (Number(b["security.retentionDays"] ?? 0) > 0) await assertFeature(a.workspaceId, "dataRetention");
    // Security settings are enforced by the API, so check them before saving.
    if (b["security.ipRanges"] !== undefined || b["security.ipAllowlist"] === true) {
      const [cur] = await db.select({ settings: workspaces.settings }).from(workspaces).where(eq(workspaces.id, a.workspaceId));
      const merged = policyFrom({ ...(cur?.settings ?? {}), ...b });
      const raw = String(b["security.ipRanges"] ?? (cur?.settings as Record<string, unknown>)?.["security.ipRanges"] ?? "").split(/[\s,;]+/).filter(Boolean);
      const bad = raw.filter((r) => !validRange(r));
      if (bad.length) throw badRequest(`Not an IP address or CIDR range: ${bad.join(", ")}`);
      if (b["security.ipAllowlist"] === true && !raw.length) throw badRequest("Add at least one IP range before turning on the allowlist");
      if (merged.ipAllowlist && !ipAllowed(req.ip, merged.ipAllowlist)) throw badRequest(`Your current IP (${req.ip}) isn't in the list — add it so you don't lock yourself out`);
    }
    for (const k of ["billing.monthlyCap", "billing.runCap"]) {
      if (b[k] === undefined) continue;
      const n = Number(b[k]);
      if (!(Number.isInteger(n) && n >= 0 && n <= 1_000_000_000)) throw badRequest(`${k} must be a whole number of credits (0 = no limit)`);
    }
    for (const k of ["security.sessionHours", "security.retentionDays"]) {
      if (b[k] === undefined) continue;
      const n = Number(b[k]);
      if (!(Number.isFinite(n) && n >= 0 && n <= (k === "security.sessionHours" ? 24 * 90 : 3650))) throw badRequest(`${k} must be a number of ${k.endsWith("Hours") ? "hours (0–2160)" : "days (0–3650)"}`);
    }
    if (b["security.mfa"] === true) {
      const [me] = await db.select({ mfa: users.mfaEnabled }).from(users).where(eq(users.id, a.userId ?? ""));
      if (!me?.mfa && a.amr !== "sso") throw badRequest("Turn on two-step verification for your own account first (Profile → Two-step verification)");
    }
    const [ws] = await db.update(workspaces).set({ settings: sql`${workspaces.settings} || ${JSON.stringify(b)}::jsonb` }).where(eq(workspaces.id, a.workspaceId)).returning({ settings: workspaces.settings });
    forgetPolicy(a.workspaceId);
    forgetModelSettings(a.workspaceId);
    await audit({ workspaceId: a.workspaceId, actor: a.userName, actorId: a.userId, action: "settings.updated", target: Object.keys(b).join(", "), ip: req.ip });
    return ws.settings;
  });

  // ─── Members ───

  app.get("/members", { preHandler: app.authorize("workspace:read"), schema: { tags } }, async (req) => {
    const rows = await db.select().from(memberships).where(eq(memberships.workspaceId, auth(req).workspaceId)).orderBy(asc(memberships.createdAt));
    return { data: rows.map(serializeMember) };
  });

  app.post("/members", { preHandler: app.authorize("members:manage"), schema: { tags, body: z.object({ name: z.string().trim().min(1).max(100), email: z.string().trim().toLowerCase().email(), role }) } }, async (req, reply) => {
    const a = auth(req);
    if (req.body.role === "owner" && a.role !== "owner") throw forbidden("Only owners can invite owners");
    const [dup] = await db.select({ id: memberships.id }).from(memberships).where(and(eq(memberships.workspaceId, a.workspaceId), sql`lower(${memberships.email}) = ${req.body.email}`));
    if (dup) throw conflict("This person is already a member or invited");
    await assertLimit(a.workspaceId, "members");
    const token = `inv_${randomString(40)}`;
    const [m] = await db.insert(memberships).values({ id: newId("mem"), workspaceId: a.workspaceId, email: req.body.email, name: req.body.name, role: req.body.role, status: "invited", inviteTokenHash: sha256(token), invitedBy: a.userId }).returning();
    const [ws] = await db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, a.workspaceId));
    const link = `${config.WEB_URL}/invite/${token}`;
    const sent = await sendEmail({ to: req.body.email, subject: `${a.userName} invited you to ${ws?.name} on Anvita`, text: `${a.userName} invited you to join ${ws?.name} on Anvita AI as ${req.body.role}.\n\nAccept the invite: ${link}\n\nThis link expires in 14 days.` }, req.log).catch((e) => {
      req.log.warn({ err: e }, "invite email failed");
      return false;
    });
    await audit({ workspaceId: a.workspaceId, actor: a.userName, actorId: a.userId, action: "member.invited", target: `${req.body.email} as ${req.body.role}`, ip: req.ip });
    // The link is returned so admins can share it manually when email isn't configured.
    return reply.status(201).send({ ...serializeMember(m), inviteLink: link, emailSent: sent });
  });

  app.patch("/members/:id", { preHandler: app.authorize("members:manage"), schema: { tags, params: z.object({ id: z.string() }), body: z.object({ role: role.optional(), name: z.string().trim().min(1).max(100).optional() }) } }, async (req) => {
    const a = auth(req);
    const m = assertFound((await db.select().from(memberships).where(and(eq(memberships.id, req.params.id), eq(memberships.workspaceId, a.workspaceId))))[0], "Member");
    if (req.body.role) {
      if ((req.body.role === "owner" || m.role === "owner") && a.role !== "owner") throw forbidden("Only owners can grant or remove the owner role");
      if (m.role === "owner" && req.body.role !== "owner") await assertAnotherOwner(a.workspaceId, m.id);
    }
    const [u] = await db.update(memberships).set(req.body).where(eq(memberships.id, m.id)).returning();
    if (req.body.role && req.body.role !== m.role) await audit({ workspaceId: a.workspaceId, actor: a.userName, actorId: a.userId, action: "member.role_changed", target: `${m.email} → ${req.body.role}`, ip: req.ip });
    return serializeMember(u);
  });

  app.delete("/members/:id", { preHandler: app.authorize("members:manage"), schema: { tags, params: z.object({ id: z.string() }) } }, async (req, reply) => {
    const a = auth(req);
    const m = assertFound((await db.select().from(memberships).where(and(eq(memberships.id, req.params.id), eq(memberships.workspaceId, a.workspaceId))))[0], "Member");
    if (m.role === "owner") {
      if (a.role !== "owner") throw forbidden("Only owners can remove an owner");
      await assertAnotherOwner(a.workspaceId, m.id);
    }
    if (!roleAtLeast(a.role, m.role)) throw forbidden("You can't remove someone with a higher role");
    await db.delete(memberships).where(eq(memberships.id, m.id));
    await audit({ workspaceId: a.workspaceId, actor: a.userName, actorId: a.userId, action: "member.removed", target: m.email, ip: req.ip });
    return reply.status(204).send();
  });

  /** Sign a member out of every device (e.g. a lost laptop). */
  app.post("/members/:id/sign-out", { preHandler: app.authorize("members:manage"), schema: { tags, params: z.object({ id: z.string() }) } }, async (req) => {
    const a = auth(req);
    const m = assertFound((await db.select().from(memberships).where(and(eq(memberships.id, req.params.id), eq(memberships.workspaceId, a.workspaceId))))[0], "Member");
    if (!m.userId) throw badRequest("This person hasn't joined yet");
    if (!roleAtLeast(a.role, m.role)) throw forbidden("You can't sign out someone with a higher role");
    const revoked = await revokeAllSessions(m.userId);
    await audit({ workspaceId: a.workspaceId, actor: a.userName, actorId: a.userId, action: "member.signed_out", target: m.email, ip: req.ip });
    return { revoked };
  });
};

async function assertAnotherOwner(workspaceId: string, exceptMembershipId: string) {
  const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(memberships).where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.role, "owner"), eq(memberships.status, "active"), ne(memberships.id, exceptMembershipId)));
  if (n < 1) throw badRequest("A workspace needs at least one owner");
}
