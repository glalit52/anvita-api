import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { users } from "../src/db/schema.js";
import { totpCode } from "../src/services/security.js";
import { createMfaChallenge, matchTotp, normaliseRecoveryCode } from "../src/services/mfa.js";
import { sha256 } from "../src/lib/crypto.js";
import { client, setup, signup, type Ctx } from "./helpers.js";

let ctx: Ctx;
beforeAll(async () => (ctx = await setup()));
afterAll(async () => ctx.app.close());

const step = (offset = 0) => Date.now() + offset * 30_000;
// Each call from its own address, so the suite stays under the sign-in rate limit.
const ip = () => `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250) + 1}`;
const mfa = (mfaToken: string, code: string) => ctx.app.inject({ method: "POST", url: "/v1/auth/mfa", remoteAddress: ip(), payload: { mfaToken, code } });
const login = (email: string) => ctx.app.inject({ method: "POST", url: "/v1/auth/login", remoteAddress: ip(), payload: { email, password: "correct-horse-battery" } });

/** Turns two-step on for a fresh account; returns the secret, codes and an upgraded client. */
async function enrolled() {
  const s = await signup(ctx.app);
  const api = client(ctx.app, s);
  const setupRes = (await api.post("/v1/me/mfa/setup")).body;
  const on = (await api.post("/v1/me/mfa/enable", { code: totpCode(setupRes.secret) })).body;
  return { s, secret: setupRes.secret as string, codes: on.recoveryCodes as string[], api: client(ctx.app, { token: on.accessToken }), refreshToken: on.refreshToken as string };
}

describe("two-step primitives", () => {
  it("matches the current step and one either side, and normalises recovery codes", () => {
    const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    const at = 1_800_000_000_000;
    const now = Math.floor(at / 30_000);
    expect(matchTotp(secret, totpCode(secret, at), at)).toBe(now);
    expect(matchTotp(secret, totpCode(secret, at - 30_000), at)).toBe(now - 1);
    expect(matchTotp(secret, totpCode(secret, at + 30_000), at)).toBe(now + 1);
    expect(matchTotp(secret, totpCode(secret, at + 90_000), at)).toBeNull();
    expect(matchTotp(secret, "12345", at)).toBeNull();
    expect(normaliseRecoveryCode(" AbCdE-fGhJk ")).toBe("abcdefghjk");
  });
});

