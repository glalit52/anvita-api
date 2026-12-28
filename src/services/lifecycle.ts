import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  approvals,
  auditEvents,
  connections,
  knowledgeBases,
  kbDocuments,
  kbSources,
  memberships,
  memories,
  messages,
  notifications,
  policies,
  runs,
  skills,
  threads,
  workerVersions,
  workers,
  workspaces,
} from "../db/schema.js";
import { badRequest } from "../lib/errors.js";
import { audit } from "./audit.js";
import { forgetWorkspaceStatus } from "./platform.js";
import { cancelSubscription, getSubscription } from "./subscriptions.js";
import { DELETION_GRACE_DAYS, OWNER_DELETION_REASON, ownerRequestedDeletion } from "./lifecycle-status.js";

export { ACCOUNT_DELETION_REASON, DELETION_GRACE_DAYS, OWNER_DELETION_REASON, ownerRequestedDeletion } from "./lifecycle-status.js";

/**
 * Self-service account and workspace lifecycle: leaving a workspace, deleting a workspace (with a
 * grace period the owners can cancel), deleting an account, and exporting a workspace's data.
 * The daily `platform.purge` job hard-deletes workspaces once their deletion date has passed.
 */

/** Stop a paid plan from renewing before its workspace is deleted. Throws if the provider can't be reached. */
async function stopBilling(workspaceId: string, actor: string): Promise<boolean> {
  const s = await getSubscription(workspaceId);
  // Only paid provider subscriptions renew on their own. Trials and manual invoices are left as they
  // are, so cancelling the deletion restores the workspace exactly as it was.
  if (s.plan === "starter" || (s.provider !== "razorpay" && s.provider !== "stripe") || s.status === "trialing" || s.status === "cancelled" || s.cancelAtPeriodEnd) return false;
  try {
    await cancelSubscription(workspaceId, actor);
    return true;
  } catch (e) {
    throw badRequest(`Couldn't cancel this workspace's ${s.plan} plan${e instanceof Error && e.message ? ` (${e.message})` : ""}. Cancel it in Settings → Billing, then try again.`);
  }
}

export async function scheduleWorkspaceDeletion(workspaceId: string, o: { actor: string; actorId: string | null; reason?: string; ip?: string | null }) {
  const billingCancelled = await stopBilling(workspaceId, o.actor);
  const when = new Date(Date.now() + DELETION_GRACE_DAYS * 86400_000);
  await db.update(workspaces).set({ status: "pending_deletion", statusReason: o.reason ?? OWNER_DELETION_REASON, deletionScheduledAt: when }).where(eq(workspaces.id, workspaceId));
  forgetWorkspaceStatus(workspaceId);
  await audit({ workspaceId, actor: o.actor, actorId: o.actorId, action: "workspace.deletion_scheduled", target: `Data deleted on ${when.toISOString().slice(0, 10)}`, ip: o.ip ?? null });
  return { deletionScheduledAt: when, billingCancelled };
}

export async function cancelWorkspaceDeletion(workspaceId: string, o: { actor: string; actorId: string | null; ip?: string | null }) {
  const [w] = await db.select({ status: workspaces.status, reason: workspaces.statusReason }).from(workspaces).where(eq(workspaces.id, workspaceId));
  if (!w || w.status !== "pending_deletion") throw badRequest("This workspace isn't scheduled for deletion");
  if (!ownerRequestedDeletion(w.status, w.reason)) throw badRequest("Medha support scheduled this deletion. Contact support@anvita.ai to restore the workspace.");
  await db.update(workspaces).set({ status: "active", statusReason: null, deletionScheduledAt: null }).where(eq(workspaces.id, workspaceId));
  forgetWorkspaceStatus(workspaceId);
  await audit({ workspaceId, actor: o.actor, actorId: o.actorId, action: "workspace.deletion_cancelled", target: "Workspace restored", ip: o.ip ?? null });
}

/**
 * What belongs to one person in a workspace and shouldn't outlive their membership: app connections
 * made with their own credentials (personal or shared by them), their private memories and their
 * notifications. Workspace content (chats, Workers, knowledge) stays with the workspace.
 */
export async function removePersonalData(workspaceId: string, userId: string) {
  const removed = await db.delete(connections).where(and(eq(connections.workspaceId, workspaceId), eq(connections.ownerUserId, userId), inArray(connections.scope, ["user", "shared"]))).returning({ id: connections.id });
  await db.delete(memories).where(and(eq(memories.workspaceId, workspaceId), eq(memories.scope, "user"), eq(memories.scopeId, userId)));
  await db.delete(notifications).where(and(eq(notifications.workspaceId, workspaceId), eq(notifications.userId, userId)));
  return { connections: removed.length };
}

