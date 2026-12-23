import { SignJWT, jwtVerify } from "jose";
import { eq } from "drizzle-orm";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { users } from "../db/schema.js";
import { hashPassword, sha256 } from "../lib/crypto.js";
import { sendEmail } from "./email.js";
import { revokeAllSessions } from "./sessions.js";
import { ssoForEmail } from "./saml.js";

/**
 * Password reset without a token table:
 * - the link carries a signed JWT that expires after RESET_TTL_MINUTES
 * - it embeds a fingerprint of the current password hash, so the moment the password
 *   changes (through this link or any other way) every outstanding link stops working;
 *   each link is therefore single-use
 * - the token travels in the URL fragment (#token=…), which browsers never send to servers
 */
export const RESET_TTL_MINUTES = 30;
const key = new TextEncoder().encode(`${config.JWT_SECRET}:password-reset`);
const fingerprint = (passwordHash: string | null) => sha256(`pw:${passwordHash ?? "none"}`).slice(0, 24);

type Log = { info: (o: object, m: string) => void; warn: (o: object, m: string) => void };

export function emailDeliveryEnabled() {
  return !!config.RESEND_API_KEY;
}

/** "priya.sharma@acme.in" → "pr••••••@acme.in" */
export function maskEmail(email: string) {
  const [local, domain] = email.split("@");
  return `${local.slice(0, Math.min(2, local.length))}${"•".repeat(Math.max(3, Math.min(8, local.length - 2)))}@${domain}`;
}

// One email per address per minute, so the form can't be used to flood someone's inbox.
const lastSent = new Map<string, number>();
function throttled(email: string) {
  const now = Date.now();
  for (const [k, t] of lastSent) if (now - t > 60_000) lastSent.delete(k);
  if ((lastSent.get(email) ?? 0) > now - 60_000) return true;
  lastSent.set(email, now);
  return false;
}

export async function createResetToken(user: { id: string; passwordHash: string | null }) {
  return new SignJWT({ typ: "pwreset", fp: fingerprint(user.passwordHash) })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(user.id)
    .setIssuedAt()
    .setExpirationTime(`${RESET_TTL_MINUTES}m`)
    .sign(key);
}

export function resetLink(token: string) {
  return `${config.WEB_URL.replace(/\/$/, "")}/reset-password#token=${encodeURIComponent(token)}`;
}

/** The user a reset token is for, or null when it's malformed, expired or already used. */
export async function userForResetToken(token: string) {
  let sub: string, fp: unknown;
  try {
    const { payload } = await jwtVerify(token, key, { algorithms: ["HS256"] });
    if (payload.typ !== "pwreset" || !payload.sub) return null;
    sub = payload.sub;
    fp = payload.fp;
  } catch {
    return null;
  }
  const [u] = await db.select().from(users).where(eq(users.id, sub));
  if (!u || u.blockedAt || fp !== fingerprint(u.passwordHash)) return null;
  return u;
}

/**
 * Start a reset. Always resolves the same way whether or not the account exists, and the
 * email is sent in the background so response timing doesn't reveal it either.
 */
export async function requestPasswordReset(email: string, log: Log) {
  const [u] = await db.select().from(users).where(eq(users.email, email));
  if (!u || u.blockedAt || throttled(email)) return;
  const sso = await ssoForEmail(email).catch(() => null);
  const work = sso?.enforced
    ? sendEmail({
        to: u.email,
        subject: "Signing in to Medha",
        text: `Someone asked to reset the Medha password for ${u.email}.\n\nYour organisation signs in with single sign-on, so there's no Medha password to reset. Open ${config.WEB_URL.replace(/\/$/, "")}/login, enter your work email and choose "Continue with single sign-on".\n\nIf you didn't ask for this, you can ignore this email.`,
      }, log)
    : createResetToken(u).then((token) => {
        const link = resetLink(token);
        if (!emailDeliveryEnabled() && config.NODE_ENV !== "production") log.info({ to: u.email, link }, "password reset link (dev only; email delivery is off)");
        return sendEmail({ to: u.email, subject: "Reset your Medha password", text: resetText(u.name, link), html: resetHtml(u.name, link) }, log);
      });
  void work.catch((e: unknown) => log.warn({ err: e instanceof Error ? e.message : String(e) }, "password reset email failed"));
}

/** Set the new password, sign the account out everywhere and confirm by email. */
export async function completePasswordReset(user: typeof users.$inferSelect, newPassword: string, log: Log) {
  await db.update(users).set({ passwordHash: await hashPassword(newPassword) }).where(eq(users.id, user.id));
  await revokeAllSessions(user.id);
  notifyPasswordChanged(user, "every device was signed out", log);
}

/** Tell the account owner their password changed, so an unexpected change gets noticed. */
export function notifyPasswordChanged(user: { name: string; email: string }, sessions: string, log: Log) {
  void sendEmail({
    to: user.email,
    subject: "Your Medha password was changed",
    text: `Hi ${user.name},\n\nThe password for your Medha account (${user.email}) was just changed, and ${sessions}.\n\nIf this wasn't you, reset your password right away at ${config.WEB_URL.replace(/\/$/, "")}/forgot-password and tell your workspace admin.`,
  }, log).catch((e: unknown) => log.warn({ err: e instanceof Error ? e.message : String(e) }, "password changed email failed"));
}

function resetText(name: string, link: string) {
  return `Hi ${name},\n\nWe received a request to reset the password for your Medha account.\n\nChoose a new password: ${link}\n\nThis link works once and expires in ${RESET_TTL_MINUTES} minutes. If you didn't ask for this, ignore this email; your password won't change.\n\n— Medha by Anvita AI`;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function resetHtml(name: string, link: string) {
  const l = esc(link);
  return `<!doctype html><html><body style="margin:0;background:#f6f8fc;font-family:Inter,Segoe UI,Helvetica,Arial,sans-serif;color:#0b0f19">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:32px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border:1px solid #e2e8f0;border-radius:16px;padding:32px">
<tr><td style="font-size:18px;font-weight:700;color:#0066ff;padding-bottom:20px">Medha</td></tr>
<tr><td style="font-size:22px;font-weight:600;padding-bottom:12px">Reset your password</td></tr>
<tr><td style="font-size:15px;line-height:1.6;color:#475467;padding-bottom:24px">Hi ${esc(name)}, we received a request to reset the password for your Medha account. Choose a new one with the button below.</td></tr>
<tr><td style="padding-bottom:24px"><a href="${l}" style="display:inline-block;background:#0066ff;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 22px;border-radius:10px">Choose a new password</a></td></tr>
<tr><td style="font-size:13px;line-height:1.6;color:#64748b">This link works once and expires in ${RESET_TTL_MINUTES} minutes. If you didn't ask for this, ignore this email; your password won't change.<br><br>Button not working? Paste this into your browser:<br><a href="${l}" style="color:#0066ff;word-break:break-all">${l}</a></td></tr>
</table>
<p style="font-size:12px;color:#94a3b8;margin-top:16px">Medha by Anvita AI</p>
</td></tr></table></body></html>`;
}
