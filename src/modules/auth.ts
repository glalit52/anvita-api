import { pushEnabled, subscribePush, unsubscribePush } from "../services/push.js";
import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { memberships, refreshTokens, users, workspaces } from "../db/schema.js";
import { hashPassword, sha256, verifyPassword } from "../lib/crypto.js";
import { AppError, badRequest, conflict, forbidden, unauthorized } from "../lib/errors.js";
import { samlLoginUrl, ssoForEmail } from "../services/saml.js";
import { newId, randomString } from "../lib/ids.js";
import { auth } from "../plugins/auth.js";
import { decrypt, encrypt } from "../lib/crypto.js";
import { isConsumerDomain, newTotpSecret, otpauthUrl, policyFrom, securityPolicy } from "../services/security.js";
import { RECOVERY_CODES_COUNT, auditForUser, checkSecondFactor, createMfaChallenge, matchTotp, newRecoveryCodeSet, notifyMfa, readMfaChallenge } from "../services/mfa.js";
import { issueTokens, listSessions, revokeAllSessions, revokeSession, type Amr } from "../services/sessions.js";
import { audit } from "../services/audit.js";
import { serializeUser } from "../services/serializers.js";
import { createWorkspace } from "../services/workspace.js";
import { ACCOUNT_DELETION_REASON, planAccountDeletion, removePersonalData, scheduleWorkspaceDeletion } from "../services/lifecycle.js";
import { sendEmail } from "../services/email.js";
import { ssoFinish, ssoProviders, ssoStartUrl } from "../services/sso.js";
import { completeVerification, initialVerifiedAt, isVerified, notVerifiedError, sendVerificationEmail, userForVerificationToken, verificationPending, verificationRequired } from "../services/email-verification.js";
import { RESET_TTL_MINUTES, completePasswordReset, emailDeliveryEnabled, maskEmail, notifyPasswordChanged, requestPasswordReset, userForResetToken } from "../services/password-reset.js";

const email = z.string().trim().toLowerCase().email().max(254);
const password = z.string().min(10, "Use at least 10 characters").max(200);

export { issueTokens };

/** Domain capture: a workspace that turned it on and owns this email domain. */
async function capturingWorkspace(emailAddr: string) {
  const domain = emailAddr.split("@")[1]?.toLowerCase();
  if (!domain || isConsumerDomain(domain)) return null;
  const rows = await db.select({ id: workspaces.id, settings: workspaces.settings }).from(workspaces).where(sql`${domain} = any(${workspaces.domains})`);
  for (const w of rows) {
    if (!policyFrom(w.settings as Record<string, unknown>).domainCapture) continue;
    // The domain must belong to one of the workspace's owners or admins.
    const [admin] = await db.select({ id: memberships.id }).from(memberships).where(and(eq(memberships.workspaceId, w.id), eq(memberships.status, "active"), inArray(memberships.role, ["owner", "admin"]), sql`lower(${memberships.email}) like ${"%@" + domain}`)).limit(1);
    if (admin) return w.id;
  }
  return null;
}

async function meFor(userId: string) {
  const [u] = await db.select().from(users).where(eq(users.id, userId));
  const ms = await db
    .select({ id: workspaces.id, name: workspaces.name, slug: workspaces.slug, plan: workspaces.plan, region: workspaces.region, role: memberships.role })
    .from(memberships)
    .innerJoin(workspaces, eq(workspaces.id, memberships.workspaceId))
    .where(and(eq(memberships.userId, userId), eq(memberships.status, "active")));
  return { user: serializeUser(u), workspaces: ms };
}

