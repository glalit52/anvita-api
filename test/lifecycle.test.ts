import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { connections, memberships, subscriptions, users, workspaces } from "../src/db/schema.js";
import { newId, randomString } from "../src/lib/ids.js";
import { purgeDeletedWorkspaces, forgetWorkspaceStatus } from "../src/services/platform.js";
import { client, setup, signup, type Ctx, type Session, verifyEmail } from "./helpers.js";

let ctx: Ctx;
beforeAll(async () => (ctx = await setup()));
afterAll(async () => ctx.app.close());

const ip = () => `10.88.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250) + 1}`;

/** Invite someone to the owner's workspace and accept as a new account. */
async function join(owner: Session, role: "owner" | "admin" | "member" = "member"): Promise<Session> {
  const email = `m${randomString(8)}@acme.in`;
  const inv = await client(ctx.app, owner).post("/v1/members", { name: "Second Person", email, role });
  expect(inv.status).toBe(201);
  const token = inv.body.inviteLink.split("/invite/")[1];
  const res = await ctx.app.inject({ method: "POST", url: "/v1/auth/accept-invite", remoteAddress: ip(), payload: { token, password: "second-password-12" } });
  expect(res.statusCode).toBe(200);
  const b = await verifyEmail(ctx.app, email);
  return { token: b.accessToken, refreshToken: b.refreshToken, workspaceId: owner.workspaceId, userId: b.user.id, email };
}

describe("workspace export", () => {
  it("downloads the workspace's data without secrets, for admins only", async () => {
    const owner = await signup(ctx.app);
    const member = await join(owner);
    await db.update(workspaces).set({ settings: { "custom.apiKey": "sk-should-not-leak", "models.routing": "quality" } }).where(eq(workspaces.id, owner.workspaceId));

    const res = await ctx.app.inject({ method: "GET", url: "/v1/workspace/export", headers: { authorization: `Bearer ${owner.token}`, "x-workspace-id": owner.workspaceId } });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-disposition"]).toMatch(/attachment; filename="medha-.+\.json"/);
    const body = res.body;
    const data = JSON.parse(body);
    expect(data.format).toBe("medha.workspace-export");
    expect(data.workspace.id).toBe(owner.workspaceId);
    expect(data.members.map((m: { email: string }) => m.email).sort()).toEqual([owner.email, member.email].sort());
    expect(data.workspace.settings["models.routing"]).toBe("quality");
    for (const leak of ["sk-should-not-leak", "passwordHash", "password_hash", "credentialsEnc", "inviteTokenHash", "webhookSecret", "modelKeyEnc", "keyHash", "refreshToken"]) expect(body).not.toContain(leak);

    expect((await client(ctx.app, member).get("/v1/workspace/export")).status).toBe(403);
    const auditLog = await client(ctx.app, owner).get("/v1/audit?limit=20");
    expect(JSON.stringify(auditLog.body)).toContain("workspace.exported");
  });
});

describe("leaving a workspace", () => {
  it("lets members leave, keeps the last owner, and removes their personal connections", async () => {
    const owner = await signup(ctx.app);
    expect((await client(ctx.app, owner).post("/v1/workspace/leave")).status).toBe(400); // only member

    const member = await join(owner);
    await db.insert(connections).values({ id: newId("con"), workspaceId: owner.workspaceId, appId: "gmail", scope: "user", ownerUserId: member.userId, connectedByName: "Second Person", mode: "live" });
    expect((await client(ctx.app, owner).post("/v1/workspace/leave")).status).toBe(400); // last owner

    expect((await client(ctx.app, member).post("/v1/workspace/leave")).status).toBe(204);
    const left = await db.select().from(memberships).where(eq(memberships.userId, member.userId));
    expect(left).toHaveLength(0);
    const conns = await db.select().from(connections).where(eq(connections.ownerUserId, member.userId));
    expect(conns).toHaveLength(0);
    expect((await client(ctx.app, member).get("/v1/workspace")).status).toBe(403);
  });
});

