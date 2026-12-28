import { SignJWT, jwtVerify } from "jose";
import { and, eq } from "drizzle-orm";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { memberships, users } from "../db/schema.js";
import { sha256 } from "../lib/crypto.js";
import { AppError } from "../lib/errors.js";
import { newId } from "../lib/ids.js";
import { audit } from "./audit.js";
import { sendEmail } from "./email.js";
import { emailDeliveryEnabled, maskEmail } from "./password-reset.js";
import { createWorkspace } from "./workspace.js";

/**
 * Email verification without a token table, like password reset:
 * - the link carries a signed JWT that expires after VERIFY_TTL_HOURS
 * - it embeds a fingerprint of the address and of "not verified yet", so it stops working the
 *   moment the account is verified (single use) or its email changes
 * - the token travels in the URL fragment (#token=…), which browsers never send to servers
 */
export const VERIFY_TTL_HOURS = 48;
const key = new TextEncoder().encode(`${config.JWT_SECRET}:email-verify`);
const fingerprint = (u: { email: string; emailVerifiedAt: Date | null }) => sha256(`ev:${u.email.toLowerCase()}:${u.emailVerifiedAt ? "verified" : "pending"}`).slice(0, 24);

type Log = { info: (o: object, m: string) => void; warn: (o: object, m: string) => void };
type User = typeof users.$inferSelect;

export const verificationRequired = () => config.EMAIL_VERIFICATION === "required";

/** The value for `emailVerifiedAt` on a newly created account. */
export const initialVerifiedAt = () => (verificationRequired() ? null : new Date());

export function isVerified(u: { emailVerifiedAt: Date | null }) {
  return !verificationRequired() || !!u.emailVerifiedAt;
}

export async function createVerificationToken(u: Pick<User, "id" | "email" | "emailVerifiedAt">) {
  return new SignJWT({ typ: "verify", fp: fingerprint(u) }).setProtectedHeader({ alg: "HS256" }).setSubject(u.id).setIssuedAt().setExpirationTime(`${VERIFY_TTL_HOURS}h`).sign(key);
}

export const verificationLink = (token: string) => `${config.WEB_URL.replace(/\/$/, "")}/verify-email#token=${encodeURIComponent(token)}`;

/** The unverified user a token is for; null when it's malformed, expired, already used or for a changed address. */
export async function userForVerificationToken(token: string): Promise<User | null> {
  let sub: string, fp: unknown;
  try {
    const { payload } = await jwtVerify(token, key, { algorithms: ["HS256"] });
    if (payload.typ !== "verify" || !payload.sub) return null;
    sub = payload.sub;
    fp = payload.fp;
  } catch {
    return null;
  }
  const [u] = await db.select().from(users).where(eq(users.id, sub));
  if (!u || u.blockedAt || u.emailVerifiedAt || fp !== fingerprint(u)) return null;
  return u;
}

// One email per address per minute, so the resend button can't be used to flood an inbox.
const lastSent = new Map<string, number>();
function throttled(email: string) {
  const now = Date.now();
  for (const [k, t] of lastSent) if (now - t > 60_000) lastSent.delete(k);
  if ((lastSent.get(email) ?? 0) > now - 60_000) return true;
  lastSent.set(email, now);
  return false;
}

/** For tests: forget the per-address cooldown. */
export const resetVerificationThrottle = () => lastSent.clear();

/**
 * Send (or resend) the verification email. Sent in the background so response timing doesn't
 * reveal anything. `sent` is false when the address is cooling down or already verified.
 */
export async function sendVerificationEmail(u: User, log: Log, reason: "signup" | "signin" | "resend" | "invite" = "signup"): Promise<{ sent: boolean }> {
  if (u.emailVerifiedAt || u.blockedAt || throttled(u.email.toLowerCase())) return { sent: false };
  const token = await createVerificationToken(u);
  const link = verificationLink(token);
  if (!emailDeliveryEnabled() && config.NODE_ENV !== "production") log.info({ to: u.email, link }, "email verification link (dev only; email delivery is off)");
  void sendEmail({ to: u.email, subject: "Confirm your email for Medha", text: verifyText(u.name, link, reason), html: verifyHtml(u.name, link, reason) }, log).catch((e: unknown) => log.warn({ err: e instanceof Error ? e.message : String(e) }, "verification email failed"));
  return { sent: true };
}

/** What sign-in/sign-up answers when the address still has to be confirmed. */
export function verificationPending(u: Pick<User, "email">, sent: boolean) {
  return { verificationRequired: true as const, email: maskEmail(u.email), emailSent: sent, delivery: emailDeliveryEnabled() ? ("email" as const) : ("unavailable" as const), expiresInHours: VERIFY_TTL_HOURS };
}

