import { createRemoteJWKSet, jwtVerify, SignJWT } from "jose";
import { config } from "../config.js";
import { badRequest } from "../lib/errors.js";
import { randomString } from "../lib/ids.js";

/**
 * Sign-in with Google / Microsoft (OpenID Connect authorization-code flow).
 *
 * Sign-in has its own OAuth client, separate from the connectors' one: `GOOGLE_LOGIN_CLIENT_ID` /
 * `GOOGLE_LOGIN_CLIENT_SECRET` (and `MICROSOFT_LOGIN_…`). It only asks for `openid email profile`,
 * so it can be published to everyone without Google's restricted-scope review, while the
 * connectors' client (`GOOGLE_CLIENT_ID`…, Gmail/Drive scopes) is verified or kept in testing on
 * its own schedule. When no sign-in client is set, the connectors' client is used, as before.
 * Register `<PUBLIC_URL>/v1/auth/sso/<provider>/callback` as the sign-in client's redirect URI.
 */

export type SsoProvider = "google" | "microsoft";

/** Microsoft's tenant for personal accounts (outlook.com, hotmail.com, live.com). */
export const MSA_TENANT = "9188040d-6c67-4c5b-b112-36a304b66dad";
/** The tenant of whichever Microsoft client sign-in uses: a single-tenant app only works on its own tenant. */
const tenant = () => (ssoCredentials("microsoft").source === "login" ? process.env.MICROSOFT_LOGIN_TENANT : process.env.MICROSOFT_TENANT) || "common";
/** A tenant ID pinned in the setting (rather than common / organizations / consumers) limits sign-in to it. */
const pinnedTenant = () => (/^[0-9a-f-]{36}$/i.test(tenant()) ? tenant().toLowerCase() : null);
const PROVIDERS = {
  google: { env: "GOOGLE", authorize: () => "https://accounts.google.com/o/oauth2/v2/auth", token: () => "https://oauth2.googleapis.com/token", jwks: "https://www.googleapis.com/oauth2/v3/certs", issuer: (iss: string) => iss === "https://accounts.google.com" || iss === "accounts.google.com" },
  microsoft: {
    env: "MICROSOFT",
    authorize: () => `https://login.microsoftonline.com/${tenant()}/oauth2/v2.0/authorize`,
    token: () => `https://login.microsoftonline.com/${tenant()}/oauth2/v2.0/token`,
    jwks: "https://login.microsoftonline.com/common/discovery/v2.0/keys",
    // Multi-tenant tokens carry the user's tenant in the issuer.
    issuer: (iss: string) => /^https:\/\/login\.microsoftonline\.com\/[0-9a-f-]{36}\/v2\.0$/.test(iss),
  },
} as const;

const jwks = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
const secret = new TextEncoder().encode(config.JWT_SECRET);
/** The dedicated sign-in client when both its keys are set, otherwise the connectors' client. */
export function ssoCredentials(p: SsoProvider): { id?: string; secret?: string; source: "login" | "shared" } {
  const env = PROVIDERS[p].env;
  const id = process.env[`${env}_LOGIN_CLIENT_ID`];
  const secret = process.env[`${env}_LOGIN_CLIENT_SECRET`];
  if (id && secret) return { id, secret, source: "login" };
  return { id: process.env[`${env}_CLIENT_ID`], secret: process.env[`${env}_CLIENT_SECRET`], source: "shared" };
}
const creds = ssoCredentials;

export const ssoProviders = () => ({ google: !!(creds("google").id && creds("google").secret), microsoft: !!(creds("microsoft").id && creds("microsoft").secret) });
export const ssoRedirectUri = (p: SsoProvider) => `${config.PUBLIC_URL}/v1/auth/sso/${p}/callback`;

