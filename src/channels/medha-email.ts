import { and, eq, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { config } from "../config.js";
import { db, withoutTenant } from "../db/client.js";
import { memberships, users, workspaces } from "../db/schema.js";
import { startAgentRun } from "../modules/chat.js";
import { sendEmail } from "../services/email.js";
import type { InboundEmail } from "./email.js";
import { ensureThread } from "./common.js";

/**
 * Medha's own email address: people CC or forward Medha to delegate work, like a teammate.
 * Each workspace gets medha@<workspace slug>.<MEDHA_EMAIL_DOMAIN> (or medha+<slug>@<domain>
 * where wildcard MX isn't set up). An inbound provider posts every message for the domain to
 * POST /v1/hooks/medha-email/:secret; this routes it to the workspace, checks the sender and
 * runs Medha as that person. The answer is emailed back from Medha's address.
 *
 * Settings (Settings → Channels → Medha email): medhaEmail.enabled, medhaEmail.companyOnly,
 * medhaEmail.allowed (JSON list of emails or @domains).
 */

export const medhaAddress = (slug: string) => `medha@${slug}.${config.MEDHA_EMAIL_DOMAIN}`;

const lower = (s: string) => s.trim().toLowerCase();
const addrOf = (s: string) => lower(/<([^>]+)>/.exec(s)?.[1] ?? s);

/** Every recipient in a Postmark / SendGrid / Mailgun / generic payload. */
export function recipientsOf(b: Record<string, unknown>): string[] {
  const out: string[] = [];
  const add = (v: unknown) => {
    if (typeof v === "string") for (const part of v.split(",")) if (part.includes("@")) out.push(addrOf(part));
    if (Array.isArray(v)) for (const x of v) add(typeof x === "object" && x ? ((x as { Email?: string; email?: string }).Email ?? (x as { email?: string }).email) : x);
  };
  for (const k of ["OriginalRecipient", "To", "Cc", "ToFull", "CcFull", "to", "cc", "recipient", "envelope_to"]) add(b[k]);
  if (typeof b.envelope === "string") {
    try {
      add((JSON.parse(b.envelope) as { to?: string[] }).to);
    } catch {
      /* not JSON */
    }
  }
  return [...new Set(out)];
}

/** Workspace slug from a Medha address, or null if the address isn't one. */
export function slugFromAddress(address: string): string | null {
  const d = config.MEDHA_EMAIL_DOMAIN.toLowerCase().replace(/\./g, "\\.");
  const m = new RegExp(`^medha@([a-z0-9][a-z0-9-]{0,80})\\.${d}$`).exec(address) ?? new RegExp(`^medha\\+([a-z0-9][a-z0-9-]{0,80})@${d}$`).exec(address);
  return m?.[1] ?? null;
}

type Settings = Record<string, string | number | boolean>;

function allowedList(s: Settings): string[] {
  try {
    const v = JSON.parse(String(s["medhaEmail.allowed"] ?? "[]"));
    return Array.isArray(v) ? v.map((x) => lower(String(x))).filter(Boolean) : [];
  } catch {
    return [];
  }
}

const matches = (sender: string, entry: string) => (entry.startsWith("@") ? sender.endsWith(entry) : sender === entry);

/**
 * Who may email Medha: active members (Medha runs as them, with their role), plus entries on the
 * allow-list. With "company only" on, allow-list entries outside the workspace's verified domains
 * (or its members' domains) are ignored.
 */
export async function senderFor(workspace: { id: string; domains: string[]; settings: Settings }, sender: string) {
  const [m] = await db
    .select({ userId: users.id, name: users.name, email: users.email, role: memberships.role })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(memberships.workspaceId, workspace.id), eq(memberships.status, "active"), sql`lower(${users.email}) = ${sender}`));
  if (m) return { kind: "member" as const, ...m };
  const allowed = allowedList(workspace.settings).filter((e) => matches(sender, e));
  if (!allowed.length) return null;
  if (workspace.settings["medhaEmail.companyOnly"] !== false) {
    const memberDomains = await db
      .select({ d: sql<string>`distinct lower(split_part(${users.email}, '@', 2))` })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(and(eq(memberships.workspaceId, workspace.id), eq(memberships.status, "active")));
    const company = new Set([...workspace.domains.map(lower), ...memberDomains.map((r) => r.d)]);
    if (!company.has(sender.split("@")[1] ?? "")) return null;
  }
  return { kind: "guest" as const, userId: null, name: sender, email: sender, role: "member" as const };
}