export const authRoutes: FastifyPluginAsyncZod = async (app) => {
  const tags = ["auth"];
  const loginLimit = { config: { rateLimit: { max: config.AUTH_RATE_LIMIT_PER_MINUTE, timeWindow: "1 minute" } } };

  app.post("/auth/signup", { ...loginLimit, schema: { tags, security: [], body: z.object({ name: z.string().trim().min(1).max(100), email, password, workspaceName: z.string().trim().min(1).max(100) }) } }, async (req, reply) => {
    if (!config.SIGNUP_ENABLED) throw forbidden("Sign-ups are disabled; ask an admin for an invite");
    const { name, email: em, password: pw, workspaceName } = req.body;
    const [existing] = await db.select({ id: users.id, emailVerifiedAt: users.emailVerifiedAt }).from(users).where(eq(users.email, em));
    if (existing && !isVerified(existing)) throw new AppError(409, "email_not_verified", "An account with this email is waiting to be confirmed. Check your inbox for the link, or reset your password to take it over.");
    if (existing) throw conflict("An account with this email already exists");
    const userId = newId("usr");
    const passwordHash = await hashPassword(pw);
    const pending = verificationRequired();
    // Domain capture puts people straight into someone else's workspace, so it waits until the address is proven.
    const captured = pending ? null : await capturingWorkspace(em);
    const workspaceId = await db.transaction(async (tx) => {
      await tx.insert(users).values({ id: userId, email: em, name, passwordHash, emailVerifiedAt: initialVerifiedAt(), lastActiveAt: new Date() });
      if (pending && (await capturingWorkspace(em))) return null; // joins on verification
      if (captured) {
        await tx.insert(memberships).values({ id: newId("mem"), workspaceId: captured, userId, email: em, name, role: "member", status: "active", lastActiveAt: new Date() });
        return captured;
      }
      return createWorkspace(tx, { name: workspaceName, owner: { userId, name, email: em } });
    });
    if (captured) await audit({ workspaceId: captured, actor: name, actorId: userId, action: "member.joined", target: `${em} (domain capture)`, ip: req.ip });
    if (pending) {
      const [u] = await db.select().from(users).where(eq(users.id, userId));
      const { sent } = await sendVerificationEmail(u, req.log, "signup");
      return reply.status(201).send(verificationPending(u, sent));
    }
    return reply.status(201).send({ ...(await issueTokens(userId, req.headers["user-agent"], { ip: req.ip })), ...(await meFor(userId)), workspaceId, joinedExisting: !!captured });
  });

  app.post("/auth/login", { ...loginLimit, schema: { tags, security: [], body: z.object({ email, password: z.string().min(1) }) } }, async (req) => {
    const [u] = await db.select().from(users).where(eq(users.email, req.body.email));
    if (!u || !(await verifyPassword(req.body.password, u.passwordHash))) throw unauthorized("Email or password is incorrect");
    if (u.blockedAt) throw new AppError(403, "account_blocked", "This account has been blocked. Contact support@anvita.ai.");
    // Organisations that enforce SAML don't allow password sign-in for their domains.
    const sso = await ssoForEmail(req.body.email);
    if (sso?.enforced) throw new AppError(403, "sso_required", "Your organisation requires single sign-on", { loginUrl: samlLoginUrl(sso.workspaceId) });
    // Only after the password checks out, so this doesn't reveal which addresses have accounts.
    if (!isVerified(u)) throw notVerifiedError(u, (await sendVerificationEmail(u, req.log, "signin")).sent);
    if (u.mfaEnabled) return { mfaRequired: true, mfaToken: await createMfaChallenge({ userId: u.id, amr: "pwd" }) };
    await db.update(users).set({ lastActiveAt: new Date() }).where(eq(users.id, u.id));
    return { ...(await issueTokens(u.id, req.headers["user-agent"], { ip: req.ip })), ...(await meFor(u.id)) };
  });

  /**
   * Second step of sign-in for people with two-step verification on, after a password or after
   * Google / Microsoft sign-in. Takes a code from the authenticator app or a recovery code.
   */
  app.post("/auth/mfa", { ...loginLimit, schema: { tags, security: [], body: z.object({ mfaToken: z.string(), code: z.string().trim().min(6).max(20) }) } }, async (req) => {
    const c = await readMfaChallenge(req.body.mfaToken);
    if (!c) throw unauthorized("Sign-in took too long. Start again.");
    const [u] = await db.select().from(users).where(eq(users.id, c.userId));
    if (!u || u.blockedAt) throw unauthorized("Sign-in took too long. Start again.");
    if (!u.mfaEnabled) throw unauthorized("Two-step verification was turned off. Sign in again.");
    const f = await checkSecondFactor(u, req.body.code);
    if (!f.ok) {
      await auditForUser(u, "user.mfa_failed", req.ip);
      throw unauthorized("That code isn't right. Check your authenticator app and try again.");
    }
    if (f.method === "recovery") {
      notifyMfa(u, "recovery_used", { ip: req.ip, userAgent: req.headers["user-agent"], remaining: f.remaining }, req.log);
      await auditForUser(u, "user.mfa_recovery_code_used", req.ip, `${u.email} (${f.remaining} left)`);
    }
    await db.update(users).set({ lastActiveAt: new Date() }).where(eq(users.id, u.id));
    const tokens = await issueTokens(u.id, req.headers["user-agent"], { ip: req.ip, amr: c.amr === "sso" ? "sso+otp" : "pwd+otp" });
    return {
      ...tokens,
      ...(await meFor(u.id)),
      ...(c.workspaceId ? { workspaceId: c.workspaceId } : {}),
      ...(c.redirect ? { redirect: c.redirect } : {}),
      ...(f.method === "recovery" ? { recoveryCodeUsed: true, recoveryCodesRemaining: f.remaining } : {}),
    };
  });

  /** Rotating refresh tokens: each use revokes the old token and issues a new pair. */
  app.post("/auth/refresh", { ...loginLimit, schema: { tags, security: [], body: z.object({ refreshToken: z.string().min(10) }) } }, async (req) => {
    const hash = sha256(req.body.refreshToken);
    const [rt] = await db.select().from(refreshTokens).where(eq(refreshTokens.tokenHash, hash));
    if (!rt) throw unauthorized("Invalid refresh token");
    if (rt.revokedAt) {
      // Reuse of a rotated token suggests theft: revoke every session for this user.
      await db.update(refreshTokens).set({ revokedAt: new Date() }).where(and(eq(refreshTokens.userId, rt.userId), isNull(refreshTokens.revokedAt)));
      throw unauthorized("Refresh token was already used; please sign in again");
    }
    if (rt.expiresAt < new Date()) throw unauthorized("Session expired; please sign in again");
    await db.update(refreshTokens).set({ revokedAt: new Date() }).where(eq(refreshTokens.id, rt.id));
    // Same session: keeps its id, original sign-in time and method.
    return issueTokens(rt.userId, req.headers["user-agent"], { ip: req.ip, sessionId: rt.sessionId ?? undefined, authTime: rt.authTime ?? rt.createdAt, amr: rt.amr as Amr });
  });

  app.post("/auth/logout", { schema: { tags, security: [], body: z.object({ refreshToken: z.string() }) } }, async (req, reply) => {
    await db.update(refreshTokens).set({ revokedAt: new Date() }).where(and(eq(refreshTokens.tokenHash, sha256(req.body.refreshToken)), isNull(refreshTokens.revokedAt)));
    return reply.status(204).send();
  });

  app.get("/auth/invites/:token", { schema: { tags, security: [], params: z.object({ token: z.string() }) } }, async (req) => {
    const [m] = await db
      .select({ email: memberships.email, name: memberships.name, role: memberships.role, workspace: workspaces.name })
      .from(memberships)
      .innerJoin(workspaces, eq(workspaces.id, memberships.workspaceId))
      .where(and(eq(memberships.inviteTokenHash, sha256(req.params.token)), eq(memberships.status, "invited"), gt(memberships.createdAt, new Date(Date.now() - 14 * 86400_000))));
    if (!m) throw badRequest("This invite link is invalid or has expired");
    const [u] = await db.select({ id: users.id }).from(users).where(eq(users.email, m.email.toLowerCase()));
    return { ...m, hasAccount: !!u };
  });

  /** Accept an invite: creates the account if needed (password required), or attaches an existing one (password must match). */
  app.post("/auth/accept-invite", { ...loginLimit, schema: { tags, security: [], body: z.object({ token: z.string(), name: z.string().trim().min(1).max(100).optional(), password }) } }, async (req) => {
    const [m] = await db.select().from(memberships).where(and(eq(memberships.inviteTokenHash, sha256(req.body.token)), eq(memberships.status, "invited")));
    if (!m || m.createdAt < new Date(Date.now() - 14 * 86400_000)) throw badRequest("This invite link is invalid or has expired");
    const [existing] = await db.select().from(users).where(eq(users.email, m.email.toLowerCase()));
    let userId: string;
    if (existing) {
      if (!(await verifyPassword(req.body.password, existing.passwordHash))) throw unauthorized("An account with this email exists; enter its password to join");
      userId = existing.id;
    } else {
      userId = newId("usr");
      await db.insert(users).values({ id: userId, email: m.email.toLowerCase(), name: req.body.name ?? m.name, passwordHash: await hashPassword(req.body.password), emailVerifiedAt: initialVerifiedAt() });
    }
    const [u] = await db.select().from(users).where(eq(users.id, userId));
    // Invite links can be copied and shared, so they don't prove who owns the address. The
    // membership is activated when the email is confirmed (see completeVerification).
    if (!isVerified(u)) return verificationPending(u, (await sendVerificationEmail(u, req.log, "invite")).sent);
    await db.update(memberships).set({ userId, status: "active", inviteTokenHash: null, name: req.body.name ?? m.name, lastActiveAt: new Date() }).where(eq(memberships.id, m.id));
    await audit({ workspaceId: m.workspaceId, actor: req.body.name ?? m.name, actorId: userId, action: "member.joined", target: m.email, ip: req.ip });
    // An existing account with two-step on still needs its code to sign in.
    if (u.mfaEnabled) return { mfaRequired: true, mfaToken: await createMfaChallenge({ userId, amr: "pwd", workspaceId: m.workspaceId }), workspaceId: m.workspaceId };
    return { ...(await issueTokens(userId, req.headers["user-agent"])), ...(await meFor(userId)), workspaceId: m.workspaceId };
  });

  // ─── Forgot / reset password ───

  /**
   * Start a reset. The answer is the same whether or not the email has an account (no account
   * discovery); `delivery` only says whether this server can send email at all.
   */
  app.post("/auth/password/forgot", { ...loginLimit, schema: { tags, security: [], body: z.object({ email }) } }, async (req, reply) => {
    await requestPasswordReset(req.body.email, req.log);
    return reply.status(202).send({ ok: true, delivery: emailDeliveryEnabled() ? "email" : "unavailable", expiresInMinutes: RESET_TTL_MINUTES });
  });

  /** Check a reset link before showing the form. */
  app.post("/auth/password/reset/check", { ...loginLimit, schema: { tags, security: [], body: z.object({ token: z.string().min(20).max(2000) }) } }, async (req) => {
    const u = await userForResetToken(req.body.token);
    if (!u) throw badRequest("This reset link is invalid, expired or already used. Request a new one.");
    return { email: maskEmail(u.email), mfaEnabled: u.mfaEnabled };
  });

  /** Set a new password from a reset link. Signs the account out everywhere; the person then signs in normally (with 2-step verification if on). */
  app.post("/auth/password/reset", { ...loginLimit, schema: { tags, security: [], body: z.object({ token: z.string().min(20).max(2000), password }) } }, async (req, reply) => {
    const u = await userForResetToken(req.body.token);
    if (!u) throw badRequest("This reset link is invalid, expired or already used. Request a new one.");
    const sso = await ssoForEmail(u.email);
    if (sso?.enforced) throw new AppError(403, "sso_required", "Your organisation requires single sign-on", { loginUrl: samlLoginUrl(sso.workspaceId) });
    await completePasswordReset(u, req.body.password, req.log);
    // The link arrived by email, so the address is proven: a pending account becomes usable.
    if (!u.emailVerifiedAt) await completeVerification(u, { ip: req.ip, capture: capturingWorkspace });
    const ms = await db.select({ workspaceId: memberships.workspaceId }).from(memberships).where(and(eq(memberships.userId, u.id), eq(memberships.status, "active")));
    for (const m of ms) await audit({ workspaceId: m.workspaceId, actor: u.name, actorId: u.id, action: "user.password_reset", target: u.email, ip: req.ip });
    return reply.status(204).send();
  });

  // ─── Email verification ───

  /**
   * Confirm an address from the emailed link. Activates the account (accepting invites, domain
   * capture or creating a workspace) and signs the person in, since the link proves they own the
   * inbox, the same proof a password reset relies on.
   */
  app.post("/auth/email/verify", { ...loginLimit, schema: { tags, security: [], body: z.object({ token: z.string().min(20).max(2000) }) } }, async (req) => {
    const u = await userForVerificationToken(req.body.token);
    if (!u) throw new AppError(400, "verification_invalid", "This link is invalid, expired or already used. Sign in to get a new one.");
    const { workspaceId, created } = await completeVerification(u, { ip: req.ip, capture: capturingWorkspace });
    await audit({ workspaceId, actor: u.name, actorId: u.id, action: "user.email_verified", target: u.email, ip: req.ip });
    const sso = await ssoForEmail(u.email);
    if (sso?.enforced) return { verified: true, signedIn: false, loginUrl: samlLoginUrl(sso.workspaceId) };
    return { verified: true, signedIn: true, ...(await issueTokens(u.id, req.headers["user-agent"], { ip: req.ip, amr: u.passwordHash ? "pwd" : "sso" })), ...(await meFor(u.id)), workspaceId, redirect: created ? "/onboarding" : "/home" };
  });

  /** Send the link again. Same answer whether or not the address has an account (no account discovery). */
  app.post("/auth/email/resend", { ...loginLimit, schema: { tags, security: [], body: z.object({ email }) } }, async (req, reply) => {
    const [u] = await db.select().from(users).where(eq(users.email, req.body.email));
    if (u && !isVerified(u)) await sendVerificationEmail(u, req.log, "resend");
    return reply.status(202).send({ ok: true, delivery: emailDeliveryEnabled() ? "email" : "unavailable" });
  });

  // ─── Single sign-on (Google, Microsoft) ───

  app.get("/auth/sso/providers", { schema: { tags, security: [] } }, async () => ssoProviders());

  app.get("/auth/sso/:provider/start", { ...loginLimit, schema: { tags, security: [], params: z.object({ provider: z.enum(["google", "microsoft"]) }), querystring: z.object({ redirect: z.string().max(300).default("/home") }) } }, async (req, reply) => {
    const redirect = req.query.redirect.startsWith("/") && !req.query.redirect.startsWith("//") ? req.query.redirect : "/home";
    return reply.redirect(await ssoStartUrl(req.params.provider, redirect));
  });

  /**
   * SSO callback: verify the ID token, then sign in the matching user — creating the account (and
   * a workspace) on first sign-in and activating pending invites for that email. Tokens go back
   * to the web app in the URL fragment so they never reach server logs.
   */
  app.get("/auth/sso/:provider/callback", { schema: { tags, security: [], hide: true, params: z.object({ provider: z.enum(["google", "microsoft"]) }), querystring: z.object({ code: z.string().optional(), state: z.string().optional(), error: z.string().optional(), error_description: z.string().optional() }) } }, async (req, reply) => {
    const fail = (msg: string) => reply.redirect(`${config.WEB_URL}/login?sso_error=${encodeURIComponent(msg.slice(0, 200))}`);
    if (req.query.error || !req.query.code || !req.query.state) return fail(req.query.error_description ?? req.query.error ?? "Sign-in was cancelled");
    let id;
    try {
      id = await ssoFinish(req.params.provider, req.query.code, req.query.state);
    } catch (e) {
      req.log.warn({ err: e }, "sso failed");
      return fail((e as Error).message);
    }
    // Microsoft: find the person by Microsoft's stable ID first; an email Microsoft doesn't vouch
    // for may create a new account (confirmed by Medha's own email link) but never opens one.
    let [u] = id.subject ? await db.select().from(users).where(eq(users.microsoftId, id.subject)) : [];
    if (!u) {
      if (!id.email) return fail("Your Microsoft account didn't share an email address. Ask your Microsoft admin to set your email, or sign in with your password.");
      [u] = await db.select().from(users).where(eq(users.email, id.email));
      if (u && !id.emailTrusted) return fail("Microsoft didn't confirm that you own this email address, so it can't open your existing Medha account. Sign in with your password instead, or ask your Microsoft admin to verify your company's email domain.");
      if (u && id.subject && !u.microsoftId) [u] = await db.update(users).set({ microsoftId: id.subject }).where(eq(users.id, u.id)).returning();
    }
    let workspaceId: string | null = null;
    if (!u) {
      if (!config.SIGNUP_ENABLED && !id.emailTrusted) return fail("Microsoft didn't confirm that you own this email address. Ask your Microsoft admin to verify your company's email domain, or ask a Medha admin for an invite.");
      if (!config.SIGNUP_ENABLED) {
        const [invited] = await db.select().from(memberships).where(and(eq(memberships.email, id.email), eq(memberships.status, "invited")));
        if (!invited) return fail("No Medha account for this email — ask an admin for an invite");
      }
      const userId = newId("usr");
      [u] = await db.insert(users).values({ id: userId, email: id.email, name: id.name, microsoftId: id.subject, emailVerifiedAt: initialVerifiedAt(), lastActiveAt: new Date() }).returning();
    }
    if (u.blockedAt) return fail("This account has been blocked. Contact support@anvita.ai.");
    // Google and Microsoft sign-ins confirm the address with Medha's own email link too; the
    // account (and any invites or workspace) is activated when it's clicked.
    if (!isVerified(u)) {
      const p = verificationPending(u, (await sendVerificationEmail(u, req.log, "signup")).sent);
      return reply.redirect(`${config.WEB_URL}/verify-email?${new URLSearchParams({ email: p.email, sent: p.emailSent ? "1" : "0", delivery: p.delivery })}`);
    }
    // Pending invites for this (verified) email are accepted automatically, but only when the
    // provider vouches for the address; otherwise Medha's own email link accepts them.
    if (id.emailTrusted) await db.update(memberships).set({ userId: u.id, status: "active", sso: true, inviteTokenHash: null, lastActiveAt: new Date() }).where(and(eq(memberships.email, id.email), eq(memberships.status, "invited")));
    const [m] = await db.select().from(memberships).where(and(eq(memberships.userId, u.id), eq(memberships.status, "active")));
    if (!m) {
      const domain = u.email.split("@")[1];
      const consumer = ["gmail.com", "outlook.com", "hotmail.com", "yahoo.com", "icloud.com", "live.com"].includes(domain);
      workspaceId = await db.transaction((tx) => createWorkspace(tx, { name: consumer ? `${id.name.split(" ")[0]}'s workspace` : domain.split(".")[0].replace(/^./, (c) => c.toUpperCase()), owner: { userId: u.id, name: u.name, email: u.email } }));
    } else workspaceId = m.workspaceId;
    // Two-step verification applies to Google and Microsoft sign-in too: the web app asks for the
    // code, then exchanges this short-lived challenge for tokens at /auth/mfa.
    if (u.mfaEnabled) {
      const mfaToken = await createMfaChallenge({ userId: u.id, amr: "sso", workspaceId: workspaceId ?? undefined, redirect: m ? id.redirect : "/onboarding" });
      return reply.redirect(`${config.WEB_URL}/auth/callback#${new URLSearchParams({ mfa_token: mfaToken, email: maskEmail(u.email) })}`);
    }
    await db.update(users).set({ lastActiveAt: new Date() }).where(eq(users.id, u.id));
    const t = await issueTokens(u.id, req.headers["user-agent"], { ip: req.ip, amr: "sso" });
    const frag = new URLSearchParams({ access_token: t.accessToken, refresh_token: t.refreshToken, workspace_id: workspaceId ?? "", redirect: m ? id.redirect : "/onboarding" });
    return reply.redirect(`${config.WEB_URL}/auth/callback#${frag}`);
  });

  app.get("/me", { preHandler: app.authenticateUser, schema: { tags } }, async (req) => {
    const a = auth(req);
    if (a.support) {
      // Read-only support session: the staff member isn't a user here, so describe the session instead.
      const [ws] = await db.select({ id: workspaces.id, name: workspaces.name, slug: workspaces.slug, plan: workspaces.plan, region: workspaces.region }).from(workspaces).where(eq(workspaces.id, a.workspaceId));
      return {
        user: { id: a.userId, name: a.userName, email: a.email, title: "Medha Support", language: "en", timezone: "Asia/Kolkata", support: true },
        workspaces: ws ? [{ ...ws, role: "viewer" }] : [],
        currentWorkspaceId: a.workspaceId,
        role: "viewer",
        support: { grantId: a.support.grantId, readOnly: true },
        security: { mfaEnabled: false, hasPassword: false, sessionMethod: "support", mfaRequired: false, ip: req.ip },
      };
    }
    const [u] = await db.select({ mfaEnabled: users.mfaEnabled, hasPassword: users.passwordHash, enrolledAt: users.mfaEnrolledAt, codes: users.recoveryCodes, codesAt: users.recoveryCodesAt }).from(users).where(eq(users.id, a.userId!));
    const policy = a.workspaceId ? await securityPolicy(a.workspaceId) : null;
    return {
      ...(await meFor(a.userId!)),
      currentWorkspaceId: a.workspaceId || null,
      role: a.workspaceId ? a.role : null,
      security: {
        mfaEnabled: !!u?.mfaEnabled,
        hasPassword: !!u?.hasPassword,
        sessionMethod: a.amr ?? null,
        mfaRequired: !!policy?.mfa && (a.amr ?? "pwd") === "pwd",
        ip: req.ip,
        mfaEnrolledAt: u?.mfaEnabled ? (u.enrolledAt?.toISOString() ?? null) : null,
        recoveryCodes: u?.mfaEnabled ? { total: RECOVERY_CODES_COUNT, remaining: u.codes.length, generatedAt: u.codesAt?.toISOString() ?? null } : null,
      },
    };
  });

  // ─── Two-step verification ───
  // Available to every account, whatever the sign-in method. Changes ask for a current code,
  // email the person and are audited in each of their workspaces.

  const mfaLimit = { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } };
  const code6 = z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code from your authenticator app");
  const anyCode = z.string().trim().min(6).max(20);
  // 400, not 401: the session is fine, only the code was wrong (a 401 would make the app refresh tokens).
  const wrongCode = () => new AppError(400, "invalid_code", "That code isn't right. Check your authenticator app and try again.");
  const ctx = (req: { ip: string; headers: { "user-agent"?: string } }) => ({ ip: req.ip, userAgent: req.headers["user-agent"] });
  const ownUser = async (req: Parameters<typeof auth>[0]) => {
    const a = auth(req);
    if (a.support) throw forbidden("Support sessions can't change a customer's two-step verification");
    const [u] = await db.select().from(users).where(eq(users.id, a.userId!));
    if (!u) throw unauthorized("User no longer exists");
    return { a, u };
  };
  /** Same session, upgraded to say it was verified with a second factor. */
  const upgraded = (u: { id: string }, a: ReturnType<typeof auth>, req: { ip: string; headers: { "user-agent"?: string } }) =>
    a.sessionId ? issueTokens(u.id, req.headers["user-agent"], { ip: req.ip, sessionId: a.sessionId, authTime: a.authTime, amr: a.amr?.startsWith("sso") ? "sso+otp" : "pwd+otp" }) : Promise.resolve(null);

  /** Step 1 of turning it on: a new secret to scan. Nothing changes until it's confirmed. */
  app.post("/me/mfa/setup", { ...mfaLimit, preHandler: app.authenticateUser, schema: { tags } }, async (req) => {
    const { u } = await ownUser(req);
    if (u.mfaEnabled) throw conflict("Two-step verification is already on. To use a new phone, choose “Move to a new phone”.");
    const secret = newTotpSecret();
    await db.update(users).set({ totpPendingEnc: encrypt(secret) }).where(eq(users.id, u.id));
    return { secret, otpauthUrl: otpauthUrl(secret, u.email), account: u.email };
  });

  /** Step 2: a code from the app proves it's set up. Returns recovery codes (shown once) and upgrades this session. */
  app.post("/me/mfa/enable", { ...mfaLimit, preHandler: app.authenticateUser, schema: { tags, body: z.object({ code: code6 }) } }, async (req) => {
    const { a, u } = await ownUser(req);
    if (u.mfaEnabled) throw conflict("Two-step verification is already on");
    if (!u.totpPendingEnc) throw badRequest("Setup expired. Start again to get a new QR code.");
    const secret = decrypt(u.totpPendingEnc);
    const step = matchTotp(secret, req.body.code);
    if (step === null) throw new AppError(400, "invalid_code", "That code isn't right. Check that your phone's time is set automatically, then try the newest code.");
    const { codes, hashes } = newRecoveryCodeSet();
    const now = new Date();
    await db.update(users).set({ mfaEnabled: true, totpSecretEnc: encrypt(secret), totpPendingEnc: null, totpLastStep: step, mfaEnrolledAt: now, recoveryCodes: hashes, recoveryCodesAt: now }).where(eq(users.id, u.id));
    await auditForUser(u, "mfa.enabled", req.ip);
    notifyMfa(u, "enabled", ctx(req), req.log);
    return { recoveryCodes: codes, ...((await upgraded(u, a, req)) ?? {}) };
  });

  /** Abandon a setup (or a move to a new phone) that wasn't finished. */
  app.post("/me/mfa/setup/cancel", { preHandler: app.authenticateUser, schema: { tags } }, async (req, reply) => {
    const { u } = await ownUser(req);
    await db.update(users).set({ totpPendingEnc: null }).where(eq(users.id, u.id));
    return reply.status(204).send();
  });

  /** A new set of recovery codes; the old set stops working. Needs a current authenticator code. */
  app.post("/me/mfa/recovery-codes", { ...mfaLimit, preHandler: app.authenticateUser, schema: { tags, body: z.object({ code: code6 }) } }, async (req) => {
    const { u } = await ownUser(req);
    if (!u.mfaEnabled) throw badRequest("Turn on two-step verification first");
    const f = await checkSecondFactor(u, req.body.code, { allowRecovery: false });
    if (!f.ok) throw wrongCode();
    const { codes, hashes } = newRecoveryCodeSet();
    const now = new Date();
    await db.update(users).set({ recoveryCodes: hashes, recoveryCodesAt: now }).where(eq(users.id, u.id));
    await auditForUser(u, "mfa.recovery_codes_regenerated", req.ip);
    notifyMfa(u, "recovery_regenerated", ctx(req), req.log);
    return { recoveryCodes: codes, generatedAt: now.toISOString() };
  });

  /**
   * Move to a new phone or authenticator app, step 1. A code from the current app, or a recovery
   * code if the phone is lost, returns a new secret to scan. Nothing changes until step 2.
   */
  app.post("/me/mfa/change", { ...mfaLimit, preHandler: app.authenticateUser, schema: { tags, body: z.object({ code: anyCode }) } }, async (req) => {
    const { u } = await ownUser(req);
    if (!u.mfaEnabled) throw badRequest("Turn on two-step verification first");
    const f = await checkSecondFactor(u, req.body.code);
    if (!f.ok) throw wrongCode();
    if (f.method === "recovery") notifyMfa(u, "recovery_used", { ...ctx(req), remaining: f.remaining }, req.log);
    const secret = newTotpSecret();
    await db.update(users).set({ totpPendingEnc: encrypt(secret) }).where(eq(users.id, u.id));
    return { secret, otpauthUrl: otpauthUrl(secret, u.email), account: u.email };
  });

  /** Step 2: a code from the NEW app swaps it in, replaces the recovery codes and signs out other devices. */
  app.post("/me/mfa/change/confirm", { ...mfaLimit, preHandler: app.authenticateUser, schema: { tags, body: z.object({ code: code6 }) } }, async (req) => {
    const { a, u } = await ownUser(req);
    if (!u.mfaEnabled || !u.totpPendingEnc) throw badRequest("This change expired. Start again.");
    const secret = decrypt(u.totpPendingEnc);
    const step = matchTotp(secret, req.body.code);
    if (step === null) throw new AppError(400, "invalid_code", "That code isn't right. Use the code from the NEW app you just added.");
    const { codes, hashes } = newRecoveryCodeSet();
    const now = new Date();
    await db.update(users).set({ totpSecretEnc: encrypt(secret), totpPendingEnc: null, totpLastStep: step, mfaEnrolledAt: now, recoveryCodes: hashes, recoveryCodesAt: now }).where(eq(users.id, u.id));
    const others = await revokeAllSessions(u.id);
    const tokens = await issueTokens(u.id, req.headers["user-agent"], { ip: req.ip, sessionId: a.sessionId, authTime: a.authTime, amr: a.amr?.startsWith("sso") ? "sso+otp" : "pwd+otp" });
    await auditForUser(u, "mfa.authenticator_changed", req.ip);
    notifyMfa(u, "authenticator_changed", ctx(req), req.log);
    return { recoveryCodes: codes, ...tokens, signedOutSessions: Math.max(0, others - 1) };
  });

  /** Turn it off with a current code or a recovery code. Refused while a workspace requires it. */
  app.post("/me/mfa/disable", { ...mfaLimit, preHandler: app.authenticateUser, schema: { tags, body: z.object({ code: anyCode }) } }, async (req, reply) => {
    const { u } = await ownUser(req);
    if (!u.mfaEnabled) return reply.status(204).send();
    const ms = await db.select({ workspaceId: memberships.workspaceId, name: workspaces.name }).from(memberships).innerJoin(workspaces, eq(workspaces.id, memberships.workspaceId)).where(and(eq(memberships.userId, u.id), eq(memberships.status, "active")));
    for (const m of ms) if ((await securityPolicy(m.workspaceId)).mfa) throw badRequest(`${m.name} requires two-step verification, so it can't be turned off. Use “Move to a new phone” to change apps.`);
    const f = await checkSecondFactor(u, req.body.code);
    if (!f.ok) throw wrongCode();
    await db.update(users).set({ mfaEnabled: false, totpSecretEnc: null, totpPendingEnc: null, totpLastStep: null, mfaEnrolledAt: null, recoveryCodes: [], recoveryCodesAt: null }).where(eq(users.id, u.id));
    await auditForUser(u, "mfa.disabled", req.ip);
    notifyMfa(u, "disabled", ctx(req), req.log);
    return reply.status(204).send();
  });

  // ─── Sessions ───

  app.get("/me/sessions", { preHandler: app.authenticateUser, schema: { tags } }, async (req) => {
    const a = auth(req);
    return { data: (await listSessions(a.userId!)).map((s) => ({ ...s, current: s.id === a.sessionId })) };
  });

  app.delete("/me/sessions/:id", { preHandler: app.authenticateUser, schema: { tags, params: z.object({ id: z.string() }) } }, async (req, reply) => {
    const a = auth(req);
    if (!(await revokeSession(a.userId!, req.params.id))) throw badRequest("Session not found");
    return reply.status(204).send();
  });

  /** Sign out everywhere else. */
  app.post("/me/sessions/revoke-others", { preHandler: app.authenticateUser, schema: { tags } }, async (req) => {
    const a = auth(req);
    let n = 0;
    for (const s of await listSessions(a.userId!)) if (s.id !== a.sessionId) n += await revokeSession(a.userId!, s.id);
    return { revoked: n };
  });

  app.patch(
    "/me",
    {
      preHandler: app.authenticateUser,
      schema: {
        tags,
        body: z.object({
          name: z.string().trim().min(1).max(100).optional(),
          title: z.string().max(100).optional(),
          language: z.enum(["en", "hi"]).optional(),
          timezone: z.string().max(64).optional(),
          approvalChannel: z.enum(["slack", "whatsapp", "email"]).optional(),
          digest: z.enum(["daily", "weekly", "off"]).optional(),
          quietHours: z.boolean().optional(),
          phone: z.string().trim().transform((v) => v.replace(/[\s()+-]/g, "")).pipe(z.string().regex(/^(\d{10,15})?$/, "Use a phone number with country code, e.g. +91 98200 11223")).optional(),
        }),
      },
    },
    async (req) => {
      const a = auth(req);
      const body = { ...req.body, ...(req.body.phone !== undefined ? { phone: req.body.phone || null } : {}) };
      const [u] = await db.update(users).set(body).where(eq(users.id, a.userId!)).returning();
      if (req.body.name) await db.update(memberships).set({ name: req.body.name }).where(eq(memberships.userId, a.userId!));
      return serializeUser(u);
    },
  );

  // ─── Browser push ───
  app.get("/push/key", { schema: { tags } }, async () => ({ enabled: pushEnabled(), publicKey: pushEnabled() ? config.VAPID_PUBLIC_KEY : null }));
  app.post("/me/push-subscriptions", { preHandler: app.authenticateUser, schema: { tags, body: z.object({ endpoint: z.string().url().max(2000), keys: z.object({ p256dh: z.string().max(200), auth: z.string().max(100) }) }) } }, async (req, reply) => {
    if (!pushEnabled()) throw badRequest("Browser push isn't configured on this server (VAPID keys)");
    await subscribePush(auth(req).userId!, req.body, req.headers["user-agent"]);
    return reply.status(204).send();
  });
  app.post("/me/push-subscriptions/remove", { preHandler: app.authenticateUser, schema: { tags, body: z.object({ endpoint: z.string().max(2000) }) } }, async (req, reply) => {
    await unsubscribePush(req.body.endpoint);
    return reply.status(204).send();
  });

  /**
   * Change the password while signed in. Every other session is signed out; this one stays
   * signed in with fresh tokens (same session id, sign-in time and method).
   */
  app.post("/me/password", { preHandler: app.authenticateUser, ...loginLimit, schema: { tags, body: z.object({ currentPassword: z.string().min(1).max(200), newPassword: password }) } }, async (req) => {
    const a = auth(req);
    if (a.support) throw forbidden("Support sessions can't change a customer's password");
    const [u] = await db.select().from(users).where(eq(users.id, a.userId!));
    if (!u.passwordHash) throw badRequest("You sign in with single sign-on and don't have a Medha password yet. Use “Email me a link” to set one.");
    // Wrong current password: 400 (not 401), so the app doesn't treat it as an expired session.
    if (!(await verifyPassword(req.body.currentPassword, u.passwordHash))) throw new AppError(400, "invalid_password", "Current password is incorrect");
    if (await verifyPassword(req.body.newPassword, u.passwordHash)) throw badRequest("Choose a password different from your current one");
    await db.update(users).set({ passwordHash: await hashPassword(req.body.newPassword) }).where(eq(users.id, u.id));
    const others = await revokeAllSessions(u.id);
    const tokens = await issueTokens(u.id, req.headers["user-agent"], { ip: req.ip, sessionId: a.sessionId, authTime: a.authTime, amr: (a.amr as Amr | undefined) ?? "pwd" });
    notifyPasswordChanged(u, "your other devices were signed out", req.log);
    const ms = await db.select({ workspaceId: memberships.workspaceId }).from(memberships).where(and(eq(memberships.userId, u.id), eq(memberships.status, "active")));
    for (const m of ms) await audit({ workspaceId: m.workspaceId, actor: u.name, actorId: u.id, action: "user.password_changed", target: u.email, ip: req.ip });
    return { ...tokens, signedOutSessions: Math.max(0, others - 1) };
  });

  /**
   * Delete my account. Confirmed with the current password, or the email address for people who only
   * sign in with SSO. Refused while the person is the only owner of a workspace that has other
   * members. Workspaces where they're the only member are scheduled for deletion; in the others their
   * personal connections, private memories and notifications are removed. Every session ends.
   */
  app.post("/me/delete", { preHandler: app.authenticateUser, ...loginLimit, schema: { tags, body: z.object({ password: z.string().max(200).optional(), confirmEmail: z.string().trim().toLowerCase().max(254).optional() }) } }, async (req) => {
    const a = auth(req);
    if (a.support) throw forbidden("Support sessions can't delete a customer's account");
    const [u] = await db.select().from(users).where(eq(users.id, a.userId!));
    if (!u) throw unauthorized("User no longer exists");
    if (u.passwordHash) {
      // Wrong password: 400 (not 401), so the app doesn't treat it as an expired session.
      if (!req.body.password || !(await verifyPassword(req.body.password, u.passwordHash))) throw new AppError(400, "invalid_password", "Password is incorrect");
    } else if (req.body.confirmEmail !== u.email.toLowerCase()) {
      throw badRequest("Type your email address exactly to confirm");
    }
    const plan = await planAccountDeletion(u.id);
    for (const w of plan.remove) await scheduleWorkspaceDeletion(w.id, { actor: u.name, actorId: u.id, reason: ACCOUNT_DELETION_REASON, ip: req.ip });
    for (const w of plan.leave) {
      await removePersonalData(w, u.id);
      await audit({ workspaceId: w, actor: u.name, actorId: u.id, action: "user.account_deleted", target: u.email, ip: req.ip });
    }
    await revokeAllSessions(u.id);
    // Memberships, sessions, push subscriptions and feedback go with the user (ON DELETE CASCADE).
    await db.delete(users).where(eq(users.id, u.id));
    const gone = plan.remove.map((w) => w.name);
    void sendEmail({
      to: u.email,
      subject: "Your Medha account was deleted",
      text: `Hi ${u.name},\n\nYour Medha account (${u.email}) has been deleted and you've been signed out everywhere.${gone.length ? `\n\nYou were the only member of ${gone.join(", ")}, so ${gone.length === 1 ? "that workspace is" : "those workspaces are"} scheduled for permanent deletion. To restore ${gone.length === 1 ? "it" : "them"} within 7 days, reply to this email or write to support@anvita.ai.` : ""}\n\nIf you didn't do this, contact support@anvita.ai right away.\n`,
    }, req.log).catch(() => {});
    return { deleted: true, workspacesScheduledForDeletion: gone, workspacesLeft: plan.leave.length };
  });

  /** Create an additional workspace (the caller becomes its owner). */
  app.post("/workspaces", { preHandler: app.authenticateUser, schema: { tags: ["workspace"], body: z.object({ name: z.string().trim().min(1).max(100) }) } }, async (req, reply) => {
    const a = auth(req);
    const id = await db.transaction((tx) => createWorkspace(tx, { name: req.body.name, owner: { userId: a.userId!, name: a.userName, email: a.email! } }));
    return reply.status(201).send({ id });
  });
};
