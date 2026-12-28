import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { memberships, users } from "../src/db/schema.js";
import { randomString } from "../src/lib/ids.js";
import { createResetToken } from "../src/services/password-reset.js";
import { createVerificationToken } from "../src/services/email-verification.js";
import { issueTokens } from "../src/services/sessions.js";
import { client, setup, type Ctx } from "./helpers.js";

let ctx: Ctx;
beforeAll(async () => (ctx = await setup()));
afterAll(async () => ctx.app.close());

const ip = () => `10.55.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250) + 1}`;
const post = (url: string, payload: unknown) => ctx.app.inject({ method: "POST", url, payload: payload as object, remoteAddress: ip() });
const userByEmail = async (email: string) => (await db.select().from(users).where(eq(users.email, email)))[0];

describe("email verification", () => {
  it("doesn't sign anyone in until the emailed link is clicked, then signs them in once", async () => {
    const email = `v${randomString(8)}@kesar.in`;
    const res = await post("/v1/auth/signup", { name: "Priya Sharma", email, password: "correct-horse-battery", workspaceName: "Kesar Foods" });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body).toMatchObject({ verificationRequired: true, email: expect.stringMatching(/^v.+@kesar\.in$/), expiresInHours: 48 });
    expect(body.accessToken).toBeUndefined();
    expect(body.email).not.toBe(email);

    // Wrong password: the usual 401, so the endpoint doesn't reveal that an unconfirmed account exists.
    expect((await post("/v1/auth/login", { email, password: "nope-nope-nope" })).statusCode).toBe(401);
    const blocked = await post("/v1/auth/login", { email, password: "correct-horse-battery" });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().error).toMatchObject({ code: "email_not_verified", details: { verificationRequired: true } });
    expect(blocked.json().accessToken).toBeUndefined();

    // Signing up again with the same address is refused with a hint, not a second account.
    const dup = await post("/v1/auth/signup", { name: "Someone Else", email, password: "another-long-password", workspaceName: "W" });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.code).toBe("email_not_verified");

    // No session can be minted for the account by any path while it's unconfirmed.
    const u = await userByEmail(email);
    expect(u.emailVerifiedAt).toBeNull();
    await expect(issueTokens(u.id)).rejects.toMatchObject({ code: "email_not_verified" });

    const token = await createVerificationToken(u);
    const ok = await post("/v1/auth/email/verify", { token });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ verified: true, signedIn: true, redirect: "/home", user: { email } });
    const me = await client(ctx.app, { token: ok.json().accessToken }).get("/v1/me");
    expect(me.body.workspaces).toEqual([expect.objectContaining({ name: "Kesar Foods", role: "owner" })]);
    expect((await userByEmail(email)).emailVerifiedAt).toBeInstanceOf(Date);

    // The link works once.
    const again = await post("/v1/auth/email/verify", { token });
    expect(again.statusCode).toBe(400);
    expect(again.json().error.code).toBe("verification_invalid");
    expect((await post("/v1/auth/email/verify", { token: "x".repeat(40) })).statusCode).toBe(400);

    expect((await post("/v1/auth/login", { email, password: "correct-horse-battery" })).statusCode).toBe(200);
  });

  it("answers resend requests the same way whether or not the address has an account", async () => {
    const email = `r${randomString(8)}@kesar.in`;
    await post("/v1/auth/signup", { name: "Ravi", email, password: "correct-horse-battery", workspaceName: "R" });
    const known = await post("/v1/auth/email/resend", { email });
    const unknown = await post("/v1/auth/email/resend", { email: `nobody${randomString(6)}@kesar.in` });
    expect(known.statusCode).toBe(202);
    expect(unknown.statusCode).toBe(202);
    expect(known.json()).toEqual(unknown.json());
  });

  it("treats a password reset as proof of the address", async () => {
    const email = `p${randomString(8)}@kesar.in`;
    await post("/v1/auth/signup", { name: "Asha", email, password: "correct-horse-battery", workspaceName: "Asha Co" });
    const u = await userByEmail(email);
    expect((await post("/v1/auth/password/reset", { token: await createResetToken(u), password: "a-brand-new-password" })).statusCode).toBe(204);
    expect((await userByEmail(email)).emailVerifiedAt).toBeInstanceOf(Date);
    expect((await post("/v1/auth/login", { email, password: "a-brand-new-password" })).statusCode).toBe(200);
  });

  it("stops working when the address changes", async () => {
    const email = `c${randomString(8)}@kesar.in`;
    await post("/v1/auth/signup", { name: "Chirag", email, password: "correct-horse-battery", workspaceName: "C" });
    const u = await userByEmail(email);
    const token = await createVerificationToken(u);
    await db.update(users).set({ email: `changed-${email}` }).where(eq(users.id, u.id));
    expect((await post("/v1/auth/email/verify", { token })).statusCode).toBe(400);
  });

  it("activates an accepted invite only once the address is confirmed", async () => {
    const ownerEmail = `o${randomString(8)}@kesar.in`;
    await post("/v1/auth/signup", { name: "Owner", email: ownerEmail, password: "correct-horse-battery", workspaceName: "Owner Co" });
    const owner = (await post("/v1/auth/email/verify", { token: await createVerificationToken(await userByEmail(ownerEmail)) })).json();
    const api = client(ctx.app, { token: owner.accessToken, workspaceId: owner.workspaceId });
    const invitee = `i${randomString(8)}@kesar.in`;
    const inv = await api.post("/v1/members", { name: "Invitee", email: invitee, role: "member" });
    const join = await post("/v1/auth/accept-invite", { token: inv.body.inviteLink.split("/invite/")[1], password: "invitee-password-1" });
    expect(join.json()).toMatchObject({ verificationRequired: true });
    const [m] = await db.select().from(memberships).where(eq(memberships.email, invitee));
    expect(m.status).toBe("invited");
    const done = (await post("/v1/auth/email/verify", { token: await createVerificationToken(await userByEmail(invitee)) })).json();
    expect(done).toMatchObject({ workspaceId: owner.workspaceId, redirect: "/home" });
    const [after] = await db.select().from(memberships).where(eq(memberships.email, invitee));
    expect(after.status).toBe("active");
  });
});
