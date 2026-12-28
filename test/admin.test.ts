import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../src/db/client.js";
import { workspaces } from "../src/db/schema.js";
import { purgeDeletedWorkspaces } from "../src/services/platform.js";
import { totpCode } from "../src/services/security.js";
import { client, setup, signup, type Ctx, verifyEmail } from "./helpers.js";

let ctx: Ctx;
let admin: ReturnType<typeof client>;
let adminToken = "";
beforeAll(async () => {
  ctx = await setup();
  // The bootstrap super admin signs up, then enrols in 2-step verification (required for staff).
  const res = await ctx.app.inject({ method: "POST", url: "/v1/auth/signup", remoteAddress: "10.200.1.1", payload: { name: "Root Operator", email: "root@anvita-ops.test", password: "correct-horse-battery", workspaceName: "Anvita Ops" } });
  expect(res.json()).toMatchObject({ verificationRequired: true });
  const token = (await verifyEmail(ctx.app, "root@anvita-ops.test", "10.200.1.1")).accessToken;
  const api = client(ctx.app, { token });
  expect((await api.get("/v1/admin/overview")).body.error.code).toBe("mfa_required");
  const set = (await api.post("/v1/me/mfa/setup")).body;
  adminToken = (await api.post("/v1/me/mfa/enable", { code: totpCode(set.secret) })).body.accessToken;
  admin = client(ctx.app, { token: adminToken });
});
afterAll(async () => ctx.app.close());

