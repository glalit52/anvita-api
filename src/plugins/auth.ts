import { and, asc, eq, isNull } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import fp from "fastify-plugin";
import { jwtVerify, SignJWT } from "jose";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { apiKeys, memberships, users, type Role } from "../db/schema.js";
import { sha256 } from "../lib/crypto.js";
import { AppError, forbidden, unauthorized } from "../lib/errors.js";
import { ipAllowed, securityPolicy } from "../services/security.js";
import { sessionActive } from "../services/sessions.js";
import { can, type Permission } from "../services/rbac.js";
import { readSupportToken, workspaceStatus } from "../services/platform.js";
import { ownerRequestedDeletion } from "../services/lifecycle-status.js";

const READ_METHODS = ["GET", "HEAD", "OPTIONS"];
/** What still works in a workspace an owner scheduled for deletion, besides reading. */
const LIFECYCLE_ROUTES = new Set(["DELETE /v1/workspace/deletion", "POST /v1/workspace/leave"]);

export interface AuthContext {
  userId: string | null;
  userName: string;
  email: string | null;
  workspaceId: string;
  role: Role;
  /** Set when authenticated with an API key. */
  apiKeyId?: string;
  scopes?: string[];
  /** Sign-in session (user tokens): id, original sign-in time and method. */
  sessionId?: string;
  authTime?: Date;
  amr?: string;
  /** Set for platform support staff viewing a tenant under an approved, read-only grant. */
  support?: { grantId: string; staffUserId: string };
}

declare module "fastify" {
  interface FastifyContextConfig {
    /** false: don't run this route's handler in a tenant (RLS) transaction — e.g. long-lived streams. */
    tenant?: boolean;
  }
  interface FastifyRequest {
    auth?: AuthContext;
    /** Set by `authorize`: the handler runs inside the workspace's row-level-security scope. */
    tenantScoped: boolean;
  }
  interface FastifyInstance {
    /** preHandler: requires an authenticated user/key bound to a workspace, optionally with a permission. */
    authorize: (perm?: Permission) => (req: FastifyRequest) => Promise<void>;
    /** preHandler: requires a signed-in user, workspace not required (e.g. /me, workspace creation). */
    authenticateUser: (req: FastifyRequest) => Promise<void>;
  }
}

const secret = new TextEncoder().encode(config.JWT_SECRET);

export async function signAccessToken(userId: string, session: { sid?: string; authTime?: Date; amr?: string } = {}): Promise<string> {
  return new SignJWT({ typ: "access", ...(session.sid ? { sid: session.sid } : {}), ...(session.authTime ? { auth_time: Math.floor(session.authTime.getTime() / 1000) } : {}), ...(session.amr ? { amr: session.amr } : {}) })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(userId)
    .setIssuer("anvita")
    .setIssuedAt()
    .setExpirationTime(`${config.ACCESS_TOKEN_TTL_SECONDS}s`)
    .sign(secret);
}

async function verifyAccessToken(token: string): Promise<{ sub: string; sid?: string; authTime?: Date; amr?: string }> {
  try {
    const { payload } = await jwtVerify(token, secret, { issuer: "anvita", algorithms: ["HS256"] });
    if (payload.typ !== "access" || !payload.sub) throw new Error("bad token");
    return { sub: payload.sub, sid: typeof payload.sid === "string" ? payload.sid : undefined, authTime: typeof payload.auth_time === "number" ? new Date(payload.auth_time * 1000) : undefined, amr: typeof payload.amr === "string" ? payload.amr : undefined };
  } catch {
    throw unauthorized("Invalid or expired access token");
  }
}

function bearer(req: FastifyRequest): string | null {
  const h = req.headers.authorization;
  if (h?.startsWith("Bearer ")) return h.slice(7).trim();
  // EventSource can't set headers; allow ?access_token= on SSE endpoints only.
  const q = (req.query as Record<string, unknown> | undefined)?.access_token;
  if (typeof q === "string" && req.url.includes("/stream")) return q;
  return null;
}

