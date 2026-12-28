import { connectFixture } from "./provider-fixture.js";
import { eq } from "drizzle-orm";
import type { InjectOptions } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../src/db/client.js";
import { invoices, workspaces } from "../src/db/schema.js";
import { purgeDeletedWorkspaces } from "../src/services/platform.js";
import { client, setup, signup, type Ctx } from "./helpers.js";

const TOKEN = "test-ops-token-0123456789abcdef0123456789";
const ACTOR = { id: "stf_root", email: "aarav@anvita.ai", name: "Aarav", role: "superadmin" };
const actorHeader = (a = ACTOR) => Buffer.from(JSON.stringify(a)).toString("base64url");

let ctx: Ctx;
beforeAll(async () => {
  ctx = await setup();
});
afterAll(async () => ctx.app.close());

/** Calls the internal ops API the way the console API does. */
async function ops(method: InjectOptions["method"], url: string, payload?: unknown, o: { token?: string; actor?: typeof ACTOR | null } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${o.token ?? TOKEN}` };
  if (o.actor !== null) headers["x-ops-actor"] = actorHeader(o.actor ?? ACTOR);
  const res = await ctx.app.inject({ method, url: `/v1/internal/ops${url}`, payload: payload as InjectOptions["payload"], headers });
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
}

describe("internal ops API", () => {
  it("refuses callers without the service token or an actor, and old /admin routes are gone", async () => {
    expect((await ops("POST", "/tenants/x/suspend", { reason: "nope" }, { token: "wrong-token-wrong-token-wrong-token-00" })).status).toBe(401);
    expect((await ops("POST", "/tenants/x/suspend", { reason: "nope" }, { actor: null })).status).toBe(400);
    const s = await signup(ctx.app);
    expect((await client(ctx.app, s).get("/v1/admin/overview")).status).toBe(404);
    // A tenant's own token is not a service token.
    const r = await ctx.app.inject({ method: "POST", url: "/v1/internal/ops/tenants/x/suspend", payload: { reason: "nope" }, headers: { authorization: `Bearer ${s.token}`, "x-ops-actor": actorHeader() } });
    expect(r.statusCode).toBe(401);
  });

  it("creates a client with an owner invite, industry, region, support policy and packs", async () => {
    const r = await ops("POST", "/tenants", { name: "Kesar Clinics", industry: "Healthcare", region: "India (Hyderabad)", ownerEmail: "owner@kesarclinics.test", ownerName: "Dr Rao", plan: "growth", trialDays: 14, packs: ["healthcare"], supportAccess: "always" });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.inviteLink).toMatch(/\/invite\/inv_/);
    const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, r.body.id));
    expect(ws).toMatchObject({ industry: "Healthcare", region: "India (Hyderabad)", plan: "growth", installedPacks: ["healthcare"] });
    expect(ws.settings["support.access"]).toBe("always");
  });

  it("adjusts credits and plans, extends trials, suspends and reactivates — all in the tenant's audit log", async () => {
    const s = await signup(ctx.app);
    const api = client(ctx.app, s);
    const before = (await api.get("/v1/billing")).body.creditsTotal;
    expect((await ops("POST", `/tenants/${s.workspaceId}/credits`, { credits: 5000, reason: "Goodwill for outage" })).status).toBe(200);
    expect((await api.get("/v1/billing")).body.creditsTotal).toBe(before + 5000);
    expect((await ops("PATCH", `/tenants/${s.workspaceId}`, { extendTrialDays: 10, notes: "Pilot customer", supportAccess: "never", reason: "Pilot" })).status).toBe(200);
    expect((await api.get("/v1/workspace/settings")).body["support.access"] ?? (await db.select().from(workspaces).where(eq(workspaces.id, s.workspaceId)))[0].settings["support.access"]).toBe("never");

    expect((await ops("POST", `/tenants/${s.workspaceId}/suspend`, { reason: "Unpaid invoices" })).status).toBe(200);
    const blocked = await api.get("/v1/threads");
    expect(blocked.status).toBe(403);
    expect(blocked.body.error).toMatchObject({ code: "workspace_suspended" });
    expect((await ops("POST", `/tenants/${s.workspaceId}/reactivate`, { reason: "Paid" })).status).toBe(200);
    expect((await api.get("/v1/threads")).status).toBe(200);
    const trail = (await api.get("/v1/audit")).body.data;
    expect(trail.map((e: any) => e.action)).toEqual(expect.arrayContaining(["workspace.suspended", "workspace.reactivated", "billing.credits_adjusted", "billing.trial_extended"]));
    expect(trail.find((e: any) => e.action === "workspace.suspended").actor).toBe("Medha · Aarav");
  });

  it("support access: honours the client's policy, issues a read-only token, and staff can end it", async () => {
    const s = await signup(ctx.app);
    const owner = client(ctx.app, s);
    await owner.post("/v1/threads", { title: "Payroll question" });
    const g = await ops("POST", `/tenants/${s.workspaceId}/support-grants`, { reason: "Investigating a failed payroll run", hours: 2 });
    expect(g.body).toMatchObject({ status: "requested", policy: "ask", staffEmail: "aarav@anvita.ai" });
    expect((await ops("POST", `/support-grants/${g.body.id}/token`)).status).toBe(409);
    expect((await owner.post(`/v1/workspace/support-access/${g.body.id}/approve`)).body.status).toBe("active");
    // Only the staff member the grant was issued to can use it.
    expect((await ops("POST", `/support-grants/${g.body.id}/token`, undefined, { actor: { ...ACTOR, id: "stf_other" } })).status).toBe(403);
    const t = (await ops("POST", `/support-grants/${g.body.id}/token`)).body;
    expect(t).toMatchObject({ workspaceId: s.workspaceId, clientAppUrl: "http://web.test" });
    const support = client(ctx.app, { token: t.accessToken });
    expect((await support.get("/v1/threads")).body.data.some((x: any) => x.title === "Payroll question")).toBe(true);
    const me = (await support.get("/v1/me")).body;
    expect(me).toMatchObject({ role: "viewer", currentWorkspaceId: s.workspaceId, support: { readOnly: true }, user: { name: "Medha Support · Aarav" } });
    const write = await support.post("/v1/threads", { title: "Should fail" });
    expect(write.body.error.code).toBe("support_read_only");
    expect((await ops("POST", `/support-grants/${g.body.id}/end`)).status).toBe(200);
    expect((await support.get("/v1/threads")).status).toBe(401);
    expect((await owner.get("/v1/workspace/support-access")).body.data[0].status).toBe("ended");
    expect((await owner.get("/v1/audit")).body.data.map((e: any) => e.action)).toEqual(expect.arrayContaining(["support.access_requested", "support.access_approved", "support.session_started", "support.session_ended"]));

    await owner.patch("/v1/workspace/settings", { "support.access": "never" });
    const refused = await ops("POST", `/tenants/${s.workspaceId}/support-grants`, { reason: "Investigating something else", hours: 1 });
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe("support_access_disabled");
    await owner.patch("/v1/workspace/settings", { "support.access": "always" });
    expect((await ops("POST", `/tenants/${s.workspaceId}/support-grants`, { reason: "Standing consent check", hours: 1 })).body.status).toBe("active");
  });

  it("blocks and unblocks users", async () => {
    const s = await signup(ctx.app);
    expect((await ops("POST", `/users/${s.userId}/block`, { reason: "Abuse report" })).status).toBe(200);
    expect((await client(ctx.app, s).get("/v1/me")).status).toBe(401);
    const login = await ctx.app.inject({ method: "POST", url: "/v1/auth/login", remoteAddress: "10.201.9.9", payload: { email: s.email, password: "correct-horse-battery" } });
    expect(login.statusCode).toBe(403);
    expect((await ops("POST", `/users/${s.userId}/unblock`, { reason: "Resolved" })).status).toBe(200);
  });

  it("targets announcements by plan and client; maintenance banners reach everyone", async () => {
    const a = await signup(ctx.app);
    const b = await signup(ctx.app);
    const all = (await ops("POST", "/announcements", { title: "Scheduled maintenance Sunday 02:00 IST", level: "warning" })).body;
    const only = (await ops("POST", "/announcements", { title: "Your pilot ends Friday", target: { kind: "clients", clientIds: [a.workspaceId] }, dismissible: false })).body;
    const titles = async (s: typeof a) => (await client(ctx.app, s).get("/v1/announcements")).body.data.map((x: any) => x.title);
    expect(await titles(a)).toEqual(expect.arrayContaining([all.title, only.title]));
    expect(await titles(b)).toContain(all.title);
    expect(await titles(b)).not.toContain(only.title);
    expect((await ops("POST", `/announcements/${only.id}/end`)).status).toBe(200);
    expect(await titles(a)).not.toContain(only.title);

    const k = (await ops("POST", "/kill-switches", { kind: "maintenance_banner", reason: "DB upgrade", message: "Anvita is read-only until 03:00 IST", durationHours: 2 })).body;
    const banner = (await client(ctx.app, b).get("/v1/announcements")).body.data[0];
    expect(banner).toMatchObject({ title: "Anvita is read-only until 03:00 IST", level: "critical", dismissible: false });
    await ops("POST", `/kill-switches/${k.id}/lift`, { reason: "Done" });
    expect(await titles(b)).not.toContain("Anvita is read-only until 03:00 IST");
    expect((await ops("DELETE", `/announcements/${all.id}`)).status).toBe(204);
  });

  it("feature flags: default and per-client override gate features", async () => {
    const s = await signup(ctx.app);
    const api = client(ctx.app, s);
    expect((await api.get("/v1/workspace/flags")).body.flags).toMatchObject({ proactive_suggestions: true, voice_channel: true });
    expect((await ops("PUT", `/flags/voice_channel/overrides/${s.workspaceId}`, { value: false, reason: "Not in their contract" })).status).toBe(200);
    expect((await api.get("/v1/workspace/flags")).body.flags.voice_channel).toBe(false);
    const voice = await api.post("/v1/channel-endpoints", { kind: "voice", name: "Support line", config: { provider: "twilio", number: "+918000000000" }, secrets: { authToken: "x" } });
    expect(voice.status).toBe(403);
    expect(voice.body.error.code).toBe("feature_disabled");
    expect((await ops("DELETE", `/flags/voice_channel/overrides/${s.workspaceId}?reason=Contract%20signed`)).status).toBe(204);
    expect((await api.get("/v1/workspace/flags")).body.flags.voice_channel).toBe(true);
    await ops("PUT", "/flags/proactive_suggestions", { defaultOn: false, reason: "Incident" });
    expect((await api.post("/v1/suggestions/refresh")).body.error.code).toBe("feature_disabled");
    await ops("PUT", "/flags/proactive_suggestions", { defaultOn: true, reason: "Resolved" });
    expect((await ops("PUT", "/flags/new_flag/overrides/x", { value: true, reason: "test" })).status).toBe(404);
  });

  it("pause_workers holds Worker runs until lifted; disable_connector stops that app's tools", async () => {
    const s = await signup(ctx.app);
    const api = client(ctx.app, s);
    const w = await api.post("/v1/workers", { from: "template", templateId: "tpl-report" });
    await api.post(`/v1/workers/${w.body.id}/publish`, {});
    for (const appId of ["metaads", "googleads", "hubspot", "slack"]) await connectFixture(s, appId);

    const k = (await ops("POST", "/kill-switches", { kind: "pause_workers", target: s.workspaceId, reason: "Runaway loop", durationHours: 1 })).body;
    const run = await api.post(`/v1/workers/${w.body.id}/runs`, {});
    await ctx.runner.drain();
    expect((await api.get(`/v1/runs/${run.body.id}`)).body.status).toBe("queued");
    const lifted = (await ops("POST", `/kill-switches/${k.id}/lift`, { reason: "Fixed" })).body;
    expect(lifted.resumedRuns).toBeGreaterThanOrEqual(1);
    await ctx.runner.drain();
    expect((await api.get(`/v1/runs/${run.body.id}`)).body.status).toBe("waiting_approval");

    const off = (await ops("POST", "/kill-switches", { kind: "disable_connector", target: "hubspot", reason: "HubSpot API incident", durationHours: 1 })).body;
    const run2 = await api.post(`/v1/workers/${w.body.id}/runs`, {});
    await ctx.runner.drain();
    const r2 = (await api.get(`/v1/runs/${run2.body.id}`)).body;
    expect(JSON.stringify(r2)).toMatch(/turned off by Medha/);
    await ops("POST", `/kill-switches/${off.id}/lift`, { reason: "Recovered" });

    expect((await ops("POST", "/kill-switches", { kind: "force_reauth", target: "slack", reason: "Token leak at vendor", durationHours: 1 })).body.affected).toBeGreaterThanOrEqual(1);
    expect((await api.get("/v1/connections")).body.data.find((c: any) => c.appId === "slack").status).not.toBe("healthy");
    expect((await ops("POST", "/kill-switches", { kind: "pause_workers", reason: "x", durationHours: 100 })).status).toBe(400);
  });

  it("marks invoices paid, voids and resends them", async () => {
    const r = await ops("POST", "/tenants", { name: "Indus Fintech", ownerEmail: "cfo@indus.test", ownerName: "Meera", plan: "business" });
    const [inv] = await db.select().from(invoices).where(eq(invoices.workspaceId, r.body.id));
    expect(inv.status).toBe("due");
    expect((await ops("POST", `/invoices/${inv.id}/resend`, {})).status).toBe(200);
    expect((await ops("POST", `/invoices/${inv.id}/void`, {})).status).toBe(400);
    expect((await ops("POST", `/invoices/${inv.id}/mark-paid`, { reason: "NEFT UTR 1234" })).status).toBe(200);
    expect((await ops("POST", `/invoices/${inv.id}/mark-paid`, {})).status).toBe(409);
    expect((await ops("POST", `/invoices/${inv.id}/void`, { reason: "Duplicate" })).status).toBe(409);
  });

  it("schedules deletion, cancels it, and purges after the window", async () => {
    const s = await signup(ctx.app, { workspaceName: "Short Lived Co" });
    expect((await ops("POST", `/tenants/${s.workspaceId}/schedule-deletion`, { reason: "Customer asked to close" })).body.status).toBe("pending_deletion");
    expect((await client(ctx.app, s).get("/v1/threads")).body.error.code).toBe("workspace_suspended");
    expect((await ops("POST", `/tenants/${s.workspaceId}/suspend`, { reason: "x x x" })).status).toBe(409);
    expect((await ops("POST", `/tenants/${s.workspaceId}/cancel-deletion`, { reason: "Changed their mind" })).body.status).toBe("suspended");
    await ops("POST", `/tenants/${s.workspaceId}/schedule-deletion`, { reason: "Closing for real" });
    await db.update(workspaces).set({ deletionScheduledAt: new Date(Date.now() - 1000) }).where(eq(workspaces.id, s.workspaceId));
    expect(await purgeDeletedWorkspaces()).toBeGreaterThanOrEqual(1);
    expect((await ops("POST", `/tenants/${s.workspaceId}/suspend`, { reason: "gone" })).status).toBe(404);
  });
});
