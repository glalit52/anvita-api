import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { SignJWT } from "jose";
import { db } from "../src/db/client.js";
import { users } from "../src/db/schema.js";
import { config } from "../src/config.js";
import { createResetToken } from "../src/services/password-reset.js";
import { setup, signup, type Ctx } from "./helpers.js";

let ctx: Ctx;
beforeAll(async () => (ctx = await setup()));
afterAll(async () => ctx.app.close());

const ip = () => `10.77.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250) + 1}`;
const post = (url: string, payload: unknown) => ctx.app.inject({ method: "POST", url, payload: payload as object, remoteAddress: ip() });
async function tokenFor(userId: string) {
  const [u] = await db.select().from(users).where(eq(users.id, userId));
  return createResetToken(u);
}

describe("password reset", () => {
  it("answers the same for known and unknown emails", async () => {
    const s = await signup(ctx.app);
    const known = await post("/v1/auth/password/forgot", { email: s.email });
    const unknown = await post("/v1/auth/password/forgot", { email: "nobody-here@acme.in" });
    expect(known.statusCode).toBe(202);
    expect(unknown.statusCode).toBe(202);
    expect(known.json()).toEqual(unknown.json());
    expect(known.json()).toMatchObject({ ok: true, expiresInMinutes: 30 });
  });

  it("resets the password once, signs out every session, and keeps 2FA-free sign-in working", async () => {
    const s = await signup(ctx.app);
    const token = await tokenFor(s.userId);

    const check = await post("/v1/auth/password/reset/check", { token });
    expect(check.statusCode).toBe(200);
    expect(check.json().email).toMatch(/^u.•+@acme\.in$/);

    const weak = await post("/v1/auth/password/reset", { token, password: "short" });
    expect(weak.statusCode).toBe(400);

    const ok = await post("/v1/auth/password/reset", { token, password: "brand-new-password-42" });
    expect(ok.statusCode).toBe(204);

    // Old refresh token no longer works; old password no longer works; new one does.
    const refresh = await post("/v1/auth/refresh", { refreshToken: s.refreshToken });
    expect(refresh.statusCode).toBe(401);
    const oldPw = await post("/v1/auth/login", { email: s.email, password: "correct-horse-battery" });
    expect(oldPw.statusCode).toBe(401);
    const newPw = await post("/v1/auth/login", { email: s.email, password: "brand-new-password-42" });
    expect(newPw.statusCode).toBe(200);

    // The same link can't be used twice.
    const again = await post("/v1/auth/password/reset", { token, password: "yet-another-password-1" });
    expect(again.statusCode).toBe(400);
    expect((await post("/v1/auth/password/reset/check", { token })).statusCode).toBe(400);
  });

  it("rejects expired, tampered and wrong-purpose tokens", async () => {
    const s = await signup(ctx.app);
    const good = await tokenFor(s.userId);
    const tampered = good.slice(0, -4) + (good.endsWith("AAAA") ? "BBBB" : "AAAA");
    expect((await post("/v1/auth/password/reset", { token: tampered, password: "brand-new-password-42" })).statusCode).toBe(400);

    const key = new TextEncoder().encode(`${config.JWT_SECRET}:password-reset`);
    const expired = await new SignJWT({ typ: "pwreset", fp: "x" }).setProtectedHeader({ alg: "HS256" }).setSubject(s.userId).setIssuedAt(Math.floor(Date.now() / 1000) - 3600).setExpirationTime(Math.floor(Date.now() / 1000) - 60).sign(key);
    expect((await post("/v1/auth/password/reset", { token: expired, password: "brand-new-password-42" })).statusCode).toBe(400);

    // An access token (different key and purpose) is not a reset token.
    expect((await post("/v1/auth/password/reset", { token: s.token, password: "brand-new-password-42" })).statusCode).toBe(400);

    // A password change by any route invalidates outstanding links.
    await ctx.app.inject({ method: "POST", url: "/v1/me/password", headers: { authorization: `Bearer ${s.token}` }, payload: { currentPassword: "correct-horse-battery", newPassword: "changed-in-settings-1" } });
    expect((await post("/v1/auth/password/reset", { token: good, password: "brand-new-password-42" })).statusCode).toBe(400);
  });

  it("refuses blocked accounts", async () => {
    const s = await signup(ctx.app);
    const token = await tokenFor(s.userId);
    await db.update(users).set({ blockedAt: new Date() }).where(eq(users.id, s.userId));
    expect((await post("/v1/auth/password/reset/check", { token })).statusCode).toBe(400);
  });
});
