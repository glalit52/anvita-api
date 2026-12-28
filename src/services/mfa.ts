import { createHmac, randomInt } from "node:crypto";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import { SignJWT, jwtVerify } from "jose";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { memberships, users } from "../db/schema.js";
import { decrypt, sha256 } from "../lib/crypto.js";
import { audit } from "./audit.js";
import { sendEmail } from "./email.js";
import { totpCode } from "./security.js";

/**
 * Two-step verification for Medha accounts (TOTP, RFC 6238, plus one-time recovery codes).
 *
 * - Works for every sign-in method: after a password, and after Google or Microsoft sign-in.
 * - A code is accepted once: the time step it matched is stored, so a code that was seen
 *   (shoulder-surfed, phished, replayed) can't be used again inside its 90-second window.
 * - Recovery codes are 10 characters from an alphabet without look-alikes (no 0/o, 1/l/i), shown
 *   as `xxxxx-xxxxx`. Only a keyed HMAC is stored, so the database alone can't test guesses, and
 *   each one is removed atomically when used.
 */

type User = typeof users.$inferSelect;
type Log = { info: (o: object, m: string) => void; warn?: (o: object, m: string) => void };

export const RECOVERY_CODES_COUNT = 10;
const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

/** Case, spaces and dashes don't matter when people type a recovery code. */
export const normaliseRecoveryCode = (code: string) => code.toLowerCase().replace(/[\s-]/g, "");

const hashRecoveryCode = (code: string) => createHmac("sha256", `medha-recovery-codes:${config.ENCRYPTION_KEY}`).update(normaliseRecoveryCode(code)).digest("hex");

/**
 * Every stored form a typed code could match. Codes issued before this release were stored as a
 * plain SHA-256 of `xxxxx-xxxxx` (hex), so those keep working until they're used or replaced.
 */
function recoveryCandidates(code: string): string[] {
  const n = normaliseRecoveryCode(code);
  const out = [hashRecoveryCode(code)];
  if (/^[0-9a-f]{10}$/.test(n)) out.push(sha256(`${n.slice(0, 5)}-${n.slice(5)}`));
  return out;
}