/** API key scopes are comma-separated; "all" grants everything a builder can do. */
const KEY_ROLE: Role = "builder";

async function resolve(req: FastifyRequest, requireWorkspace: boolean): Promise<AuthContext> {
  const token = bearer(req);
  if (!token) throw unauthorized();

  if (token.startsWith("anv_")) {
    const [key] = await db.select().from(apiKeys).where(and(eq(apiKeys.keyHash, sha256(token)), isNull(apiKeys.revokedAt))).limit(1);
    if (!key) throw unauthorized("Invalid API key");
    void db.update(apiKeys).set({ lastUsedAt: new Date() }).where(eq(apiKeys.id, key.id)).catch(() => {});
    return { userId: null, userName: `API key · ${key.name}`, email: null, workspaceId: key.workspaceId, role: KEY_ROLE, apiKeyId: key.id, scopes: key.scope.split(",").map((s) => s.trim()) };
  }

  // Read-only support sessions (platform staff with an approved grant).
  {
    const sup = await readSupportToken(token);
    if (sup) return { userId: sup.staffUserId, userName: `Medha Support · ${sup.staffName}`, email: sup.staffEmail, workspaceId: sup.workspaceId, role: "viewer", support: { grantId: sup.grantId, staffUserId: sup.staffUserId } };
  }

  const claims = await verifyAccessToken(token);
  const userId = claims.sub;
  // Signed-out or revoked sessions stop working immediately, not when the access token expires.
  if (claims.sid && !(await sessionActive(claims.sid))) throw new AppError(401, "session_revoked", "This session was signed out");
  const session = { sessionId: claims.sid, authTime: claims.authTime, amr: claims.amr };
  const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!user) throw unauthorized("User no longer exists");
  if (user.blockedAt) throw new AppError(403, "account_blocked", "This account has been blocked. Contact support@anvita.ai.");

  // EventSource can't send the workspace header either: SSE endpoints take ?workspace_id=.
  const fromQuery = (req.query as Record<string, unknown> | undefined)?.workspace_id;
  const wanted = req.headers["x-workspace-id"] ?? (typeof fromQuery === "string" && req.url.includes("/stream") ? fromQuery : undefined);
  const where = typeof wanted === "string" && wanted
    ? and(eq(memberships.userId, userId), eq(memberships.workspaceId, wanted), eq(memberships.status, "active"))
    : and(eq(memberships.userId, userId), eq(memberships.status, "active"));
  const [m] = await db.select().from(memberships).where(where).orderBy(asc(memberships.createdAt)).limit(1);
  if (!m) {
    if (typeof wanted === "string" && wanted) throw forbidden("You are not a member of this workspace");
    if (requireWorkspace) throw forbidden("You don't belong to a workspace yet");
    return { userId, userName: user.name, email: user.email, workspaceId: "", role: "viewer", ...session };
  }
  const now = new Date();
  if (!m.lastActiveAt || now.getTime() - m.lastActiveAt.getTime() > 60_000) {
    void db.update(memberships).set({ lastActiveAt: now }).where(eq(memberships.id, m.id)).catch(() => {});
    void db.update(users).set({ lastActiveAt: now }).where(eq(users.id, userId)).catch(() => {});
  }
  return { userId, userName: user.name, email: user.email, workspaceId: m.workspaceId, role: m.role, ...session };
}