describe("deleting a workspace", () => {
  it("needs an owner and the exact name, turns read-only, can be cancelled, and is purged after the grace period", async () => {
    const owner = await signup(ctx.app, { workspaceName: "Doomed Co" });
    const admin = await join(owner, "admin");
    const o = client(ctx.app, owner);

    expect((await client(ctx.app, admin).post("/v1/workspace/deletion", { confirmName: "Doomed Co" })).status).toBe(403);
    expect((await o.post("/v1/workspace/deletion", { confirmName: "doomed" })).status).toBe(400);

    const sched = await o.post("/v1/workspace/deletion", { confirmName: "Doomed Co" });
    expect(sched.status).toBe(200);
    expect(sched.body.graceDays).toBe(7);
    expect(new Date(sched.body.deletionScheduledAt).getTime()).toBeGreaterThan(Date.now() + 6 * 86400_000);

    // Read-only: reads and the export work, changes don't.
    const ws = await o.get("/v1/workspace");
    expect(ws.status).toBe(200);
    expect(ws.body.lifecycle).toMatchObject({ status: "pending_deletion", deletionCancellable: true });
    const blocked = await o.patch("/v1/workspace", { name: "Renamed" });
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe("workspace_pending_deletion");
    expect((await o.get("/v1/workspace/export")).status).toBe(200);
    expect((await o.post("/v1/workspace/deletion", { confirmName: "Doomed Co" })).status).toBe(403);

    // Admins can't cancel; owners can.
    expect((await client(ctx.app, admin).del("/v1/workspace/deletion")).status).toBe(403);
    expect((await o.del("/v1/workspace/deletion")).status).toBe(200);
    expect((await o.get("/v1/workspace")).body.lifecycle).toMatchObject({ status: "active", deletionScheduledAt: null });
    expect((await o.patch("/v1/workspace", { name: "Doomed Co" })).status).toBe(200);
    // The trial survives a cancelled deletion (only paid provider plans are cancelled).
    const [sub] = await db.select().from(subscriptions).where(eq(subscriptions.workspaceId, owner.workspaceId));
    expect(sub).toMatchObject({ status: "trialing", cancelAtPeriodEnd: false });

    // Schedule again and let the grace period pass.
    expect((await o.post("/v1/workspace/deletion", { confirmName: "Doomed Co" })).status).toBe(200);
    await db.update(workspaces).set({ deletionScheduledAt: new Date(Date.now() - 1000) }).where(eq(workspaces.id, owner.workspaceId));
    await purgeDeletedWorkspaces();
    expect(await db.select().from(workspaces).where(eq(workspaces.id, owner.workspaceId))).toHaveLength(0);
  });

  it("keeps staff-scheduled deletions fully blocked and not cancellable by the owner", async () => {
    const owner = await signup(ctx.app);
    await db.update(workspaces).set({ status: "pending_deletion", statusReason: "Abuse report", deletionScheduledAt: new Date(Date.now() + 30 * 86400_000) }).where(eq(workspaces.id, owner.workspaceId));
    forgetWorkspaceStatus(owner.workspaceId);
    const o = client(ctx.app, owner);
    expect((await o.get("/v1/workspace")).status).toBe(403);
    expect((await o.del("/v1/workspace/deletion")).status).toBe(403);
  });
});

describe("deleting an account", () => {
  it("checks the password, refuses while the only owner of a shared workspace, then deletes the user", async () => {
    const owner = await signup(ctx.app);
    const member = await join(owner);
    const me = client(ctx.app, { token: owner.token });

    const wrong = await me.post("/v1/me/delete", { password: "not-my-password" });
    expect(wrong.status).toBe(400);

    const blocked = await me.post("/v1/me/delete", { password: "correct-horse-battery" });
    expect(blocked.status).toBe(400);
    expect(JSON.stringify(blocked.body)).toMatch(/only owner/);

    // The member deletes their account: they leave, the workspace stays.
    const gone = await client(ctx.app, { token: member.token }).post("/v1/me/delete", { password: "second-password-12" });
    expect(gone.status).toBe(200);
    expect(gone.body).toMatchObject({ deleted: true, workspacesScheduledForDeletion: [], workspacesLeft: 1 });
    expect(await db.select().from(users).where(eq(users.id, member.userId))).toHaveLength(0);
    expect((await client(ctx.app, member).get("/v1/workspace")).status).toBe(401);
    const login = await ctx.app.inject({ method: "POST", url: "/v1/auth/login", remoteAddress: ip(), payload: { email: member.email, password: "second-password-12" } });
    expect(login.statusCode).toBe(401);

    // Now the owner is the only member: their workspace is scheduled for deletion with the account.
    const done = await me.post("/v1/me/delete", { password: "correct-horse-battery" });
    expect(done.status).toBe(200);
    expect(done.body.workspacesScheduledForDeletion).toHaveLength(1);
    const [w] = await db.select().from(workspaces).where(eq(workspaces.id, owner.workspaceId));
    expect(w.status).toBe("pending_deletion");
    expect((await ctx.app.inject({ method: "POST", url: "/v1/auth/refresh", remoteAddress: ip(), payload: { refreshToken: owner.refreshToken } })).statusCode).toBe(401);
  });

  it("asks people without a password to type their email", async () => {
    const s = await signup(ctx.app);
    await db.update(users).set({ passwordHash: null }).where(eq(users.id, s.userId));
    const me = client(ctx.app, { token: s.token });
    expect((await me.post("/v1/me/delete", { confirmEmail: "someone-else@acme.in" })).status).toBe(400);
    expect((await me.post("/v1/me/delete", { confirmEmail: s.email.toUpperCase() })).status).toBe(200);
  });
});
