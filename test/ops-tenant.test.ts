import { connectFixture } from "./provider-fixture.js";
import { and, eq } from "drizzle-orm";
import type { InjectOptions } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../src/db/client.js";
import { apiKeys, channelEndpoints, connections, customApis, mcpServers, memberships, policies, refreshTokens, runs, ssoConfigs, subscriptions, webhookDeliveries, webhooks, workers, workspaceExports, workspaces } from "../src/db/schema.js";
import { sha256 } from "../src/lib/crypto.js";
import { newId, randomString } from "../src/lib/ids.js";
import { client, setup, signup, verifyEmail, type Ctx, type Session } from "./helpers.js";

/** Tenant admin over the internal ops API: what the console's tenant pages change. */

const TOKEN = "test-ops-token-0123456789abcdef0123456789";
const ACTOR = { id: "stf_root", email: "aarav@anvita.ai", name: "Aarav", role: "superadmin" };
const actorHeader = Buffer.from(JSON.stringify(ACTOR)).toString("base64url");

let ctx: Ctx;
beforeAll(async () => {
  ctx = await setup();
});
afterAll(async () => ctx.app.close());

async function ops(method: InjectOptions["method"], url: string, payload?: unknown) {
  const res = await ctx.app.inject({ method, url: `/v1/internal/ops${url}`, payload: payload as InjectOptions["payload"], headers: { authorization: `Bearer ${TOKEN}`, "x-ops-actor": actorHeader } });
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
}
const why = { reason: "Customer asked on ticket #4521" };
const actions = async (s: Session) => (await client(ctx.app, s).get("/v1/audit")).body.data as { action: string; actor: string; target: string }[];
const notifications = async (s: Session) => (await client(ctx.app, s).get("/v1/notifications")).body.data as { title: string }[];
const remote = () => `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250) + 1}`;

/** Invite through the ops API and join with the link, as the invitee would. */
async function join(s: Session, role: "admin" | "builder" | "member" | "viewer" = "member") {
  const email = `m${randomString(8).toLowerCase()}@acme.in`;
  const inv = await ops("POST", `/tenants/${s.workspaceId}/members`, { name: "New Person", email, role, ...why });
  expect(inv.status, JSON.stringify(inv.body)).toBe(201);
  const token = inv.body.inviteLink.split("/invite/")[1];
  const ip = remote();
  const r = await ctx.app.inject({ method: "POST", url: "/v1/auth/accept-invite", remoteAddress: ip, payload: { token, name: "New Person", password: "correct-horse-battery" } });
  expect(r.statusCode, r.body).toBe(200);
  await verifyEmail(ctx.app, email, ip);
  const [m] = await db.select().from(memberships).where(and(eq(memberships.workspaceId, s.workspaceId), eq(memberships.email, email)));
  expect(m.status).toBe("active");
  return m;
}

