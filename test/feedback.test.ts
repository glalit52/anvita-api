import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../src/db/client.js";
import { messages, threads } from "../src/db/schema.js";
import { newId } from "../src/lib/ids.js";
import { client, setup, signup, type Ctx, type Session } from "./helpers.js";

let ctx: Ctx;
beforeAll(async () => (ctx = await setup()));
afterAll(async () => ctx.app.close());

/** A finished conversation: one question and one answer, written straight to the database (no model call). */
async function conversation(s: Session) {
  const threadId = newId("thr");
  await db.insert(threads).values({ id: threadId, workspaceId: s.workspaceId, createdBy: s.userId, title: "Feedback test" });
  const question = newId("msg");
  const answer = newId("msg");
  await db.insert(messages).values([
    { id: question, workspaceId: s.workspaceId, threadId, role: "user", author: "Test Owner", authorId: s.userId, blocks: [{ type: "text", text: "How many invoices are overdue?" }], createdAt: new Date(Date.now() - 1000) },
    { id: answer, workspaceId: s.workspaceId, threadId, role: "assistant", author: "Medha", blocks: [{ type: "text", text: "Three invoices are overdue." }] },
  ]);
  return { threadId, question, answer };
}

describe("answer feedback", () => {
  it("sets, replaces, clears, and comes back on reload", async () => {
    const s = await signup(ctx.app);
    const c = client(ctx.app, s);
    const { threadId, answer } = await conversation(s);

    const up = await c.put(`/v1/messages/${answer}/feedback`, { rating: "up" });
    expect(up.status).toBe(200);
    expect(up.body).toEqual({ rating: "up", reason: null, comment: null });

    let t = await c.get(`/v1/threads/${threadId}`);
    expect(t.body.messages.find((m: { id: string }) => m.id === answer).feedback).toEqual({ rating: "up", reason: null, comment: null });

    const down = await c.put(`/v1/messages/${answer}/feedback`, { rating: "down", reason: "inaccurate", comment: "  It's four, not three.  " });
    expect(down.status).toBe(200);
    expect(down.body).toEqual({ rating: "down", reason: "inaccurate", comment: "It's four, not three." });

    // Thumbs up drops the reason and comment that only explained a thumbs down.
    const upAgain = await c.put(`/v1/messages/${answer}/feedback`, { rating: "up", reason: "inaccurate", comment: "ignored" });
    expect(upAgain.body).toEqual({ rating: "up", reason: null, comment: null });

    expect((await c.del(`/v1/messages/${answer}/feedback`)).status).toBe(204);
    t = await c.get(`/v1/threads/${threadId}`);
    expect(t.body.messages.find((m: { id: string }) => m.id === answer).feedback).toBeUndefined();
  });

  it("only rates finished answers in the caller's own workspace", async () => {
    const s = await signup(ctx.app);
    const other = await signup(ctx.app);
    const c = client(ctx.app, s);
    const { question, answer } = await conversation(s);
    const theirs = await conversation(other);

    expect((await c.put(`/v1/messages/${question}/feedback`, { rating: "up" })).status).toBe(400);
    expect((await c.put(`/v1/messages/${theirs.answer}/feedback`, { rating: "up" })).status).toBe(404);
    expect((await c.del(`/v1/messages/${theirs.answer}/feedback`)).status).toBe(404);
    expect((await c.put(`/v1/messages/${answer}/feedback`, { rating: "sideways" })).status).toBe(400);
    expect((await c.put(`/v1/messages/${answer}/feedback`, { rating: "down", reason: "made_up" })).status).toBe(400);
    expect((await c.put(`/v1/messages/${answer}/feedback`, { rating: "down", comment: "x".repeat(1001) })).status).toBe(400);

    const streamingId = newId("msg");
    await db.insert(messages).values({ id: streamingId, workspaceId: s.workspaceId, threadId: (await conversation(s)).threadId, role: "assistant", author: "Medha", blocks: [], streaming: true });
    expect((await c.put(`/v1/messages/${streamingId}/feedback`, { rating: "up" })).status).toBe(400);
  });

  it("keeps each person's rating private and counts everyone in analytics", async () => {
    const s = await signup(ctx.app);
    const c = client(ctx.app, s);
    const { threadId, answer } = await conversation(s);
    const second = await conversation(s);

    expect((await c.get("/v1/analytics/feedback?days=30")).body).toMatchObject({ up: 0, down: 0, total: 0, satisfaction: null, reasons: [] });

    await c.put(`/v1/messages/${answer}/feedback`, { rating: "up" });
    await c.put(`/v1/messages/${second.answer}/feedback`, { rating: "down", reason: "incomplete" });

    const summary = (await c.get("/v1/analytics/feedback?days=30")).body;
    expect(summary).toMatchObject({ days: 30, up: 1, down: 1, total: 2, satisfaction: 0.5 });
    expect(summary.reasons).toEqual([{ reason: "incomplete", count: 1 }]);
    expect(summary.byDay.reduce((n: number, d: { up: number; down: number }) => n + d.up + d.down, 0)).toBe(2);

    // A different workspace sees none of it.
    const other = await signup(ctx.app);
    expect((await client(ctx.app, other).get("/v1/analytics/feedback")).body.total).toBe(0);

    // The thread still loads for the rater with their rating attached.
    const t = await c.get(`/v1/threads/${threadId}`);
    expect(t.body.messages.find((m: { id: string }) => m.id === answer).feedback.rating).toBe("up");
  });
});