/** Workspace security policies: IP allowlist, maximum session age, two-step verification. */
async function enforcePolicy(req: FastifyRequest, ctx: AuthContext) {
  if (!ctx.workspaceId) return;
  if (ctx.support) {
    // Support staff can look, never change.
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) throw new AppError(403, "support_read_only", "Support sessions are read-only");
    return;
  }
  const st = await workspaceStatus(ctx.workspaceId);
  if (st.status !== "active") {
    // An owner's own deletion request leaves the workspace readable (and exportable) so an owner can
    // cancel it during the grace period; nothing can be changed or run meanwhile.
    if (ownerRequestedDeletion(st.status, st.reason)) {
      if (READ_METHODS.includes(req.method) || LIFECYCLE_ROUTES.has(`${req.method} ${req.routeOptions?.url ?? ""}`)) return;
      throw new AppError(403, "workspace_pending_deletion", "This workspace is scheduled for deletion, so it's read-only. An owner can cancel the deletion in Settings.");
    }
    throw new AppError(403, "workspace_suspended", st.status === "pending_deletion" ? "This workspace is scheduled for deletion. Contact support@anvita.ai to restore it." : `This workspace is suspended${st.reason ? `: ${st.reason}` : ""}. Contact support@anvita.ai.`);
  }
  const p = await securityPolicy(ctx.workspaceId);
  if (p.ipAllowlist && !ipAllowed(req.ip, p.ipAllowlist)) throw new AppError(403, "ip_not_allowed", `Access from ${req.ip} isn't allowed by this workspace's IP allowlist`);
  if (ctx.apiKeyId) return;
  if (p.sessionHours && ctx.authTime && Date.now() - ctx.authTime.getTime() > p.sessionHours * 3600_000) throw new AppError(401, "session_expired", "Your session has expired — please sign in again");
  if (p.mfa && (ctx.amr ?? "pwd") === "pwd") throw new AppError(403, "mfa_required", "This workspace requires two-step verification. Set it up in your profile to continue.");
}

/** API keys may only touch what their scope names. Scope strings: "all", "chat", "workers:run", "kb:read", "approvals". */
function keyAllows(scopes: string[], perm?: Permission): boolean {
  if (scopes.some((s) => s === "all" || s.startsWith("all"))) return true;
  if (!perm || perm === "workspace:read") return true;
  const map: Partial<Record<Permission, string[]>> = {
    "chat:write": ["chat"],
    "workers:run": ["workers:run", "workers"],
    "workers:write": ["workers"],
    "knowledge:write": ["kb:write", "kb"],
    "approvals:decide": ["approvals"],
  };
  return (map[perm] ?? []).some((need) => scopes.some((s) => s === need || s.startsWith(`${need}:`)));
}

/** Whether this user or API key may do `perm` (the same check `authorize` runs). */
export function allowed(ctx: AuthContext, perm: Permission): boolean {
  return ctx.apiKeyId ? keyAllows(ctx.scopes ?? [], perm) : can(ctx.role, perm);
}

export default fp(async (app: FastifyInstance) => {
  app.decorateRequest("auth", undefined);
  app.decorateRequest("tenantScoped", false);

  app.decorate("authorize", (perm?: Permission) => async (req: FastifyRequest) => {
    const ctx = await resolve(req, true);
    if (ctx.support && !["GET", "HEAD", "OPTIONS"].includes(req.method)) throw new AppError(403, "support_read_only", "Support sessions are read-only");
    if (ctx.apiKeyId ? !keyAllows(ctx.scopes ?? [], perm) : perm && !can(ctx.role, perm)) {
      throw forbidden(perm ? `Requires permission ${perm}` : undefined);
    }
    await enforcePolicy(req, ctx);
    req.auth = ctx;
    req.tenantScoped = true;
  });

  app.decorate("authenticateUser", async (req: FastifyRequest) => {
    const ctx = await resolve(req, false);
    if (!ctx.userId) throw forbidden("This endpoint requires a user session");
    if (ctx.support && !["GET", "HEAD", "OPTIONS"].includes(req.method)) throw new AppError(403, "support_read_only", "Support sessions are read-only");
    req.auth = ctx;
  });
});

export function auth(req: FastifyRequest): AuthContext {
  if (!req.auth) throw unauthorized();
  return req.auth;
}
