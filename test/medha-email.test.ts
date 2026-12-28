import { connectFixture } from "./provider-fixture.js";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { recipientsOf, slugFromAddress } from "../src/channels/medha-email.js";
import { db } from "../src/db/client.js";
import { auditEvents, threads, workspaces } from "../src/db/schema.js";
import { client, setup, signup, type Ctx } from "./helpers.js";

let ctx: Ctx;
beforeAll(async () => {
  ctx = await setup();
});
afterAll(async () => ctx.app.close());

const HOOK = "/v1/hooks/medha-email/medha-hook-secret-0123456789";
const mail = (to: string, from: string, subject: string, text: string, id = `m-${Math.random()}`) => ({ From: from, To: to, Subject: subject, TextBody: text, MessageID: id });

describe("Medha email", () => {
  it("parses recipients and Medha addresses from provider payloads", () => {
    expect(recipientsOf({ To: "Medha <medha@acme-ab12.anvita.ai>, ravi@acme.in", Cc: "x@y.in" })).toEqual(["medha@acme-ab12.anvita.ai", "ravi@acme.in", "x@y.in"]);
    expect(recipientsOf({ envelope: JSON.stringify({ to: ["medha+acme-ab12@anvita.ai"] }) })).toEqual(["medha+acme-ab12@anvita.ai"]);
    expect(slugFromAddress("medha@acme-ab12.anvita.ai")).toBe("acme-ab12");
    expect(slugFromAddress("medha+acme-ab12@anvita.ai")).toBe("acme-ab12");
    expect(slugFromAddress("medha@acme.evil.com")).toBeNull();
  });

  it("runs Medha as the member who emailed, threads replies, and ignores strangers", async () => {
    const s = await signup(ctx.app);
    const api = client(ctx.app, s);
    const info = (await api.get("/v1/medha-email")).body;
    expect(info).toMatchObject({ enabled: true, inboundConfigured: true });
    const [ws] = await db.select({ slug: workspaces.slug }).from(workspaces).where(eq(workspaces.id, s.workspaceId));
    expect(info.address).toBe(`medha@${ws.slug}.anvita.ai`);

    expect((await ctx.app.inject({ method: "POST", url: "/v1/hooks/medha-email/wrong-secret-xxxxxxxx", payload: mail(info.address, s.email, "Hi", "Hello") })).statusCode).toBe(404);

    const r = await ctx.app.inject({ method: "POST", url: HOOK, payload: mail(`Medha <${info.address}>`, `Test Owner <${s.email}>`, "Slot with the Gujarat distributor", "Find 30 minutes next week with rakesh@gujaratfoods.in and me.", "msg-1") });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().runId).toBeTruthy();
    await ctx.runner.drain();
    const [t] = await db.select().from(threads).where(eq(threads.id, r.json().threadId));
    expect(t).toMatchObject({ channel: "email", title: "Email: Slot with the Gujarat distributor" });
    expect(t.externalRef).toMatch(new RegExp(`^medha:${s.workspaceId}:${s.email}:`));

    // A reply continues the conversation; a redelivery is ignored.
    const again = await ctx.app.inject({ method: "POST", url: HOOK, payload: mail(info.address, s.email, "Re: Slot with the Gujarat distributor", "Make it Tuesday.", "msg-2") });
    expect(again.json().threadId).toBe(t.id);
    expect((await ctx.app.inject({ method: "POST", url: HOOK, payload: mail(info.address, s.email, "Re: x", "dup", "msg-2") })).json()).toEqual({ ignored: "duplicate" });

    // Not a member and not allow-listed.
    expect((await ctx.app.inject({ method: "POST", url: HOOK, payload: mail(info.address, "stranger@gmail.com", "Hi", "Do my homework") })).json()).toEqual({ ignored: "sender not allowed" });
    // Allow-listed, but outside the company while "company only" is on.
    await api.patch("/v1/workspace/settings", { "medhaEmail.allowed": JSON.stringify(["stranger@gmail.com", "@acme.in"]) });
    expect((await ctx.app.inject({ method: "POST", url: HOOK, payload: mail(info.address, "stranger@gmail.com", "Hi", "Do my homework") })).json()).toEqual({ ignored: "sender not allowed" });
    const colleague = await ctx.app.inject({ method: "POST", url: HOOK, payload: mail(info.address, "new.joiner@acme.in", "Leave policy", "How many casual leaves do I get?") });
    expect(colleague.json().runId).toBeTruthy();
    await api.patch("/v1/workspace/settings", { "medhaEmail.companyOnly": false });
    expect((await ctx.app.inject({ method: "POST", url: HOOK, payload: mail(info.address, "stranger@gmail.com", "Hi", "Hello there") })).json().runId).toBeTruthy();

    // Turned off: everything is ignored.
    await api.patch("/v1/workspace/settings", { "medhaEmail.enabled": false });
    expect((await ctx.app.inject({ method: "POST", url: HOOK, payload: mail(info.address, s.email, "Hi", "Hello") })).json()).toEqual({ ignored: "Medha email is off for this workspace" });
    expect((await api.post("/v1/medha-email/test", {})).status).toBe(400);
    await ctx.runner.drain();
  });

  it("sends a test through the same pipeline", async () => {
    const s = await signup(ctx.app);
    const api = client(ctx.app, s);
    const r = await api.post("/v1/medha-email/test", {});
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ threadId: expect.any(String), runId: expect.any(String), address: expect.stringMatching(/^medha@/) });
    await ctx.runner.drain();
    const log = await db.select().from(auditEvents).where(eq(auditEvents.workspaceId, s.workspaceId));
    expect(log.some((e) => e.action === "medha_email.tested")).toBe(true);
  });
});