function newRecoveryCode() {
  let s = "";
  for (let i = 0; i < 10; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return `${s.slice(0, 5)}-${s.slice(5)}`;
}

/** A fresh set of codes and the hashes to store. The codes are only ever readable here. */
export function newRecoveryCodeSet(): { codes: string[]; hashes: string[] } {
  const codes = new Set<string>();
  while (codes.size < RECOVERY_CODES_COUNT) codes.add(newRecoveryCode());
  const list = [...codes];
  return { codes: list, hashes: list.map(hashRecoveryCode) };
}

/** The 30-second time step a code matches (current, or one either side for clock drift), or null. */
export function matchTotp(secret: string, code: string, at = Date.now()): number | null {
  const c = code.replace(/\s/g, "");
  if (!/^\d{6}$/.test(c)) return null;
  const now = Math.floor(at / 30_000);
  for (const d of [0, -1, 1]) if (totpCode(secret, (now + d) * 30_000) === c) return now + d;
  return null;
}

/** Records the step as used; false when it (or a later one) was already used: a replay. */
export async function claimTotpStep(userId: string, step: number): Promise<boolean> {
  const rows = await db
    .update(users)
    .set({ totpLastStep: step })
    .where(and(eq(users.id, userId), or(isNull(users.totpLastStep), lt(users.totpLastStep, step))))
    .returning({ id: users.id });
  return rows.length > 0;
}

export type SecondFactor = { ok: false } | { ok: true; method: "totp" } | { ok: true; method: "recovery"; remaining: number };

/**
 * Checks a code from the authenticator app, or (when allowed) a recovery code, which is consumed.
 * Both are single use.
 */
export async function checkSecondFactor(u: Pick<User, "id" | "totpSecretEnc">, code: string, opts: { allowRecovery?: boolean } = {}): Promise<SecondFactor> {
  const trimmed = code.trim();
  if (u.totpSecretEnc && /^\d[\d\s]{5,7}$/.test(trimmed)) {
    const step = matchTotp(decrypt(u.totpSecretEnc), trimmed);
    if (step !== null && (await claimTotpStep(u.id, step))) return { ok: true, method: "totp" };
    return { ok: false };
  }
  if (opts.allowRecovery === false || normaliseRecoveryCode(trimmed).length !== 10) return { ok: false };
  for (const h of recoveryCandidates(trimmed)) {
    const [row] = await db
      .update(users)
      .set({ recoveryCodes: sql`array_remove(${users.recoveryCodes}, ${h})` })
      .where(and(eq(users.id, u.id), sql`${h} = ANY(${users.recoveryCodes})`))
      .returning({ left: sql<number>`cardinality(${users.recoveryCodes})` });
    if (row) return { ok: true, method: "recovery", remaining: Number(row.left) };
  }
  return { ok: false };
}

// ─── Sign-in challenge ───

const challengeKey = new TextEncoder().encode(`${config.JWT_SECRET}:mfa`);

export interface MfaChallenge {
  userId: string;
  /** How the first step was done: a password, or Google / Microsoft. */
  amr: "pwd" | "sso";
  workspaceId?: string;
  redirect?: string;
}

/** Short-lived proof that the first sign-in step succeeded, exchanged for tokens with a code. */
export function createMfaChallenge(c: MfaChallenge) {
  return new SignJWT({ typ: "mfa", amr: c.amr, ...(c.workspaceId ? { ws: c.workspaceId } : {}), ...(c.redirect ? { redirect: c.redirect } : {}) })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(c.userId)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(challengeKey);
}

export async function readMfaChallenge(token: string): Promise<MfaChallenge | null> {
  try {
    const { payload } = await jwtVerify(token, challengeKey, { algorithms: ["HS256"] });
    if (payload.typ !== "mfa" || !payload.sub) return null;
    return {
      userId: payload.sub,
      amr: payload.amr === "sso" ? "sso" : "pwd",
      workspaceId: typeof payload.ws === "string" ? payload.ws : undefined,
      redirect: typeof payload.redirect === "string" ? payload.redirect : undefined,
    };
  } catch {
    return null;
  }
}

// ─── Audit + email notices ───

/** Records a security event in every workspace the person is an active member of. */
export async function auditForUser(u: Pick<User, "id" | "name" | "email">, action: string, ip?: string, target?: string) {
  const ms = await db.select({ workspaceId: memberships.workspaceId }).from(memberships).where(and(eq(memberships.userId, u.id), eq(memberships.status, "active")));
  for (const m of ms) await audit({ workspaceId: m.workspaceId, actor: u.name, actorId: u.id, action, target: target ?? u.email, ip });
}

export type MfaNotice = "enabled" | "disabled" | "recovery_regenerated" | "authenticator_changed" | "recovery_used";

const NOTICE: Record<MfaNotice, { subject: string; title: string; body: (n: { remaining?: number }) => string }> = {
  enabled: {
    subject: "Two-step verification is on for your Medha account",
    title: "Two-step verification is on",
    body: () => "From now on, signing in to Medha asks for a code from your authenticator app after your password or Google / Microsoft sign-in. Keep your recovery codes somewhere safe.",
  },
  disabled: {
    subject: "Two-step verification was turned off on your Medha account",
    title: "Two-step verification was turned off",
    body: () => "Your Medha account no longer asks for an authenticator code when you sign in. We recommend turning it back on in Settings → Profile.",
  },
  recovery_regenerated: {
    subject: "New Medha recovery codes were created",
    title: "New recovery codes were created",
    body: () => "A new set of two-step recovery codes was created for your Medha account. Your old codes no longer work.",
  },
  authenticator_changed: {
    subject: "Your Medha authenticator app was changed",
    title: "Your authenticator app was changed",
    body: () => "Two-step verification on your Medha account was moved to a new authenticator app. The old app's codes no longer work, new recovery codes were created, and your other devices were signed out.",
  },
  recovery_used: {
    subject: "A recovery code was used to sign in to Medha",
    title: "A recovery code was used to sign in",
    body: ({ remaining }) => `Someone signed in to your Medha account with one of your two-step recovery codes. You have ${remaining ?? 0} unused code${remaining === 1 ? "" : "s"} left.${(remaining ?? 0) <= 3 ? " Create a new set in Settings → Profile." : ""}`,
  },
};

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function device(ua?: string) {
  if (!ua) return "an unknown device";
  const browser = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "a browser";
  const os = /Windows/.test(ua) ? "Windows" : /Mac OS X/.test(ua) ? "macOS" : /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${browser} on ${os}` : browser;
}

/** Emails the account owner about a two-step change. Best effort; never blocks the request. */
export function notifyMfa(u: Pick<User, "name" | "email">, kind: MfaNotice, ctx: { ip?: string; userAgent?: string; remaining?: number }, log?: Log) {
  const n = NOTICE[kind];
  const when = new Date().toUTCString();
  const where = `${device(ctx.userAgent)}${ctx.ip ? `, IP ${ctx.ip}` : ""}`;
  const settings = `${config.WEB_URL.replace(/\/$/, "")}/settings/profile`;
  const notYou = "If this wasn't you, reset your password and contact support@anvita.ai right away.";
  const text = `Hi ${u.name},\n\n${n.body(ctx)}\n\nWhen: ${when}\nFrom: ${where}\n\nManage two-step verification: ${settings}\n\n${notYou}\n\n— Medha by Anvita AI`;
  const html = `<!doctype html><html><body style="margin:0;background:#f6f8fc;font-family:Inter,Segoe UI,Helvetica,Arial,sans-serif;color:#0b0f19">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:32px 16px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border:1px solid #e5e8f0;border-radius:16px;padding:32px">
<tr><td style="font-size:20px;font-weight:700;color:#1d4ed8;padding-bottom:20px">Medha</td></tr>
<tr><td style="font-size:18px;font-weight:600;padding-bottom:12px">${esc(n.title)}</td></tr>
<tr><td style="font-size:14px;line-height:22px;color:#3b4256;padding-bottom:20px">Hi ${esc(u.name)},<br><br>${esc(n.body(ctx))}</td></tr>
<tr><td style="padding-bottom:20px"><table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;background:#f6f8fc;border-radius:10px;font-size:13px;color:#3b4256"><tr><td style="padding:12px 14px"><b>When:</b> ${esc(when)}<br><b>From:</b> ${esc(where)}</td></tr></table></td></tr>
<tr><td style="padding-bottom:24px"><a href="${esc(settings)}" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:12px 22px;border-radius:10px">Review security settings</a></td></tr>
<tr><td style="font-size:12px;line-height:18px;color:#6b7280">${esc(notYou)}</td></tr>
</table></td></tr></table></body></html>`;
  void sendEmail({ to: u.email, subject: n.subject, text, html }, log).catch(() => {});
}
