import { workersPaused } from "../services/controls.js";
import { and, eq, inArray, isNotNull, isNull, lt, or } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { db } from "../db/client.js";
import { approvals, events, jobs, workers } from "../db/schema.js";
import { advanceRun } from "../runtime/agent.js";
import { deliverRun } from "../channels/deliver.js";
import { handleSlackCommand, handleSlackEvent, type SlackCommand, type SlackEventEnvelope } from "../channels/slack.js";
import { handleWhatsAppMessage, type WaChange } from "../channels/whatsapp.js";
import { runWorkerEvals } from "../runtime/evals.js";
import { embedMissing } from "../services/embeddings.js";
import { applyRetention } from "../services/retention.js";
import { publish } from "../services/events.js";
import { serializeApproval } from "../services/serializers.js";
import { deliverWebhook } from "../services/webhooks.js";
import { alertApprovers, hasCardAlerts, updateApprovalAlerts } from "../services/approval-alerts.js";
import { sendPush, type PushJob } from "../services/push.js";
import { purgeDeletedWorkspaces, workspaceStatus } from "../services/platform.js";
import { billingCycle } from "../services/subscriptions.js";
import { cronMatches, startWorkerRun } from "../services/workers.js";
import { enqueue, registerJob } from "./queue.js";

export function registerJobHandlers() {
  registerJob("run.advance", (p, { log }) => advanceRun(String(p.runId), log));
  registerJob("webhook.deliver", (p) => deliverWebhook(String(p.deliveryId)));
  registerJob("evals.run", (p) => runWorkerEvals(String(p.workspaceId), String(p.workerId)));
  registerJob("slack.event", (p, { log }) => handleSlackEvent(p as unknown as SlackEventEnvelope, log));
  registerJob("slack.command", (p, { log }) => handleSlackCommand(p as unknown as SlackCommand, log));
  registerJob("whatsapp.message", (p, { log }) => handleWhatsAppMessage(p as unknown as WaChange, log));
  registerJob("channel.deliver", (p) => deliverRun(String(p.runId)));
  registerJob("approval.alert", (p) => alertApprovers(String(p.approvalId)));
  registerJob("approval.alerts.update", (p) => updateApprovalAlerts(String(p.approvalId)));
  registerJob("push.send", (p) => sendPush(p as unknown as PushJob));
  registerJob("platform.purge", async () => {
    await purgeDeletedWorkspaces();
  });
  registerJob("suggestions.mine", async () => {
    const { mineAllWorkspaces } = await import("../services/suggestions.js");
    await mineAllWorkspaces();
  });
  registerJob("billing.cycle", async () => {
    await billingCycle();
  });
  registerJob("retention.apply", async () => {
    await applyRetention();
  });
  registerJob("kb.embed", async (p) => {
    await embedMissing({ documentId: p.documentId ? String(p.documentId) : undefined, workspaceId: p.workspaceId ? String(p.workspaceId) : undefined, limit: 2000 });
  });
}

/**
 * Once a minute, on every worker instance: fire due schedules (exactly once per minute thanks to
 * the conditional `last_scheduled_at` update), expire stale approvals and prune old data.
 */
export async function schedulerTick(log: FastifyBaseLogger, now = new Date()) {
  const minute = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
  const candidates = await db.select().from(workers).where(and(isNotNull(workers.schedule), inArray(workers.status, ["live", "canary"])));
  for (const w of candidates) {
    try {
      if (!cronMatches(w.schedule!, minute)) continue;
      if ((await workspaceStatus(w.workspaceId)).status !== "active") continue;
      if (await workersPaused(w.workspaceId)) continue;
      const [claimed] = await db
        .update(workers)
        .set({ lastScheduledAt: minute })
        .where(and(eq(workers.id, w.id), or(isNull(workers.lastScheduledAt), lt(workers.lastScheduledAt, minute))))
        .returning();
      if (claimed) await startWorkerRun(claimed, { trigger: `Schedule (${w.schedule})` });
    } catch (err) {
      log.warn({ err, workerId: w.id }, "scheduled run failed to start");
    }
  }

  const expired = await db.update(approvals).set({ status: "expired" }).where(and(eq(approvals.status, "pending"), lt(approvals.expiresAt, now))).returning();
  for (const a of expired) {
    await publish({ workspaceId: a.workspaceId, threadId: a.threadId, runId: a.runId, type: "approval.updated", data: serializeApproval(a) });
    if (a.runId) await enqueue("run.advance", { runId: a.runId });
    if (hasCardAlerts(a)) await enqueue("approval.alerts.update", { approvalId: a.id });
  }

  // Catch-up for chunks that missed embedding (provider outage, pgvector enabled later…).
  if (now.getUTCMinutes() % 10 === 0) await enqueue("kb.embed", {}, { dedupeKey: `kb.embed:${minute.toISOString()}` }).catch(() => {});

  // Daily, 06:15 IST: delete workspaces whose scheduled deletion date has passed.
  if (now.getUTCHours() === 0 && now.getUTCMinutes() === 45) await enqueue("platform.purge", {}, { dedupeKey: `purge:${minute.toISOString()}` }).catch(() => {});
  // Daily, 07:40 IST, before the workday: suggest automations for requests people keep repeating.
  if (now.getUTCHours() === 2 && now.getUTCMinutes() === 10) await enqueue("suggestions.mine", {}, { dedupeKey: `suggest:${minute.toISOString()}` }).catch(() => {});
  // Daily, 02:35 IST: delete content past each workspace's retention period.
  if (now.getUTCHours() === 0 && now.getUTCMinutes() === 15) await enqueue("billing.cycle", {}, { dedupeKey: `billing:${minute.toISOString()}` }).catch(() => {});
  if (now.getUTCHours() === 21 && now.getUTCMinutes() === 5) await enqueue("retention.apply", {}, { dedupeKey: `retention:${minute.toISOString()}` }).catch(() => {});

  if (now.getUTCMinutes() === 0) {
    await db.delete(events).where(lt(events.createdAt, new Date(now.getTime() - 3 * 86400_000)));
    await db.delete(jobs).where(and(inArray(jobs.status, ["done"]), lt(jobs.createdAt, new Date(now.getTime() - 7 * 86400_000))));
  }
}