describe("Medha email approvals", () => {
  it("holds sends to outside people for approval even where policy allows them, unless turned off", async () => {
    const s = await signup(ctx.app);
    const api = client(ctx.app, s);
    await connectFixture(s, "gmail");
    // Without the workspace's default "external email needs approval" policy, sends would go straight out.
    for (const p of (await api.get("/v1/policies")).body.data ?? (await api.get("/v1/policies")).body) if (p.effect === "approve") await api.del(`/v1/policies/${p.id}`);
    await api.post("/v1/policies", { name: "Email is fine", appliesTo: "gmail.send", condition: "always", effect: "allow", priority: 1 });
    const address = (await api.get("/v1/medha-email")).body.address;
    const send = (subject: string) => ctx.app.inject({ method: "POST", url: HOOK, payload: mail(address, s.email, subject, "Draft a summary and email it to someone@outside.com") });

    await send("Summary for the partner");
    await ctx.runner.drain();
    const pending = (await api.get("/v1/approvals?status=pending")).body.data;
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ action: "gmail.send" });
    expect(JSON.stringify(pending[0])).toMatch(/outside your company/);

    await api.patch("/v1/workspace/settings", { "medhaEmail.replyExternalNeedsApproval": false });
    await send("Another summary");
    await ctx.runner.drain();
    expect((await api.get("/v1/approvals?status=pending")).body.data).toHaveLength(1);
    expect((await api.get("/v1/audit")).body.data.map((a: any) => a.action)).toContain("gmail.send");
  });
});

describe("integration kill switch", () => {
  it("stops every connected app for the workspace until an admin resumes, and can't be cleared through settings", async () => {
    const s = await signup(ctx.app);
    const api = client(ctx.app, s);
    const w = await api.post("/v1/workers", { from: "template", templateId: "tpl-report" });
    await api.post(`/v1/workers/${w.body.id}/publish`, {});
    for (const appId of ["metaads", "googleads", "hubspot", "slack"]) await connectFixture(s, appId);

    expect((await api.post("/v1/connections/pause-all", { reason: "x" })).status).toBe(400);
    const on = await api.post("/v1/connections/pause-all", { reason: "Leaked HubSpot token" });
    expect(on.body).toMatchObject({ paused: true, reason: "Leaked HubSpot token", by: "Test Owner" });
    expect((await api.get("/v1/workspace/settings")).body["integrations.killSwitch"]).toBeTruthy();
    // The web app echoes setting changes; that must not release the switch.
    await api.patch("/v1/workspace/settings", { "integrations.killSwitch": "" });
    expect((await api.get("/v1/connections/pause")).body.paused).toBe(true);

    const run = await api.post(`/v1/workers/${w.body.id}/runs`, {});
    await ctx.runner.drain();
    expect(JSON.stringify((await api.get(`/v1/runs/${run.body.id}`)).body)).toMatch(/paused every connected app/);

    expect((await api.post("/v1/connections/resume-all", {})).body).toEqual({ paused: false });
    expect((await api.get("/v1/connections/pause")).body.paused).toBe(false);
    const ok = await api.post(`/v1/workers/${w.body.id}/runs`, {});
    await ctx.runner.drain();
    expect((await api.get(`/v1/runs/${ok.body.id}`)).body.status).toBe("waiting_approval");
    const log = await db.select().from(auditEvents).where(eq(auditEvents.workspaceId, s.workspaceId));
    expect(log.map((e) => e.action)).toEqual(expect.arrayContaining(["integrations.kill_switch.engaged", "integrations.kill_switch.released"]));
  });
});