/** Same sender + same subject (ignoring Re:/Fwd:) continues the same conversation. */
export const medhaRef = (workspaceId: string, sender: string, subject: string) =>
  `medha:${workspaceId}:${sender}:${createHash("sha256").update(subject.replace(/^((re|fwd?|fw):\s*)+/i, "").trim().toLowerCase()).digest("hex").slice(0, 16)}`;

export async function handleMedhaEmail(mail: InboundEmail, recipients: string[]) {
  const slug = recipients.map(slugFromAddress).find(Boolean);
  if (!slug) return { ignored: "not a Medha address" };
  const [ws] = await withoutTenant(() => db.select({ id: workspaces.id, slug: workspaces.slug, domains: workspaces.domains, settings: workspaces.settings, status: workspaces.status }).from(workspaces).where(eq(workspaces.slug, slug)));
  if (!ws || ws.status !== "active") return { ignored: "unknown workspace" };
  const settings = (ws.settings ?? {}) as Settings;
  if (settings["medhaEmail.enabled"] === false) return { ignored: "Medha email is off for this workspace" };
  if (mail.from.startsWith("medha@") || mail.from.startsWith("medha+")) return { ignored: "own address" };
  if (!mail.text) return { ignored: "empty" };
  const who = await senderFor({ id: ws.id, domains: (ws.domains ?? []) as string[], settings }, mail.from);
  if (!who) return { ignored: "sender not allowed" };
  return startMedhaEmailRun(ws.id, mail, who);
}

export async function startMedhaEmailRun(workspaceId: string, mail: InboundEmail, who: { userId: string | null; name: string; email: string; role: string }) {
  const subject = mail.subject || "(no subject)";
  const thread = await ensureThread(workspaceId, medhaRef(workspaceId, mail.from, subject), { title: `Email: ${subject.replace(/^((re|fwd?|fw):\s*)+/i, "")}`, channel: "email", channelLabel: `Email · from ${who.name}` });
  const text = /^re:/i.test(subject) ? mail.text : `Subject: ${subject}\n\n${mail.text}`;
  const started = await startAgentRun({ userId: who.userId, userName: who.name, email: who.email, workspaceId, role: who.role as never }, thread.id, { text }, { trigger: "Email" });
  return { threadId: thread.id, runId: (started as { run?: { id: string } }).run?.id ?? null };
}

/** Reply from Medha's address (`medha:<workspace>:<sender>:<subject key>`). */
export async function sendMedhaReply(ref: string, title: string, markdown: string) {
  const [, workspaceId, to] = ref.split(":");
  const [ws] = await withoutTenant(() => db.select({ slug: workspaces.slug }).from(workspaces).where(eq(workspaces.id, workspaceId)));
  if (!ws) throw new Error("This workspace no longer exists");
  const from = medhaAddress(ws.slug);
  const subject = title.replace(/^Email:\s*/, "");
  const sent = await sendEmail({ to, from: `Medha <${from}>`, replyTo: from, subject: /^re:/i.test(subject) ? subject : `Re: ${subject}`, text: markdown.replace(/\*\*(.+?)\*\*/g, "$1").replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, "$1 ($2)") });
  if (!sent && config.NODE_ENV === "production") throw new Error("Email isn't configured (RESEND_API_KEY)");
  return true;
}
