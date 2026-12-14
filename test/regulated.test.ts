import { connectFixture } from "./provider-fixture.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { policyFrom } from "../src/services/security.js";
import { client, setup, signup, type Ctx } from "./helpers.js";

let ctx: Ctx;
beforeAll(async () => (ctx = await setup()));
afterAll(async () => ctx.app.close());

const ask = "Get Meta ads ROAS for last week, build a PDF report and email it to ops@kesarfoods.in";

async function runFor(regulated: boolean) {
  const s = await signup(ctx.app, { domain: "kesarfoods.in" });
  const api = client(ctx.app, s);
  for (const appId of ["metaads", "gmail"]) await connectFixture(s, appId);
  // This workspace lets Anvita email its own team without asking.
  expect((await api.post("/v1/policies", { name: "Internal email is fine", appliesTo: "gmail.send", condition: "external_recipients == 0", effect: "allow", priority: 1 })).status).toBe(201);
  if (regulated) expect((await api.patch("/v1/workspace/settings", { "compliance.mode": "healthcare" })).status).toBe(200);
  const t = await api.post("/v1/threads", { text: ask });
  await ctx.runner.drain();
  return { api, run: (await api.get(`/v1/runs/${t.body.run.id}`)).body };
}

describe("regulated-data mode", () => {
  it("forces redaction and turns web search off by default", () => {
    expect(policyFrom({ "compliance.mode": "healthcare" })).toMatchObject({ regulated: true, piiRedaction: true, allowWeb: false });
    expect(policyFrom({ "compliance.mode": "healthcare", "compliance.allowWeb": true }).allowWeb).toBe(true);
    expect(policyFrom({})).toMatchObject({ regulated: false, piiRedaction: false, allowWeb: true });
  });

  it("overrides allow policies: anything sent outside needs a person", async () => {
    const normal = await runFor(false);
    expect(normal.run.status).toBe("succeeded");

    const reg = await runFor(true);
    expect(reg.run.status).toBe("waiting_approval");
    const pending = (await reg.api.get("/v1/approvals")).body.data.find((a: any) => a.status === "pending");
    expect(pending).toMatchObject({ action: "gmail.send" });
    expect(pending.reason).toMatch(/Regulated-data mode/);
  });

  it("validates the mode, keeps redaction on and reports the compliance posture", async () => {
    const s = await signup(ctx.app);
    const api = client(ctx.app, s);
    expect((await api.patch("/v1/workspace/settings", { "compliance.mode": "hipaa-ish" })).status).toBe(400);
    await api.patch("/v1/workspace/settings", { "compliance.mode": "regulated" });
    const off = await api.patch("/v1/workspace/settings", { "security.piiRedaction": false });
    expect(off.status).toBe(400);
    expect(off.body.error.message).toMatch(/stays on/);
    const c = (await api.get("/v1/workspace/compliance")).body;
    expect(c).toMatchObject({ mode: "regulated", regulated: true });
    const by = Object.fromEntries(c.checks.map((x: any) => [x.id, x.status]));
    expect(by).toMatchObject({ pii: "ok", approvals: "ok", web: "ok", mfa: "warn", retention: "warn", audit: "ok" });
    // Turning the mode off lets redaction be switched off again.
    await api.patch("/v1/workspace/settings", { "compliance.mode": "off" });
    expect((await api.patch("/v1/workspace/settings", { "security.piiRedaction": false })).status).toBe(200);
  });
});
