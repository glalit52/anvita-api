import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db/client.js";
import { approvals, messages, runs, threads, type RunStatus } from "../db/schema.js";
import { enqueue } from "../jobs/queue.js";
import { audit } from "./audit.js";
import { publish } from "./events.js";
import { serializeApproval, serializeMessage, serializeRun, serializeThread } from "./serializers.js";

/** Runs that haven't ended yet and can be stopped. */
export const ACTIVE_RUN_STATUSES: RunStatus[] = ["queued", "running", "waiting", "waiting_approval", "waiting_auth"];

/**
 * Stop a run and every Worker it called, expire their pending approvals, close the chat
 * message it was streaming into, and record it in the workspace's audit log. Returns the
 * cancelled run, or null when it wasn't in one of `from` (already ended, or another state).
 */
export async function cancelRun(
  workspaceId: string,
  runId: string,
  by: { name: string; userId?: string | null; actorType?: "user" | "system"; ip?: string | null },
  from: RunStatus[] = ACTIVE_RUN_STATUSES,
) {
  const [r] = await db.update(runs).set({ status: "cancelled", endedAt: new Date() }).where(and(eq(runs.id, runId), eq(runs.workspaceId, workspaceId), inArray(runs.status, from))).returning();
  if (!r) return null;
  const cancelled = [r.id];
  let parents = [r.id];
  while (parents.length) {
    const children = await db.update(runs).set({ status: "cancelled", endedAt: new Date() })
      .where(and(eq(runs.workspaceId, workspaceId), inArray(runs.parentRunId, parents),
        inArray(runs.status, ACTIVE_RUN_STATUSES))).returning({ id: runs.id });
    parents = children.map(child => child.id);
    cancelled.push(...parents);
  }
  const expired = await db.update(approvals).set({ status: "expired", decisionNote: "Run stopped", decidedAt: new Date() })
    .where(and(eq(approvals.workspaceId, workspaceId), inArray(approvals.runId, cancelled), eq(approvals.status, "pending"))).returning();
  for (const item of expired) {
    await publish({ workspaceId, threadId: item.threadId, runId: item.runId, type: "approval.updated", data: serializeApproval(item) });
    if (item.alerts.some(alert => alert.kind === "slack")) await enqueue("approval.alerts.update", { approvalId: item.id });
  }
  await audit({ workspaceId, actor: by.name, actorId: by.userId ?? null, actorType: by.actorType ?? "user", action: "run.cancelled", target: r.id, ip: by.ip ?? null });
  if (r.threadId) {
    const [t] = await db.update(threads).set({ status: "done" }).where(eq(threads.id, r.threadId)).returning();
    if (r.assistantMessageId) {
      const [m] = await db.update(messages).set({ streaming: false }).where(eq(messages.id, r.assistantMessageId)).returning();
      if (m) await publish({ workspaceId, threadId: r.threadId, type: "message.updated", data: serializeMessage(m) });
    }
    if (t) await publish({ workspaceId, threadId: t.id, type: "thread.updated", data: serializeThread(t) });
  }
  await publish({ workspaceId, runId: r.id, threadId: r.threadId, type: "run.updated", data: serializeRun(r) });
  return r;
}
