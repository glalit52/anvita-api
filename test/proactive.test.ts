import { connectFixture } from "./provider-fixture.js";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../src/db/client.js";
import { messages, threads } from "../src/db/schema.js";
import { charge } from "../src/services/credits.js";
import { findPatterns, keywords, matchTemplate } from "../src/services/suggestions.js";
import { client, setup, signup, type Ctx } from "./helpers.js";

let ctx: Ctx;
beforeAll(async () => (ctx = await setup()));
afterAll(async () => ctx.app.close());

describe("suggested automations", () => {
  it("groups repeated requests regardless of dates and numbers", () => {
    expect(keywords("Please send the Weekly SALES reports for 12 Oct!")).toEqual(["weekly", "sale", "report"]);
    const at = (d: number) => new Date(Date.UTC(2026, 10, d, 9));
    const p = findPatterns([
      { text: "Send me the weekly sales report by region", at: at(2), author: "Asha" },
      { text: "weekly sales report by region for Monday please", at: at(9), author: "Asha" },
      { text: "Can you send the sales report by region, weekly numbers", at: at(16), author: "Ravi" },
      { text: "What is our refund policy for damaged goods?", at: at(16), author: "Ravi" },
    ]);
    expect(p).toHaveLength(1);
    expect(p[0].examples).toHaveLength(3);
    expect(p[0].keywords).toEqual(expect.arrayContaining(["sale", "report", "region"]));
    // The same request three times on one day is not a habit yet.
    expect(findPatterns([1, 2, 3].map(() => ({ text: "weekly sales report by region", at: at(2), author: "A" })))).toHaveLength(0);
    expect(matchTemplate(keywords("reconcile gstr-2b purchase register mismatches"))).toBeTruthy();
  });

  it("finds a recurring chat request, suggests it, and never re-suggests a dismissed one", async () => {
    const s = await signup(ctx.app);
    const api = client(ctx.app, s);
    const asks = ["Send me the weekly sales report by region", "weekly sales report by region for this Monday", "Pull the sales report by region, weekly view", "What's the weather in Pune?"];
    const ids: string[] = [];
    for (const text of asks) ids.push((await api.post("/v1/threads", { text })).body.id);
    await ctx.runner.drain();
    // Spread them over different days.
    for (const [i, id] of ids.entries()) await db.update(messages).set({ createdAt: new Date(Date.now() - (i * 7 + 1) * 86_400_000) }).where(eq(messages.threadId, id));

    expect((await api.post("/v1/suggestions/refresh")).body.created).toBe(1);
    const list = (await api.get("/v1/suggestions")).body.data;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ occurrences: 3, status: "open" });
    expect(list[0].evidence).toMatch(/Asked 3 times on 3 days/);
    expect(list[0].prompt).toMatch(/sales report by region/i);
    expect((await api.get("/v1/notifications")).body.data.some((n: any) => /noticed a request you make often/.test(n.title))).toBe(true);

    expect((await api.post(`/v1/suggestions/${list[0].id}/dismiss`)).body.status).toBe("dismissed");
    expect((await api.post("/v1/suggestions/refresh")).body.created).toBe(0);
    expect((await api.get("/v1/suggestions")).body.data).toHaveLength(0);
    expect((await api.get("/v1/audit")).body.data.map((e: any) => e.action)).toContain("suggestion.dismissed");

    // Workspaces can't see each other's suggestions.
    const other = client(ctx.app, await signup(ctx.app));
    expect((await other.post(`/v1/suggestions/${list[0].id}/accept`)).status).toBe(404);
    await db.delete(threads).where(inArray(threads.id, ids));
  });
});

describe("spend limits", () => {
  it("validates limits and refuses new work once the monthly cap is reached", async () => {
    const s = await signup(ctx.app);
    const api = client(ctx.app, s);
    expect((await api.patch("/v1/workspace/settings", { "billing.monthlyCap": -5 })).status).toBe(400);
    expect((await api.patch("/v1/workspace/settings", { "billing.monthlyCap": 500 })).status).toBe(200);
    expect((await api.get("/v1/billing/limits")).body).toMatchObject({ monthlyCap: 500, runCap: 0, usedThisMonth: 0, remainingThisMonth: 500 });

    await charge(s.workspaceId, 480, { type: "run", id: "run_test" });
    const r = await api.post("/v1/threads", { text: "hello" });
    expect(r.status).toBe(402);
    expect(r.body.error.code).toBe("spend_cap_reached");
    expect((await api.get("/v1/notifications")).body.data.some((n: any) => /Monthly spend limit reached/.test(n.title))).toBe(true);

    // Raising the cap lets work continue.
    await api.patch("/v1/workspace/settings", { "billing.monthlyCap": 0 });
    expect((await api.post("/v1/threads", { text: "hello" })).status).toBe(201);
  });

  it("stops a run that goes past the per-run limit", async () => {
    const s = await signup(ctx.app, { domain: "kesarfoods.in" });
    const api = client(ctx.app, s);
    for (const appId of ["metaads", "gmail"]) await connectFixture(s, appId);
    await api.patch("/v1/workspace/settings", { "billing.runCap": 1 });
    const t = await api.post("/v1/threads", { text: "Get Meta ads ROAS for last week, build a PDF report and email it to investors@saffronvc.in" });
    await ctx.runner.drain();
    const run = (await api.get(`/v1/runs/${t.body.run.id}`)).body;
    expect(run.status).toBe("failed");
    expect(run.error).toMatch(/per-run limit of 1/);
  });
});