export function notVerifiedError(u: Pick<User, "email">, sent: boolean) {
  return new AppError(403, "email_not_verified", "Confirm your email address to sign in. We've emailed you a link.", verificationPending(u, sent));
}

const CONSUMER = new Set(["gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "yahoo.com", "icloud.com", "live.com", "proton.me", "protonmail.com"]);

/**
 * Mark the account verified and make sure it has somewhere to land: pending invites for this
 * (now proven) address are accepted, then domain capture, and only then a new workspace.
 * Returns the workspace to open and whether it was just created (→ onboarding).
 */
export async function completeVerification(u: User, opts: { ip?: string; capture?: (email: string) => Promise<string | null> } = {}) {
  await db.update(users).set({ emailVerifiedAt: new Date(), lastActiveAt: new Date() }).where(eq(users.id, u.id));
  const em = u.email.toLowerCase();
  const invited = await db.update(memberships).set({ userId: u.id, status: "active", inviteTokenHash: null, lastActiveAt: new Date() }).where(and(eq(memberships.email, em), eq(memberships.status, "invited"))).returning({ workspaceId: memberships.workspaceId });
  for (const m of invited) await audit({ workspaceId: m.workspaceId, actor: u.name, actorId: u.id, action: "member.joined", target: `${em} (email verified)`, ip: opts.ip });
  const [existing] = await db.select({ workspaceId: memberships.workspaceId }).from(memberships).where(and(eq(memberships.userId, u.id), eq(memberships.status, "active"))).limit(1);
  if (existing) return { workspaceId: existing.workspaceId, created: false };
  const captured = opts.capture ? await opts.capture(em) : null;
  if (captured) {
    await db.insert(memberships).values({ id: newId("mem"), workspaceId: captured, userId: u.id, email: em, name: u.name, role: "member", status: "active", lastActiveAt: new Date() });
    await audit({ workspaceId: captured, actor: u.name, actorId: u.id, action: "member.joined", target: `${em} (domain capture)`, ip: opts.ip });
    return { workspaceId: captured, created: false };
  }
  const domain = em.split("@")[1] ?? "";
  const name = CONSUMER.has(domain) || !domain ? `${u.name.split(" ")[0]}'s workspace` : domain.split(".")[0].replace(/^./, (c) => c.toUpperCase());
  const workspaceId = await db.transaction((tx) => createWorkspace(tx, { name, owner: { userId: u.id, name: u.name, email: em } }));
  return { workspaceId, created: true };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function lead(reason: string) {
  if (reason === "invite") return "You've accepted an invitation to Medha. Confirm this is your email address to finish joining.";
  if (reason === "signin") return "Someone (hopefully you) tried to sign in to Medha with this address, which hasn't been confirmed yet.";
  return "Thanks for signing up for Medha. Confirm this is your email address to finish creating your account.";
}

function verifyText(name: string, link: string, reason: string) {
  return `Hi ${name},\n\n${lead(reason)}\n\nConfirm your email: ${link}\n\nThe link works once and expires in ${VERIFY_TTL_HOURS} hours. If you didn't sign up for Medha, ignore this email and no account will be activated.\n\n— Medha by Anvita AI`;
}

function verifyHtml(name: string, link: string, reason: string) {
  const l = esc(link);
  return `<!doctype html><html><body style="margin:0;background:#f6f8fc;font-family:Inter,Segoe UI,Helvetica,Arial,sans-serif;color:#0b0f19">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:32px 16px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border:1px solid #e5e8f0;border-radius:16px;padding:32px">
<tr><td style="font-size:20px;font-weight:700;color:#1d4ed8;padding-bottom:20px">Medha</td></tr>
<tr><td style="font-size:18px;font-weight:600;padding-bottom:12px">Confirm your email address</td></tr>
<tr><td style="font-size:14px;line-height:22px;color:#3b4256;padding-bottom:24px">Hi ${esc(name)},<br><br>${esc(lead(reason))}</td></tr>
<tr><td style="padding-bottom:24px"><a href="${l}" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:12px 22px;border-radius:10px">Confirm email</a></td></tr>
<tr><td style="font-size:12px;line-height:18px;color:#6b7280">The link works once and expires in ${VERIFY_TTL_HOURS} hours. If the button doesn't work, paste this into your browser:<br><a href="${l}" style="color:#2563eb;word-break:break-all">${l}</a><br><br>If you didn't sign up for Medha, ignore this email and no account will be activated.</td></tr>
</table></td></tr></table></body></html>`;
}
