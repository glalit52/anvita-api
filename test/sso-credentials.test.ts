import { afterEach, describe, expect, it } from "vitest";
import { ssoCredentials, ssoProviders, ssoStartUrl } from "../src/services/sso.js";

const KEYS = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_LOGIN_CLIENT_ID", "GOOGLE_LOGIN_CLIENT_SECRET", "MICROSOFT_CLIENT_ID", "MICROSOFT_CLIENT_SECRET", "MICROSOFT_LOGIN_CLIENT_ID", "MICROSOFT_LOGIN_CLIENT_SECRET", "MICROSOFT_TENANT", "MICROSOFT_LOGIN_TENANT"];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const set = (env: Record<string, string>) => {
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, env);
};
afterEach(() => {
  for (const k of KEYS) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
});

describe("sign-in OAuth client", () => {
  it("uses the dedicated sign-in client when both its keys are set", async () => {
    set({ GOOGLE_CLIENT_ID: "connectors", GOOGLE_CLIENT_SECRET: "cs", GOOGLE_LOGIN_CLIENT_ID: "login", GOOGLE_LOGIN_CLIENT_SECRET: "ls" });
    expect(ssoCredentials("google")).toEqual({ id: "login", secret: "ls", source: "login" });
    const url = new URL(await ssoStartUrl("google", "/home"));
    expect(url.searchParams.get("client_id")).toBe("login");
    expect(url.searchParams.get("scope")).toBe("openid email profile");
  });

  it("falls back to the connectors' client when no sign-in client is set, or only half of one", () => {
    set({ GOOGLE_CLIENT_ID: "connectors", GOOGLE_CLIENT_SECRET: "cs", GOOGLE_LOGIN_CLIENT_ID: "login" });
    expect(ssoCredentials("google")).toEqual({ id: "connectors", secret: "cs", source: "shared" });
  });

  it("offers sign-in with only a sign-in client, and none without any client", () => {
    set({ MICROSOFT_LOGIN_CLIENT_ID: "m", MICROSOFT_LOGIN_CLIENT_SECRET: "ms" });
    expect(ssoProviders()).toEqual({ google: false, microsoft: true });
    set({});
    expect(ssoProviders()).toEqual({ google: false, microsoft: false });
  });

  it("uses the sign-in tenant for Microsoft when set", async () => {
    set({ MICROSOFT_LOGIN_CLIENT_ID: "m", MICROSOFT_LOGIN_CLIENT_SECRET: "ms", MICROSOFT_TENANT: "contoso.onmicrosoft.com", MICROSOFT_LOGIN_TENANT: "organizations" });
    expect(new URL(await ssoStartUrl("microsoft", "/home")).pathname).toBe("/organizations/oauth2/v2.0/authorize");
  });
});
