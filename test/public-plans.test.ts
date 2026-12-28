import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PLANS } from "../src/services/plans.js";
import { setup, type Ctx } from "./helpers.js";

let ctx: Ctx;
beforeAll(async () => { ctx = await setup(); });
afterAll(async () => { await ctx.app.close(); });

describe("public price list", () => {
  it("is readable without signing in, cacheable, and carries no workspace data", async () => {
    const r = await ctx.app.inject({ method: "GET", url: "/v1/public/plans" });
    expect(r.statusCode).toBe(200);
    expect(r.headers["cache-control"]).toContain("public");
    const body = r.json() as { currency: string; topupPricePer1000: number; plans: { id: string; price: number | null; yearlyPrice: number | null; featureLabels: string[] }[] };
    expect(body.plans.map((p) => p.id)).toEqual(PLANS.map((p) => p.id));
    expect(body.topupPricePer1000).toBeGreaterThan(0);
    const growth = body.plans.find((p) => p.id === "growth")!;
    expect(growth.yearlyPrice).toBe((growth.price ?? 0) * 10);
    expect(growth.featureLabels.length).toBeGreaterThan(0);
    expect(body.plans.find((p) => p.id === "enterprise")!.price).toBeNull();
    expect(Object.keys(body)).not.toContain("subscription");
    expect(Object.keys(body)).not.toContain("usage");
  });
});