export async function ssoStartUrl(p: SsoProvider, redirect: string) {
  const c = creds(p);
  if (!c.id || !c.secret) throw badRequest(`${p === "google" ? "Google" : "Microsoft"} sign-in isn't configured on this server`);
  const nonce = randomString(24);
  const state = await new SignJWT({ typ: "sso_state", p, nonce, redirect }).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("10m").sign(secret);
  const params = new URLSearchParams({ client_id: c.id, redirect_uri: ssoRedirectUri(p), response_type: "code", scope: "openid email profile", state, nonce, prompt: "select_account" });
  return `${PROVIDERS[p].authorize()}?${params}`;
}

export interface SsoIdentity {
  email: string;
  name: string;
  provider: SsoProvider;
  redirect: string;
  /**
   * Whether the provider vouches that this person owns `email`. Google: `email_verified`.
   * Microsoft: personal accounts, or a work account whose email domain the tenant has proven
   * it owns (`xms_edov`). Any tenant admin can type any address into a user's email field, so an
   * unvouched Microsoft email must never open an existing account (the "nOAuth" takeover).
   */
  emailTrusted: boolean;
  /** Microsoft's stable ID for the person, `<tenant id>:<object id>`; null for Google. */
  subject: string | null;
}

const truthy = (v: unknown) => v === true || v === 1 || v === "1" || v === "true";

export async function ssoFinish(p: SsoProvider, code: string, state: string): Promise<SsoIdentity> {
  let st: { p: string; nonce: string; redirect: string };
  try {
    st = (await jwtVerify(state, secret, { algorithms: ["HS256"] })).payload as unknown as typeof st;
    if ((st as unknown as { typ: string }).typ !== "sso_state" || st.p !== p) throw new Error();
  } catch {
    throw badRequest("Sign-in link expired — please try again");
  }
  const c = creds(p);
  const res = await fetch(PROVIDERS[p].token(), { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: ssoRedirectUri(p), client_id: c.id!, client_secret: c.secret! }).toString(), signal: AbortSignal.timeout(15_000) });
  const t = (await res.json().catch(() => ({}))) as { id_token?: string; error_description?: string; error?: string };
  if (!res.ok || !t.id_token) throw badRequest(`Sign-in failed: ${t.error_description ?? t.error ?? res.status}`);
  if (!jwks.has(p)) jwks.set(p, createRemoteJWKSet(new URL(PROVIDERS[p].jwks)));
  const { payload } = await jwtVerify(t.id_token, jwks.get(p)!, { audience: c.id });
  if (!PROVIDERS[p].issuer(String(payload.iss))) throw badRequest("Unexpected token issuer");
  if (payload.nonce !== st.nonce) throw badRequest("Sign-in response didn't match this request");
  const name = (email: string) => String(payload.name ?? email.split("@")[0]);
  if (p === "google") {
    const email = String(payload.email ?? "").toLowerCase();
    if (!email.includes("@")) throw badRequest("Your account didn't share an email address");
    if (payload.email_verified !== true) throw badRequest("Your Google email address isn't verified");
    return { email, name: name(email), provider: p, redirect: st.redirect, emailTrusted: true, subject: null };
  }
  // Microsoft: the issuer must be the tenant the token names, and a pinned tenant must match.
  const tid = String(payload.tid ?? "").toLowerCase();
  const oid = String(payload.oid ?? "").toLowerCase();
  if (!tid || !oid || String(payload.iss).toLowerCase() !== `https://login.microsoftonline.com/${tid}/v2.0`) throw badRequest("Unexpected token issuer");
  const pinned = pinnedTenant();
  if (pinned && tid !== pinned) throw badRequest("This Microsoft account belongs to an organization that can't sign in here");
  const personal = tid === MSA_TENANT;
  const email = String(payload.email ?? (personal ? payload.preferred_username : "") ?? "").toLowerCase();
  if (!email.includes("@")) throw badRequest("Your Microsoft account didn't share an email address. Ask your Microsoft admin to set your email, or sign in with your password.");
  return { email, name: name(email), provider: p, redirect: st.redirect, emailTrusted: personal || truthy(payload.xms_edov), subject: `${tid}:${oid}` };
}