async function activeCounts(workspaceId: string, exceptUserId: string) {
  const rows = await db
    .select({ role: memberships.role, n: sql<number>`count(*)::int` })
    .from(memberships)
    .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.status, "active"), ne(memberships.userId, exceptUserId)))
    .groupBy(memberships.role);
  return { others: rows.reduce((s, r) => s + r.n, 0), otherOwners: rows.find((r) => r.role === "owner")?.n ?? 0 };
}

/** Leave a workspace. The last owner can't leave while others remain; the only member deletes it instead. */
export async function leaveWorkspace(workspaceId: string, user: { id: string; name: string; email: string | null }, ip?: string | null) {
  const [m] = await db.select().from(memberships).where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.userId, user.id), eq(memberships.status, "active")));
  if (!m) throw badRequest("You aren't a member of this workspace");
  const c = await activeCounts(workspaceId, user.id);
  if (!c.others) throw badRequest("You're the only member of this workspace. Delete the workspace instead of leaving it.");
  if (m.role === "owner" && !c.otherOwners) throw badRequest("You're the only owner. Make another member an owner in Settings → Members before you leave.");
  await removePersonalData(workspaceId, user.id);
  await db.delete(memberships).where(eq(memberships.id, m.id));
  await audit({ workspaceId, actor: user.name, actorId: user.id, action: "member.left", target: user.email ?? user.name, ip: ip ?? null });
}

/**
 * Work out what deleting an account does to each workspace. Throws, listing them, when the person is
 * the only owner of a workspace that still has other members.
 */
export async function planAccountDeletion(userId: string) {
  const ms = await db
    .select({ workspaceId: memberships.workspaceId, role: memberships.role, name: workspaces.name })
    .from(memberships)
    .innerJoin(workspaces, eq(workspaces.id, memberships.workspaceId))
    .where(and(eq(memberships.userId, userId), eq(memberships.status, "active")));
  const leave: string[] = [];
  const remove: { id: string; name: string }[] = [];
  const blocked: string[] = [];
  for (const m of ms) {
    const c = await activeCounts(m.workspaceId, userId);
    if (!c.others) remove.push({ id: m.workspaceId, name: m.name });
    else if (m.role === "owner" && !c.otherOwners) blocked.push(m.name);
    else leave.push(m.workspaceId);
  }
  if (blocked.length) {
    const list = blocked.length === 1 ? blocked[0] : `${blocked.slice(0, -1).join(", ")} and ${blocked.at(-1)}`;
    throw badRequest(`You're the only owner of ${list}, which ${blocked.length === 1 ? "has" : "have"} other members. Make someone else an owner in Settings → Members, or delete ${blocked.length === 1 ? "that workspace" : "those workspaces"}, before deleting your account.`);
  }
  return { leave, remove };
}

// ─── Export ────────────────────────────────────────────────────────────────────

/** Caps keep the download a sensible size; `truncated` says which lists hit them. */
export const EXPORT_LIMITS = { threads: 5_000, messages: 50_000, runs: 10_000, auditEvents: 50_000, workerVersions: 2_000 };

const SECRET_SETTING = /(key|secret|token|password|credential)/i;
const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;