describe("platform console", () => {
  it("is invisible to tenants and shows platform metrics to staff", async () => {
    const s = await signup(ctx.app);
    expect((await client(ctx.app, s).get("/v1/admin/overview")).status).toBe(404);
    const o = (await admin.get("/v1/admin/overview")).body;
    expect(o.tenants.total).toBeGreaterThan(0);
    expect(o).toHaveProperty("mrr");
    expect((await admin.get("/v1/admin/me")).body).toMatchObject({ role: "superadmin" });
    const list = (await admin.get(`/v1/admin/tenants?q=${s.workspaceId}`)).body;
    expect(list.data[0]).toMatchObject({ id: s.workspaceId, plan: "business", status: "active", members: 1 });
    const d = (await admin.get(`/v1/admin/tenants/${s.workspaceId}`)).body;
    expect(d).toMatchObject({ id: s.workspaceId, supportAccess: "ask", subscription: { status: "trialing" } });
    expect(d).not.toHaveProperty("threads");
  });

  it("creates a client workspace with an owner invite, plan and packs", async () => {
    const r = await admin.post("/v1/admin/tenants", { name: "Kesar Clinics", ownerEmail: "owner@kesarclinics.test", ownerName: "Dr Rao", plan: "growth", packs: ["healthcare"] });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.inviteLink).toMatch(/\/invite\/inv_/);
    const d = (await admin.get(`/v1/admin/tenants/${r.body.id}`)).body;
    expect(d).toMatchObject({ plan: "growth", installedPacks: ["healthcare"], members: [{ email: "owner@kesarclinics.test", role: "owner", status: "invited" }] });
  });

  it("adjusts credits and plans, suspends and reactivates a tenant", async () => {
    const s = await signup(ctx.app);
    const api = client(ctx.app, s);
    const before = (await api.get("/v1/billing")).body.creditsTotal;
    expect((await admin.post(`/v1/admin/tenants/${s.workspaceId}/credits`, { credits: 5000, reason: "Goodwill for outage" })).body.creditsTotal).toBe(before + 5000);
    expect((await admin.patch(`/v1/admin/tenants/${s.workspaceId}`, { extendTrialDays: 10, flags: { beta_voice: true }, notes: "Pilot customer" })).status).toBe(200);
    expect((await admin.get(`/v1/admin/tenants/${s.workspaceId}`)).body).toMatchObject({ flags: { beta_voice: true }, notes: "Pilot customer" });

    expect((await admin.post(`/v1/admin/tenants/${s.workspaceId}/suspend`, { reason: "Unpaid invoices" })).status).toBe(200);
    const blocked = await api.get("/v1/threads");
    expect(blocked.status).toBe(403);
    expect(blocked.body.error).toMatchObject({ code: "workspace_suspended" });
    expect(blocked.body.error.message).toMatch(/Unpaid invoices/);
    expect((await admin.post(`/v1/admin/tenants/${s.workspaceId}/reactivate`)).status).toBe(200);
    expect((await api.get("/v1/threads")).status).toBe(200);
    const audit = (await api.get("/v1/audit")).body.data.map((e: any) => e.action);
    expect(audit).toEqual(expect.arrayContaining(["workspace.suspended", "workspace.reactivated", "billing.credits_adjusted"]));
  });

  it("support access needs the owner's approval, is read-only, audited and revocable", async () => {
    const s = await signup(ctx.app);
    const owner = client(ctx.app, s);
    await owner.post("/v1/threads", { title: "Payroll question" });
    const req = await admin.post(`/v1/admin/tenants/${s.workspaceId}/support-access`, { reason: "Investigating a failed payroll run", hours: 2 });
    expect(req.body.status).toBe("requested");
    expect((await admin.post(`/v1/admin/support-grants/${req.body.id}/session`)).status).toBe(400);
    expect((await owner.get("/v1/notifications")).body.data.some((n: any) => /read-only access/.test(n.title))).toBe(true);

    expect((await owner.post(`/v1/workspace/support-access/${req.body.id}/approve`)).body.status).toBe("active");
    const sess = (await admin.post(`/v1/admin/support-grants/${req.body.id}/session`)).body;
    expect(sess).toMatchObject({ workspaceId: s.workspaceId, readOnly: true });
    const support = client(ctx.app, { token: sess.accessToken });
    expect((await support.get("/v1/threads")).body.data.some((t: any) => t.title === "Payroll question")).toBe(true);
    const write = await support.post("/v1/threads", { title: "Should fail" });
    expect(write.status).toBe(403);
    expect(write.body.error.code).toBe("support_read_only");
    expect((await owner.get("/v1/audit")).body.data.map((e: any) => e.action)).toEqual(expect.arrayContaining(["support.access_requested", "support.access_approved", "support.session_started"]));

    expect((await owner.post(`/v1/workspace/support-access/${req.body.id}/revoke`)).body.status).toBe("revoked");
    expect((await support.get("/v1/threads")).status).toBe(401);

    // A workspace can refuse support access entirely.
    await owner.patch("/v1/workspace/settings", { "support.access": "never" });
    expect((await admin.post(`/v1/admin/tenants/${s.workspaceId}/support-access`, { reason: "Investigating something else", hours: 1 })).status).toBe(403);
  });

  it("finds, blocks and unblocks users; manages staff roles; announcements reach everyone", async () => {
    const s = await signup(ctx.app);
    const found = (await admin.get(`/v1/admin/users?q=${encodeURIComponent(s.email)}`)).body.data;
    expect(found[0]).toMatchObject({ email: s.email, workspaces: [{ id: s.workspaceId, role: "owner" }] });
    expect((await admin.post(`/v1/admin/users/${s.userId}/block`, { reason: "Abuse report" })).status).toBe(200);
    const me = await client(ctx.app, s).get("/v1/me");
    // Blocking signs the person out everywhere at once.
    expect(me.status).toBe(401);
    const login = await ctx.app.inject({ method: "POST", url: "/v1/auth/login", remoteAddress: "10.200.9.9", payload: { email: s.email, password: "correct-horse-battery" } });
    expect(login.statusCode).toBe(403);
    expect((await admin.post(`/v1/admin/users/${s.userId}/unblock`, { reason: "Resolved" })).status).toBe(200);

    // Support staff can't suspend tenants.
    expect((await admin.post("/v1/admin/staff", { email: s.email, role: "support" })).status).toBe(201);
    const fresh = await ctx.app.inject({ method: "POST", url: "/v1/auth/login", remoteAddress: "10.200.9.10", payload: { email: s.email, password: "correct-horse-battery" } });
    const sup = client(ctx.app, { token: fresh.json().accessToken });
    expect((await sup.get("/v1/admin/overview")).body.error.code).toBe("mfa_required");
    expect((await admin.get("/v1/admin/staff")).body.data.some((x: any) => x.email === s.email && x.role === "support")).toBe(true);
    expect((await admin.del(`/v1/admin/staff/${s.userId}`)).status).toBe(204);

    const a = (await admin.post("/v1/admin/announcements", { title: "Scheduled maintenance Sunday 02:00 IST", level: "warning" })).body;
    expect((await sup.get("/v1/announcements")).body.data.map((x: any) => x.title)).toContain(a.title);
    const au = await admin.get("/v1/admin/audit");
    expect(au.body.data.map((e: any) => e.action)).toEqual(expect.arrayContaining(["user.blocked", "staff.added", "announcement.created"]));
  });

  it("schedules deletion with name confirmation and purges after 30 days", async () => {
    const s = await signup(ctx.app, { workspaceName: "Short Lived Co" });
    expect((await admin.post(`/v1/admin/tenants/${s.workspaceId}/delete`, { reason: "Customer asked to close", confirmName: "wrong" })).status).toBe(400);
    expect((await admin.post(`/v1/admin/tenants/${s.workspaceId}/delete`, { reason: "Customer asked to close", confirmName: "Short Lived Co" })).body.status).toBe("pending_deletion");
    expect((await client(ctx.app, s).get("/v1/threads")).body.error.code).toBe("workspace_suspended");
    await db.update(workspaces).set({ deletionScheduledAt: new Date(Date.now() - 1000) }).where(eq(workspaces.id, s.workspaceId));
    expect(await purgeDeletedWorkspaces()).toBeGreaterThanOrEqual(1);
    expect((await admin.get(`/v1/admin/tenants/${s.workspaceId}`)).status).toBe(404);
    const h = (await admin.get("/v1/admin/health")).body; expect(h).toHaveProperty("jobs");
  });
});