describe("two-step verification", () => {
  it("is available without a password, shows status, and issues 10 readable recovery codes", async () => {
    const { s, api, codes } = await enrolled();
    expect(codes).toHaveLength(10);
    for (const c of codes) expect(c).toMatch(/^[a-hjkmnp-z2-9]{5}-[a-hjkmnp-z2-9]{5}$/);
    const sec = (await api.get("/v1/me")).body.security;
    expect(sec).toMatchObject({ mfaEnabled: true, recoveryCodes: { total: 10, remaining: 10 } });
    expect(sec.mfaEnrolledAt).toBeTruthy();
    // Setting up again while it's on is refused: moving phones has its own, verified flow.
    expect((await api.post("/v1/me/mfa/setup")).status).toBe(409);

    // An account with no password (Google / Microsoft only) can set it up too.
    const sso = await signup(ctx.app);
    await db.update(users).set({ passwordHash: null }).where(eq(users.email, sso.email));
    const ssoApi = client(ctx.app, sso);
    const st = (await ssoApi.post("/v1/me/mfa/setup")).body;
    expect(st.otpauthUrl).toMatch(/^otpauth:\/\/totp\/Medha%3A.*issuer=Medha/);
    expect((await ssoApi.post("/v1/me/mfa/enable", { code: totpCode(st.secret) })).status).toBe(200);
    void s;
  });

  it("accepts each authenticator code once (no replay)", async () => {
    const { s, secret } = await enrolled();
    // The code used to turn it on can't be used again to sign in.
    const used = totpCode(secret);
    const first = (await login(s.email)).json();
    expect((await mfa(first.mfaToken, used)).statusCode).toBe(401);
    // The next code works once, then is refused.
    const next = totpCode(secret, step(1));
    const ok = await mfa(first.mfaToken, next);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().accessToken).toBeTruthy();
    const again = (await login(s.email)).json();
    expect((await mfa(again.mfaToken, next)).statusCode).toBe(401);
  });

  it("signs in with a recovery code once, reports what's left, and regenerates codes", async () => {
    const { s, secret, codes, api } = await enrolled();
    const c = (await login(s.email)).json();
    const r = (await mfa(c.mfaToken, codes[0].toUpperCase().replace("-", " "))).json();
    expect(r).toMatchObject({ recoveryCodeUsed: true, recoveryCodesRemaining: 9 });
    expect((await api.get("/v1/me")).body.security.recoveryCodes.remaining).toBe(9);

    // New codes need an authenticator code (not a recovery code); the old set stops working.
    expect((await api.post("/v1/me/mfa/recovery-codes", { code: "000000" })).status).toBe(400);
    const fresh = (await api.post("/v1/me/mfa/recovery-codes", { code: totpCode(secret, step(1)) })).body;
    expect(fresh.recoveryCodes).toHaveLength(10);
    const again = (await login(s.email)).json();
    expect((await mfa(again.mfaToken, codes[1])).statusCode).toBe(401);
    expect((await mfa(again.mfaToken, fresh.recoveryCodes[0])).statusCode).toBe(200);
  });

  it("keeps recovery codes issued before this release working", async () => {
    const { s } = await enrolled();
    const legacy = "a1b2c-3d4e5";
    await db.update(users).set({ recoveryCodes: [sha256(legacy)] }).where(eq(users.email, s.email));
    const c = (await login(s.email)).json();
    expect((await mfa(c.mfaToken, legacy)).json()).toMatchObject({ recoveryCodeUsed: true, recoveryCodesRemaining: 0 });
  });

  it("moves to a new phone: the old app stops working, codes are replaced, other devices sign out", async () => {
    const { s, secret, codes, api, refreshToken } = await enrolled();
    expect((await api.post("/v1/me/mfa/change", { code: "000000" })).status).toBe(400);
    // A lost phone: a recovery code starts the move.
    const started = (await api.post("/v1/me/mfa/change", { code: codes[0] })).body;
    expect(started.secret).not.toBe(secret);
    // The old app's code doesn't confirm the new one.
    expect((await api.post("/v1/me/mfa/change/confirm", { code: totpCode(secret, step(1)) })).status).toBe(400);
    const done = (await api.post("/v1/me/mfa/change/confirm", { code: totpCode(started.secret) })).body;
    expect(done.recoveryCodes).toHaveLength(10);
    expect(done.accessToken).toBeTruthy();
    // The session it was done from stays signed in (new tokens); the old refresh token is dead.
    expect((await client(ctx.app, { token: done.accessToken }).get("/v1/threads")).status).toBe(200);
    expect((await ctx.app.inject({ method: "POST", url: "/v1/auth/refresh", payload: { refreshToken } })).statusCode).toBe(401);
    const c = (await login(s.email)).json();
    expect((await mfa(c.mfaToken, totpCode(secret, step(-1)))).statusCode).toBe(401);
    expect((await mfa(c.mfaToken, totpCode(started.secret, step(1)))).statusCode).toBe(200);
  });

  it("turns off with a code, but not while a workspace requires it", async () => {
    const { s, secret, api } = await enrolled();
    expect((await api.patch("/v1/workspace/settings", { "security.mfa": true })).status).toBe(200);
    const refused = await api.post("/v1/me/mfa/disable", { code: totpCode(secret, step(1)) });
    expect(refused.status).toBe(400);
    expect(refused.body.error.message).toMatch(/requires two-step verification/);
    expect((await api.patch("/v1/workspace/settings", { "security.mfa": false })).status).toBe(200);
    expect((await api.post("/v1/me/mfa/disable", { code: "000000" })).status).toBe(400);
    expect((await api.post("/v1/me/mfa/disable", { code: totpCode(secret, step(1)) })).status).toBe(204);
    expect((await api.get("/v1/me")).body.security).toMatchObject({ mfaEnabled: false, recoveryCodes: null });
    expect((await login(s.email)).json().accessToken).toBeTruthy();
  });

  it("finishes a Google / Microsoft sign-in with the code, keeping its workspace and return path", async () => {
    const { s, secret } = await enrolled();
    const [u] = await db.select().from(users).where(eq(users.email, s.email));
    const token = await createMfaChallenge({ userId: u.id, amr: "sso", workspaceId: s.workspaceId, redirect: "/integrations" });
    const r = await mfa(token, totpCode(secret, step(1)));
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ workspaceId: s.workspaceId, redirect: "/integrations" });
    const sessions = (await client(ctx.app, { token: r.json().accessToken }).get("/v1/me/sessions")).body.data;
    expect(sessions.find((x: any) => x.current).method).toBe("sso+otp");
    // Expired or tampered challenges are refused.
    expect((await mfa(token.slice(0, -2) + "xx", totpCode(secret, step(1)))).statusCode).toBe(401);
  });

  it("asks for the code when an existing two-step account accepts an invite", async () => {
    const owner = await signup(ctx.app);
    const { s, secret } = await enrolled();
    const inv = await client(ctx.app, owner).post("/v1/members", { name: "Two Step", email: s.email, role: "member" });
    expect(inv.status).toBe(201);
    const tokenFromInvite = inv.body.inviteLink.split("/invite/")[1];
    const r = (await ctx.app.inject({ method: "POST", url: "/v1/auth/accept-invite", remoteAddress: ip(), payload: { token: tokenFromInvite, password: "correct-horse-battery" } })).json();
    expect(r).toMatchObject({ mfaRequired: true, workspaceId: owner.workspaceId });
    expect(r.accessToken).toBeUndefined();
    const ok = (await mfa(r.mfaToken, totpCode(secret, step(1)))).json();
    expect(ok.workspaceId).toBe(owner.workspaceId);
  });
});