describe("internal ops API: tenant admin", () => {
  it("invites members into the client's own roles, respects seat limits, and never invites an owner", async () => {
    const s = await signup(ctx.app);
    const r = await ops("POST", `/tenants/${s.workspaceId}/members`, { name: "Priya", email: "Priya@Acme.in", role: "builder", ...why });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ inviteLink: expect.stringMatching(/^http:\/\/web\.test\/invite\/inv_/), emailSent: false });
    const [m] = await db.select().from(memberships).where(eq(memberships.id, r.body.id));
    expect(m).toMatchObject({ email: "priya@acme.in", role: "builder", status: "invited", invitedBy: "aarav@anvita.ai" });
    expect((await ctx.app.inject({ method: "GET", url: `/v1/auth/invites/${r.body.inviteLink.split("/invite/")[1]}` })).statusCode).toBe(200);

    expect((await ops("POST", `/tenants/${s.workspaceId}/members`, { name: "Priya", email: "priya@acme.in", role: "member", ...why })).status).toBe(409);
    expect((await ops("POST", `/tenants/${s.workspaceId}/members`, { name: "Boss", email: "boss@acme.in", role: "owner", ...why })).status).toBe(400);
    expect((await ops("POST", `/tenants/${s.workspaceId}/members`, { name: "No reason", email: "nr@acme.in", role: "member" })).status).toBe(400);
    expect((await ops("POST", `/tenants/ws_nope/members`, { name: "X", email: "x@acme.in", role: "member", ...why })).status).toBe(404);

    // Starter allows 3 members (pending invites count): owner + Priya + one more, then full.
    expect((await ops("PATCH", `/tenants/${s.workspaceId}`, { plan: "starter", reason: "Downgrade for test" })).status).toBe(200);
    expect((await ops("POST", `/tenants/${s.workspaceId}/members`, { name: "Third", email: "third@acme.in", role: "viewer", ...why })).status).toBe(201);
    const full = await ops("POST", `/tenants/${s.workspaceId}/members`, { name: "Fourth", email: "fourth@acme.in", role: "viewer", ...why });
    expect(full.status).toBe(409);
    expect(full.body.error).toMatchObject({ code: "plan_limit", message: expect.stringMatching(/Starter plan includes 3 members/) });

    const trail = await actions(s);
    // Both Priya and Third were invited; pick Priya's entry rather than relying on row order.
    const invited = trail.find((e) => e.action === "member.invited" && e.target.includes("priya@acme.in"));
    expect(invited).toMatchObject({ actor: "Medha · Aarav", target: expect.stringContaining("priya@acme.in as builder · Customer asked") });
    expect((await notifications(s)).some((n) => n.title.startsWith("Medha support invited priya@acme.in"))).toBe(true);
  });

  it("changes roles, deactivates, reactivates, removes, resends invites and signs members out — never the owner", async () => {
    const s = await signup(ctx.app);
    const base = `/tenants/${s.workspaceId}/members`;
    const [owner] = await db.select().from(memberships).where(and(eq(memberships.workspaceId, s.workspaceId), eq(memberships.role, "owner")));
    const m = await join(s, "member");

    expect((await ops("PATCH", `${base}/${m.id}`, { role: "admin", ...why })).status).toBe(200);
    expect((await db.select().from(memberships).where(eq(memberships.id, m.id)))[0].role).toBe("admin");
    expect((await ops("PATCH", `${base}/${m.id}`, { role: "admin", ...why })).status).toBe(409);
    expect((await ops("PATCH", `${base}/${m.id}`, { role: "owner", ...why })).status).toBe(400);
    expect((await ops("PATCH", `${base}/${owner.id}`, { role: "viewer", ...why })).status).toBe(409);
    for (const action of ["deactivate", "remove"]) expect((await ops("POST", `${base}/${owner.id}/${action}`, why)).status).toBe(409);

    expect((await ops("POST", `${base}/${m.id}/deactivate`, why)).body.status).toBe("suspended");
    expect((await ops("POST", `${base}/${m.id}/deactivate`, why)).status).toBe(409);
    expect((await ops("POST", `${base}/${m.id}/reactivate`, why)).body.status).toBe("active");
    expect((await ops("POST", `${base}/${m.id}/reactivate`, why)).status).toBe(409);

    expect((await ops("POST", `${base}/${m.id}/sign-out`, why)).body.revoked).toBeGreaterThanOrEqual(1);
    const live = await db.select().from(refreshTokens).where(eq(refreshTokens.userId, m.userId!));
    expect(live.every((t) => t.revokedAt)).toBe(true);
    expect((await ops("POST", `${base}/${m.id}/resend-invite`, why)).status).toBe(409);

    const inv = await ops("POST", base, { name: "Later", email: "later@acme.in", role: "viewer", ...why });
    const oldToken = inv.body.inviteLink.split("/invite/")[1];
    expect((await ops("POST", `${base}/${inv.body.id}/sign-out`, why)).status).toBe(409);
    const again = await ops("POST", `${base}/${inv.body.id}/resend-invite`, why);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ inviteLink: expect.stringContaining("/invite/inv_"), emailSent: false });
    expect(again.body.inviteLink).not.toContain(oldToken);
    expect((await ctx.app.inject({ method: "GET", url: `/v1/auth/invites/${oldToken}` })).statusCode).toBe(400);
    expect((await ctx.app.inject({ method: "GET", url: `/v1/auth/invites/${again.body.inviteLink.split("/invite/")[1]}` })).statusCode).toBe(200);

    expect((await ops("POST", `${base}/${m.id}/remove`, why)).status).toBe(200);
    expect(await db.select().from(memberships).where(eq(memberships.id, m.id))).toEqual([]);
    expect((await ops("POST", `${base}/${m.id}/remove`, why)).status).toBe(404);

    expect((await actions(s)).map((e) => e.action)).toEqual(expect.arrayContaining(["member.role_changed", "member.deactivated", "member.reactivated", "member.signed_out", "member.invite_resent", "member.removed"]));
  });

  it("scopes every target to the client: another workspace's ids are 404s", async () => {
    const a = await signup(ctx.app);
    const b = await signup(ctx.app);
    const [bOwner] = await db.select().from(memberships).where(eq(memberships.workspaceId, b.workspaceId));
    const w = await client(ctx.app, b).post("/v1/workers", { from: "template", templateId: "tpl-report" });
    const [pol] = await db.select().from(policies).where(eq(policies.workspaceId, b.workspaceId));
    const key = await client(ctx.app, b).post("/v1/api-keys", { name: "B's key" });
    const t = `/tenants/${a.workspaceId}`;
    for (const [path, body] of [
      [`/members/${bOwner.id}/sign-out`, why],
      [`/workers/${w.body.id}/pause`, why],
      [`/policies/${pol.id}/disable`, why],
      [`/api-keys/${key.body.id}/revoke`, why],
      ["/transfer-ownership", { memberId: bOwner.id, ...why }],
    ] as const) expect((await ops("POST", `${t}${path}`, body)).status, path).toBe(404);
    expect((await ops("PATCH", `${t}/members/${bOwner.id}`, { role: "viewer", ...why })).status).toBe(404);
    expect((await db.select().from(policies).where(eq(policies.id, pol.id)))[0].enabled).toBe(true);
  });

  it("transfers ownership to an active member; the old owner becomes an admin", async () => {
    const s = await signup(ctx.app);
    const [owner] = await db.select().from(memberships).where(and(eq(memberships.workspaceId, s.workspaceId), eq(memberships.role, "owner")));
    const invited = await ops("POST", `/tenants/${s.workspaceId}/members`, { name: "Pending", email: "pending@acme.in", role: "admin", ...why });
    expect((await ops("POST", `/tenants/${s.workspaceId}/transfer-ownership`, { memberId: invited.body.id, ...why })).status).toBe(409);
    expect((await ops("POST", `/tenants/${s.workspaceId}/transfer-ownership`, { memberId: owner.id, ...why })).status).toBe(409);
    const m = await join(s, "builder");
    const r = await ops("POST", `/tenants/${s.workspaceId}/transfer-ownership`, { memberId: m.id, ...why });
    expect(r.status).toBe(200);
    const roles = Object.fromEntries((await db.select().from(memberships).where(eq(memberships.workspaceId, s.workspaceId))).map((x) => [x.id, x.role]));
    expect(roles[m.id]).toBe("owner");
    expect(roles[owner.id]).toBe("admin");
    expect((await actions(s)).find((e) => e.action === "workspace.ownership_transferred")?.target).toContain(`→ ${m.email}`);
  });

  it("pauses and resumes Workers and cancels only queued or running runs", async () => {
    const s = await signup(ctx.app);
    const api = client(ctx.app, s);
    const w = await api.post("/v1/workers", { from: "template", templateId: "tpl-report" });
    const t = `/tenants/${s.workspaceId}`;
    expect((await ops("POST", `${t}/workers/${w.body.id}/pause`, why)).status).toBe(409); // a draft
    await api.post(`/v1/workers/${w.body.id}/publish`, {});
    expect((await ops("POST", `${t}/workers/${w.body.id}/resume`, why)).status).toBe(409);
    expect((await ops("POST", `${t}/workers/${w.body.id}/pause`, why)).body.status).toBe("paused");
    expect((await db.select().from(workers).where(eq(workers.id, w.body.id)))[0].status).toBe("paused");
    expect((await ops("POST", `${t}/workers/${w.body.id}/resume`, why)).body.status).toBe("live");

    const queued = newId("run");
    const done = newId("run");
    await db.insert(runs).values([
      { id: queued, workspaceId: s.workspaceId, kind: "worker", workerId: w.body.id, status: "queued" },
      { id: done, workspaceId: s.workspaceId, kind: "worker", workerId: w.body.id, status: "succeeded" },
    ]);
    expect((await ops("POST", `${t}/runs/${done}/cancel`, why)).status).toBe(409);
    expect((await ops("POST", `${t}/runs/${queued}/cancel`, why)).status).toBe(200);
    expect((await db.select().from(runs).where(eq(runs.id, queued)))[0].status).toBe("cancelled");
    expect((await ops("POST", `${t}/runs/${queued}/cancel`, why)).status).toBe(409);
    expect((await ops("POST", `${t}/runs/run_missing/cancel`, why)).status).toBe(404);
    const trail = await actions(s);
    expect(trail.find((e) => e.action === "run.cancelled")?.actor).toBe("Medha · Aarav");
    expect(trail.map((e) => e.action)).toEqual(expect.arrayContaining(["worker.paused", "worker.resumed"]));
  });

  it("disconnects and forces re-auth of connections; turns MCP servers, custom APIs, channels, webhooks and policies on and off", async () => {
    const s = await signup(ctx.app);
    const t = `/tenants/${s.workspaceId}`;
    await connectFixture(s, "hubspot");
    await connectFixture(s, "slack");
    const [hub] = await db.select().from(connections).where(and(eq(connections.workspaceId, s.workspaceId), eq(connections.appId, "hubspot")));
    const [slack] = await db.select().from(connections).where(and(eq(connections.workspaceId, s.workspaceId), eq(connections.appId, "slack")));
    expect((await ops("POST", `${t}/connections/${hub.id}/force-reauth`, why)).body.status).toBe("expired");
    expect((await db.select().from(connections).where(eq(connections.id, hub.id)))[0].statusDetail).toMatch(/Reconnect required by Medha/);
    expect((await ops("POST", `${t}/connections/${hub.id}/force-reauth`, why)).status).toBe(409);
    expect((await ops("POST", `${t}/connections/${slack.id}/disconnect`, why)).status).toBe(200);
    expect(await db.select().from(connections).where(eq(connections.id, slack.id))).toEqual([]);

    const ids = {
      "mcp-servers": newId("mcp"),
      "custom-apis": newId("api"),
      channels: newId("che"),
      webhooks: newId("whk"),
    };
    await db.insert(mcpServers).values({ id: ids["mcp-servers"], workspaceId: s.workspaceId, name: "Internal tools", url: "https://mcp.acme.in" });
    await db.insert(customApis).values({ id: ids["custom-apis"], workspaceId: s.workspaceId, name: "ERP", slug: "erp", baseUrl: "https://erp.acme.in" });
    await db.insert(channelEndpoints).values({ id: ids.channels, workspaceId: s.workspaceId, kind: "widget", name: "Website", key: `wk_${randomString(16)}` });
    await db.insert(webhooks).values({ id: ids.webhooks, workspaceId: s.workspaceId, url: "https://hooks.acme.in/medha", events: ["*"], secret: "whsec_x" });
    const [pol] = await db.select().from(policies).where(eq(policies.workspaceId, s.workspaceId));
    const all = { ...ids, policies: pol.id };
    const state = async () => ({
      "mcp-servers": (await db.select().from(mcpServers).where(eq(mcpServers.id, all["mcp-servers"])))[0].enabled,
      "custom-apis": (await db.select().from(customApis).where(eq(customApis.id, all["custom-apis"])))[0].enabled,
      channels: (await db.select().from(channelEndpoints).where(eq(channelEndpoints.id, all.channels)))[0].enabled,
      webhooks: (await db.select().from(webhooks).where(eq(webhooks.id, all.webhooks)))[0].active,
      policies: (await db.select().from(policies).where(eq(policies.id, all.policies)))[0].enabled,
    });
    for (const [kind, id] of Object.entries(all)) {
      expect((await ops("POST", `${t}/${kind}/${id}/enable`, why)).status, kind).toBe(409);
      expect((await ops("POST", `${t}/${kind}/${id}/disable`, why)).body, kind).toMatchObject({ ok: true, enabled: false });
    }
    expect(Object.values(await state()).every((v) => v === false)).toBe(true);
    for (const [kind, id] of Object.entries(all)) expect((await ops("POST", `${t}/${kind}/${id}/enable`, why)).status, kind).toBe(200);
    expect(Object.values(await state()).every((v) => v === true)).toBe(true);
    expect((await ops("POST", `${t}/mcp-servers/mcp_missing/enable`, why)).status).toBe(404);

    expect((await actions(s)).map((e) => e.action)).toEqual(expect.arrayContaining(["connection.revoked", "connection.reauth_required", "mcp.server.disabled", "custom_api.enabled", "channel.disabled", "webhook.enabled", "policy.disabled"]));
  });

  it("revokes API keys and the SCIM token, stops enforcing SSO and removes a BYO model key", async () => {
    const s = await signup(ctx.app);
    const t = `/tenants/${s.workspaceId}`;
    const key = await client(ctx.app, s).post("/v1/api-keys", { name: "CI" });
    expect((await ops("POST", `${t}/api-keys/${key.body.id}/revoke`, why)).status).toBe(200);
    expect((await db.select().from(apiKeys).where(eq(apiKeys.id, key.body.id)))[0].revokedAt).not.toBeNull();
    expect((await ops("POST", `${t}/api-keys/${key.body.id}/revoke`, why)).status).toBe(409);
    const call = await ctx.app.inject({ method: "GET", url: "/v1/threads", headers: { authorization: `Bearer ${key.body.secret}` } });
    expect(call.statusCode).toBe(401);

    for (const p of ["/sso/unenforce", "/scim-token/revoke", "/model-key/remove"]) expect((await ops("POST", `${t}${p}`, why)).status, p).toBe(409);
    await db.insert(ssoConfigs).values({ workspaceId: s.workspaceId, enabled: true, enforced: true, domains: ["acme-sso.in"], entryPoint: "https://idp.acme.in/sso", scimTokenHash: sha256("scim_x"), scimTokenHint: "x" });
    await db.update(workspaces).set({ modelKeyEnc: "enc", modelKeyHint: "abcd", modelKeyAddedAt: new Date() }).where(eq(workspaces.id, s.workspaceId));
    for (const p of ["/sso/unenforce", "/scim-token/revoke", "/model-key/remove"]) expect((await ops("POST", `${t}${p}`, why)).status, p).toBe(200);
    const [sso] = await db.select().from(ssoConfigs).where(eq(ssoConfigs.workspaceId, s.workspaceId));
    expect(sso).toMatchObject({ enabled: true, enforced: false, scimTokenHash: null, scimTokenHint: null });
    expect((await db.select().from(workspaces).where(eq(workspaces.id, s.workspaceId)))[0]).toMatchObject({ modelKeyEnc: null, modelKeyHint: null });
    expect((await actions(s)).map((e) => e.action)).toEqual(expect.arrayContaining(["api_key.revoked", "sso.enforcement_removed", "scim.token_revoked", "models.key_removed"]));
  });

  it("cancels a subscription at period end and resumes it", async () => {
    const s = await signup(ctx.app);
    const t = `/tenants/${s.workspaceId}`;
    expect((await ops("POST", `${t}/subscription/cancel`, why)).status).toBe(409); // on a trial
    expect((await ops("PATCH", t, { plan: "growth", reason: "Signed order form" })).status).toBe(200);
    expect((await ops("POST", `${t}/subscription/resume`, why)).status).toBe(409);
    expect((await ops("POST", `${t}/subscription/cancel`, why)).body).toMatchObject({ ok: true, cancelAtPeriodEnd: true });
    const [sub] = await db.select().from(subscriptions).where(eq(subscriptions.workspaceId, s.workspaceId));
    expect(sub).toMatchObject({ plan: "growth", status: "active", cancelAtPeriodEnd: true, pendingPlan: "starter" });
    expect((await ops("POST", `${t}/subscription/cancel`, why)).status).toBe(409);
    expect((await ops("POST", `${t}/subscription/resume`, why)).body).toMatchObject({ ok: true, cancelAtPeriodEnd: false });
    expect((await db.select().from(subscriptions).where(eq(subscriptions.workspaceId, s.workspaceId)))[0]).toMatchObject({ cancelAtPeriodEnd: false, pendingPlan: null });
    const cancelled = (await actions(s)).find((e) => e.action === "billing.cancelled");
    expect(cancelled).toMatchObject({ actor: "Medha · Aarav", target: expect.stringContaining("Customer asked") });
  });

  it("queues a data export for the owner, lists it, and verifies the audit chain", async () => {
    const s = await signup(ctx.app);
    const t = `/tenants/${s.workspaceId}`;
    const e = await ops("POST", `${t}/exports`, why);
    expect(e.status).toBe(201);
    expect(e.body.id).toMatch(/^exp_/);
    const listed = (await ops("GET", `${t}/exports`)).body.data;
    expect(listed[0]).toMatchObject({ id: e.body.id, requestedBy: "Medha · Aarav", status: "queued", deliveredTo: s.email });
    expect(Date.parse(listed[0].requestedAt)).not.toBeNaN();
    await ctx.runner.drain();
    // Tests don't send email: the export is built ("ready") but not delivered.
    const [row] = await db.select().from(workspaceExports).where(eq(workspaceExports.id, e.body.id));
    expect(row.status).toBe("ready");
    expect(row.bytes).toBeGreaterThan(100);
    expect((await ops("GET", `${t}/exports`)).body.data[0].status).toBe("ready");
    expect((await ops("POST", `${t}/exports`, {})).status).toBe(400);
    expect((await ops("GET", "/tenants/ws_nope/exports")).status).toBe(404);

    const v = await ops("GET", `${t}/audit/verify`);
    expect(v.body).toMatchObject({ ok: true, checked: expect.any(Number) });
    expect(v.body.checked).toBeGreaterThan(0);
    expect((await ops("GET", "/tenants/ws_nope/audit/verify")).status).toBe(404);
  });

  it("updates name, industry, domains and packs like the client's own settings", async () => {
    const s = await signup(ctx.app);
    const t = `/tenants/${s.workspaceId}`;
    expect((await ops("PATCH", t, { name: "Kesar Foods" })).status).toBe(400); // needs a reason
    expect((await ops("PATCH", t, { domains: ["not a domain"], reason: "Fix" })).status).toBe(400);
    expect((await ops("PATCH", t, { packs: ["no-such-pack"], reason: "Fix" })).status).toBe(400);
    const r = await ops("PATCH", t, { name: "Kesar Foods", industry: "FMCG", domains: ["kesarfoods.in", "kesar.in"], packs: ["finance"], reason: "Rebrand" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.packs).toEqual({ installed: ["finance"], removed: [] });
    const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, s.workspaceId));
    expect(ws).toMatchObject({ name: "Kesar Foods", industry: "FMCG", domains: ["kesarfoods.in", "kesar.in"], installedPacks: ["finance"] });
    expect((await ops("PATCH", t, { packs: [], reason: "Not needed" })).body.packs).toEqual({ installed: [], removed: ["finance"] });
    const trail = await actions(s);
    expect(trail.find((e) => e.action === "workspace.updated")?.target).toContain("name → Kesar Foods");
    expect(trail.map((e) => e.action)).toEqual(expect.arrayContaining(["pack.installed", "pack.uninstalled"]));

    await ops("POST", `${t}/schedule-deletion`, { reason: "Closing" });
    expect((await ops("PATCH", t, { name: "Too late", reason: "Rename" })).status).toBe(409);
    expect((await ops("POST", `${t}/members`, { name: "X", email: "x@acme.in", role: "member", ...why })).status).toBe(409);
    expect((await ops("POST", `${t}/exports`, why)).status).toBe(201);
  });
  it("restores a Worker version, retries only failed webhook deliveries, and refuses reindexing without vectors", async () => {
    const s = await signup(ctx.app);
    const api = client(ctx.app, s);
    const t = `/tenants/${s.workspaceId}`;
    const w = await api.post("/v1/workers", { from: "template", templateId: "tpl-report" });
    await api.post(`/v1/workers/${w.body.id}/publish`, {});
    await api.patch(`/v1/workers/${w.body.id}`, { nodes: [...w.body.nodes, { id: "extra", kind: "end", title: "Extra", x: 0, y: 0 }] });
    expect((await ops("POST", `${t}/workers/${w.body.id}/restore-version`, { version: 9, ...why })).status).toBe(404);
    expect((await ops("POST", `${t}/workers/${w.body.id}/restore-version`, { version: 1 })).status).toBe(400); // needs a reason
    const r = await ops("POST", `${t}/workers/${w.body.id}/restore-version`, { version: 1, ...why });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await db.select().from(workers).where(eq(workers.id, w.body.id)))[0].nodes).toHaveLength(w.body.nodes.length);

    const hook = newId("wh");
    await db.insert(webhooks).values({ id: hook, workspaceId: s.workspaceId, url: "https://hooks.acme.in/retry", events: ["*"], secret: "whsec_x" });
    const failed = newId("whd");
    const ok = newId("whd");
    await db.insert(webhookDeliveries).values([
      { id: failed, webhookId: hook, workspaceId: s.workspaceId, event: "run.failed", payload: {}, status: "failed", attempts: 8, responseCode: 500, lastError: "HTTP 500" },
      { id: ok, webhookId: hook, workspaceId: s.workspaceId, event: "run.completed", payload: {}, status: "delivered", attempts: 1, responseCode: 200 },
    ]);
    expect((await ops("POST", `${t}/webhook-deliveries/${ok}/retry`, why)).status).toBe(409);
    await db.update(webhooks).set({ active: false }).where(eq(webhooks.id, hook));
    expect((await ops("POST", `${t}/webhook-deliveries/${failed}/retry`, why)).status).toBe(409);
    await db.update(webhooks).set({ active: true }).where(eq(webhooks.id, hook));
    const retry = await ops("POST", `${t}/webhook-deliveries/${failed}/retry`, why);
    expect(retry.status, JSON.stringify(retry.body)).toBe(200);
    expect((await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, failed)))[0]).toMatchObject({ status: "pending", lastError: null });

    const other = await signup(ctx.app);
    expect((await ops("POST", `/tenants/${other.workspaceId}/webhook-deliveries/${failed}/retry`, why)).status).toBe(404);
    expect((await ops("POST", `/tenants/${other.workspaceId}/workers/${w.body.id}/restore-version`, { version: 1, ...why })).status).toBe(404);

    // Test databases run without embedding keys, so semantic search is off and reindexing is refused.
    expect((await ops("POST", `${t}/knowledge/reindex`, why)).status).toBe(409);
    const trail = await actions(s);
    expect(trail.find((e) => e.action === "worker.restored")).toMatchObject({ actor: "Medha · Aarav" });
    expect(trail.map((e) => e.action)).toContain("webhook.retried");
  });
});
