import { and, desc, eq, gte, isNotNull, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { messageFeedback, messages, type FeedbackRating, type FeedbackReason } from "../db/schema.js";
import { assertFound, badRequest } from "../lib/errors.js";
import { serializeFeedback, type MessageFeedbackView } from "./serializers.js";

/**
 * Thumbs up/down on assistant answers. Each person has at most one rating per answer; rating again
 * replaces it. Ratings are private to the person who gave them (only counts reach analytics).
 */

async function answerIn(workspaceId: string, messageId: string) {
  const m = assertFound((await db.select().from(messages).where(and(eq(messages.id, messageId), eq(messages.workspaceId, workspaceId))))[0], "Message");
  if (m.role !== "assistant") throw badRequest("Only Medha's answers can be rated");
  if (m.streaming) throw badRequest("Wait for the answer to finish before rating it");
  return m;
}

export async function setFeedback(
  workspaceId: string,
  userId: string,
  messageId: string,
  input: { rating: FeedbackRating; reason?: FeedbackReason | null; comment?: string | null },
): Promise<MessageFeedbackView> {
  const m = await answerIn(workspaceId, messageId);
  // A reason and comment only explain a thumbs down; a thumbs up clears them.
  const reason = input.rating === "down" ? input.reason ?? null : null;
  const comment = input.rating === "down" ? input.comment?.trim() || null : null;
  const now = new Date();
  const [row] = await db
    .insert(messageFeedback)
    .values({ messageId: m.id, userId, workspaceId, threadId: m.threadId, rating: input.rating, reason, comment, updatedAt: now })
    .onConflictDoUpdate({ target: [messageFeedback.messageId, messageFeedback.userId], set: { rating: input.rating, reason, comment, updatedAt: now } })
    .returning();
  return serializeFeedback(row);
}

export async function clearFeedback(workspaceId: string, userId: string, messageId: string): Promise<void> {
  await answerIn(workspaceId, messageId);
  await db.delete(messageFeedback).where(and(eq(messageFeedback.messageId, messageId), eq(messageFeedback.userId, userId), eq(messageFeedback.workspaceId, workspaceId)));
}

/** One query: the person's ratings for every answer in a thread, keyed by message id. */
export async function feedbackForThread(workspaceId: string, userId: string, threadId: string): Promise<Map<string, MessageFeedbackView>> {
  const rows = await db
    .select()
    .from(messageFeedback)
    .where(and(eq(messageFeedback.workspaceId, workspaceId), eq(messageFeedback.threadId, threadId), eq(messageFeedback.userId, userId)));
  return new Map(rows.map((r) => [r.messageId, serializeFeedback(r)]));
}

export interface FeedbackSummary {
  days: number;
  up: number;
  down: number;
  total: number;
  /** Share of ratings that were thumbs up, 0–1; null when nobody rated an answer in the period. */
  satisfaction: number | null;
  reasons: { reason: FeedbackReason; count: number }[];
  byDay: { day: string; up: number; down: number }[];
}

export async function feedbackSummary(workspaceId: string, days: number): Promise<FeedbackSummary> {
  const since = new Date(Date.now() - days * 86400_000);
  const scope = and(eq(messageFeedback.workspaceId, workspaceId), gte(messageFeedback.updatedAt, since));
  const [totals] = await db
    .select({
      up: sql<number>`count(*) filter (where ${messageFeedback.rating} = 'up')::int`,
      down: sql<number>`count(*) filter (where ${messageFeedback.rating} = 'down')::int`,
    })
    .from(messageFeedback)
    .where(scope);
  const reasons = await db
    .select({ reason: sql<FeedbackReason>`${messageFeedback.reason}`, count: sql<number>`count(*)::int` })
    .from(messageFeedback)
    .where(and(scope, eq(messageFeedback.rating, "down"), isNotNull(messageFeedback.reason)))
    .groupBy(messageFeedback.reason)
    .orderBy(desc(sql`count(*)`));
  const byDay = await db
    .select({
      day: sql<string>`to_char(date_trunc('day', ${messageFeedback.updatedAt} at time zone 'Asia/Kolkata'), 'YYYY-MM-DD')`,
      up: sql<number>`count(*) filter (where ${messageFeedback.rating} = 'up')::int`,
      down: sql<number>`count(*) filter (where ${messageFeedback.rating} = 'down')::int`,
    })
    .from(messageFeedback)
    .where(scope)
    .groupBy(sql`1`)
    .orderBy(sql`1`);
  const up = totals?.up ?? 0;
  const down = totals?.down ?? 0;
  const total = up + down;
  return { days, up, down, total, satisfaction: total ? up / total : null, reasons, byDay };
}