/** The workspace's own data as JSON, without credentials, secrets, hashes or tokens. */
export async function exportWorkspace(workspaceId: string, by: { name: string; email: string | null }) {
  const [w] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId));
  const settings = Object.fromEntries(Object.entries((w.settings ?? {}) as Record<string, unknown>).filter(([k]) => !SECRET_SETTING.test(k)));

  const members = await db
    .select({ id: memberships.id, name: memberships.name, email: memberships.email, role: memberships.role, status: memberships.status, sso: memberships.sso, lastActiveAt: memberships.lastActiveAt, joinedAt: memberships.createdAt })
    .from(memberships)
    .where(eq(memberships.workspaceId, workspaceId));

  const ws = await db.select().from(workers).where(eq(workers.workspaceId, workspaceId));
  const versions = await db.select().from(workerVersions).where(eq(workerVersions.workspaceId, workspaceId)).orderBy(desc(workerVersions.createdAt)).limit(EXPORT_LIMITS.workerVersions + 1);

  const th = await db.select().from(threads).where(eq(threads.workspaceId, workspaceId)).orderBy(desc(threads.updatedAt)).limit(EXPORT_LIMITS.threads + 1);
  const msgs = await db
    .select({ id: messages.id, threadId: messages.threadId, role: messages.role, author: messages.author, blocks: messages.blocks, createdAt: messages.createdAt })
    .from(messages)
    .where(eq(messages.workspaceId, workspaceId))
    .orderBy(desc(messages.createdAt))
    .limit(EXPORT_LIMITS.messages + 1);

  const kbs = await db.select().from(knowledgeBases).where(eq(knowledgeBases.workspaceId, workspaceId));
  const sources = await db.select({ id: kbSources.id, kbId: kbSources.kbId, appId: kbSources.appId, label: kbSources.label, status: kbSources.status, lastSyncAt: kbSources.lastSyncAt }).from(kbSources).where(eq(kbSources.workspaceId, workspaceId));
  const docs = await db.select({ id: kbDocuments.id, kbId: kbDocuments.kbId, title: kbDocuments.title, mime: kbDocuments.mime, url: kbDocuments.url, bytes: kbDocuments.bytes, chunks: kbDocuments.chunks, createdAt: kbDocuments.createdAt }).from(kbDocuments).where(eq(kbDocuments.workspaceId, workspaceId));

  const mems = await db.select().from(memories).where(and(eq(memories.workspaceId, workspaceId), ne(memories.scope, "user")));
  const sk = await db.select().from(skills).where(eq(skills.workspaceId, workspaceId));
  const pol = await db.select().from(policies).where(eq(policies.workspaceId, workspaceId));
  const conns = await db.select({ id: connections.id, appId: connections.appId, scope: connections.scope, account: connections.account, status: connections.status, mode: connections.mode, connectedBy: connections.connectedByName }).from(connections).where(eq(connections.workspaceId, workspaceId));

  const rs = await db
    .select({ id: runs.id, kind: runs.kind, workerId: runs.workerId, workerVersion: runs.workerVersion, threadId: runs.threadId, trigger: runs.trigger, status: runs.status, createdBy: runs.createdByName, creditsUsed: runs.creditsUsed, steps: runs.stepsCount, error: runs.error, startedAt: runs.startedAt, endedAt: runs.endedAt, createdAt: runs.createdAt })
    .from(runs)
    .where(eq(runs.workspaceId, workspaceId))
    .orderBy(desc(runs.createdAt))
    .limit(EXPORT_LIMITS.runs + 1);
  const ap = await db.select().from(approvals).where(eq(approvals.workspaceId, workspaceId)).orderBy(desc(approvals.createdAt)).limit(EXPORT_LIMITS.runs);
  const au = await db
    .select({ id: auditEvents.id, actor: auditEvents.actor, actorType: auditEvents.actorType, action: auditEvents.action, target: auditEvents.target, channel: auditEvents.channel, ip: auditEvents.ip, createdAt: auditEvents.createdAt })
    .from(auditEvents)
    .where(eq(auditEvents.workspaceId, workspaceId))
    .orderBy(desc(auditEvents.id))
    .limit(EXPORT_LIMITS.auditEvents + 1);

  const cap = <T>(rows: T[], n: number) => ({ rows: rows.slice(0, n), truncated: rows.length > n });
  const v = cap(versions, EXPORT_LIMITS.workerVersions);
  const t = cap(th, EXPORT_LIMITS.threads);
  const m = cap(msgs, EXPORT_LIMITS.messages);
  const r = cap(rs, EXPORT_LIMITS.runs);
  const a = cap(au, EXPORT_LIMITS.auditEvents);

  return {
    format: "medha.workspace-export",
    version: 1,
    exportedAt: new Date().toISOString(),
    exportedBy: by,
    truncated: { workerVersions: v.truncated, threads: t.truncated, messages: m.truncated, runs: r.truncated, auditEvents: a.truncated },
    workspace: { id: w.id, name: w.name, slug: w.slug, plan: w.plan, region: w.region, domains: w.domains, installedPacks: w.installedPacks, settings, createdAt: iso(w.createdAt) },
    members,
    connections: conns,
    workers: ws.map(({ webhookSecret: _secret, ...rest }) => rest),
    workerVersions: v.rows,
    threads: t.rows,
    messages: m.rows,
    knowledge: { bases: kbs, sources, documents: docs },
    memories: mems,
    skills: sk,
    policies: pol,
    approvals: ap,
    runs: r.rows,
    auditLog: a.rows,
  };
}
