import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { config } from "../src/config.js";
import { db } from "../src/db/client.js";
import { creditLedger, subscriptions } from "../src/db/schema.js";
import { charge, getBalance, grant } from "../src/services/credits.js";
import { billingCycle } from "../src/services/subscriptions.js";
import { planById } from "../src/services/plans.js";
import { client, setup, signup, type Ctx } from "./helpers.js";

/** Plan and trial credits last one period; top-ups never expire; plan credits are spent first. */
let ctx: Ctx;
beforeAll(async () => (ctx = await setup()));
afterAll(async () => ctx?.app.close());

const expire = (workspaceId: string) => db.update(subscriptions).set({ currentPeriodEnd: new Date(Date.now() - 60_000) }).where(eq(subscriptions.workspaceId, workspaceId));

describe("credit periods", () => {
  it("a new workspace gets the trial credits; unused ones end with the trial, top-ups stay", async () => {
    const s = await signup(ctx.app);
    const api = client(ctx.app, s);
    expect(await getBalance(s.workspaceId)).toMatchObject({ remaining: config.DEFAULT_PLAN_CREDITS, creditsUsed: 0 });

    await charge(s.workspaceId, 1000, { type: "test", id: "t1" });
    await grant(s.workspaceId, 3000, "topup");
    expect(await getBalance(s.workspaceId)).toMatchObject({ remaining: config.DEFAULT_PLAN_CREDITS + 2000, creditsUsed: 1000, creditsTotal: config.DEFAULT_PLAN_CREDITS + 3000 });

    await expire(s.workspaceId);
    await billingCycle();
    expect((await api.get("/v1/billing/plans")).body.subscription).toMatchObject({ plan: "starter" });
    // Trial leftovers end; the 3,000 bought stays, plus Starter's month.
    expect(await getBalance(s.workspaceId)).toMatchObject({ remaining: 3000 + planById.starter.credits, creditsUsed: 0 });
    const expiry = await db.select().from(creditLedger).where(eq(creditLedger.workspaceId, s.workspaceId));
    expect(expiry.filter((r) => r.reason === "expiry").map((r) => r.delta)).toEqual([-(config.DEFAULT_PLAN_CREDITS - 1000)]);
  });

  it("Starter's monthly credits refresh instead of piling up, and spending past them uses top-ups", async () => {
    const s = await signup(ctx.app);
    await expire(s.workspaceId);
    await billingCycle(); // trial → Starter
    await grant(s.workspaceId, 500, "topup");
    await charge(s.workspaceId, planById.starter.credits + 200, { type: "test", id: "t2" }); // all of Starter + 200 of the top-up
    for (let month = 0; month < 3; month++) {
      await expire(s.workspaceId);
      await billingCycle();
    }
    expect((await getBalance(s.workspaceId)).remaining).toBe(planById.starter.credits + 300);
  });
});
