import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { connections } from "../db/schema.js";
import { encrypt } from "../lib/crypto.js";
import { OAuthGrantExpiredError, OAuthNotConfiguredError, refreshAccessToken } from "./oauth.js";
import { connectorFor, host, zendeskSub } from "./providers.js";
import { ApiDisabledError, ConnectorError, type Caller, type Credentials } from "./types.js";

/** Normalise user-entered values used inside URLs ({shop}, {site}, {subdomain}…). */
function urlValue(key: string, v: string): string {
  if (key === "subdomain") return zendeskSub(v);
  // Full base URLs (Zoho API domain, Salesforce instance, Tally gateway) are used as-is.
  if (["apiDomain", "instanceUrl", "url"].includes(key)) {
    if (!/^https?:\/\//.test(v)) throw new ConnectorError(`Invalid ${key}`);
    return v.replace(/\/+$/, "");
  }
  if (key === "ad_account_id") return v.replace(/^act_/, "");
  if (["shop", "site", "domain"].includes(key)) return host(v);
  return encodeURIComponent(v);
}

export function credentialGetter(c: Credentials) {
  return (key: string) => c.fields?.[key] ?? c.extra?.[key];
}

/**
 * Authenticated HTTP for one connection: fills `{placeholders}` from the connection, refreshes
 * expiring OAuth tokens (and persists them), retries 429/5xx with backoff, and turns provider
 * errors into readable messages.
 */
export function makeCaller(appId: string, connectionId: string | null, creds: Credentials): Caller {
  const conn = connectorFor(appId);
  if (!conn) throw new ConnectorError(`No live connector for ${appId}`);
  const get = credentialGetter(creds);

  const ensureFresh = async () => {
    if (creds.kind !== "oauth" || !creds.refreshToken || !creds.expiresAt || creds.expiresAt > Date.now() + 60_000) return;
    let next: Partial<Credentials>;
    try {
      next = await refreshAccessToken(appId, creds);
    } catch (err) {
      // Flag the connection so Integrations stops showing it as healthy: "expired" asks the user
      // to reconnect; "error" is a server-side setup problem that a successful renewal clears.
      if (connectionId && (err instanceof OAuthGrantExpiredError || err instanceof OAuthNotConfiguredError)) {
        await db.update(connections).set({ status: err instanceof OAuthGrantExpiredError ? "expired" : "error" }).where(eq(connections.id, connectionId));
      }
      if (err instanceof OAuthNotConfiguredError) {
        console.error(JSON.stringify({ level: "error", msg: "oauth client missing in this process; cannot renew connector token", appId, missing: err.missing, role: process.env.ROLE ?? "all" }));
      }
      throw err;
    }
    Object.assign(creds, next);
    if (connectionId) await db.update(connections).set({ credentialsEnc: encrypt(JSON.stringify(creds)), status: "healthy" }).where(eq(connections.id, connectionId));
  };

  return async function call<T>(urlTemplate: string, init: Parameters<Caller>[1] = {}): Promise<T> {
    await ensureFresh();
    const url = urlTemplate.replace(/\{(\w+)\}/g, (_, k: string) => {
      const v = get(k);
      if (!v) throw new ConnectorError(`The ${appId} connection is missing “${k}”. Reconnect it in Integrations.`);
      return urlValue(k, v);
    });
    const headers: Record<string, string> = { Accept: "application/json", ...conn.headers(creds), ...(conn.dynamicHeaders ? await conn.dynamicHeaders(creds) : {}), ...(init.headers ?? {}) };
    let body: string | undefined;
    if (init.form) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(init.form).toString();
    } else if (init.raw !== undefined) {
      body = init.raw;
    } else if (init.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(init.body);
    }
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(url, { method: init.method ?? (body ? "POST" : "GET"), headers, body, signal: AbortSignal.timeout(20_000) });
      if ((res.status === 429 || res.status >= 500) && attempt < 2) {
        const wait = Number(res.headers.get("retry-after")) * 1000 || 500 * 2 ** attempt;
        await new Promise((r) => setTimeout(r, Math.min(wait, 5000)));
        continue;
      }
      const text = await res.text();
      let data: unknown = text;
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        // non-JSON body
      }
      if (!res.ok) {
        if ((res.status === 401 || res.status === 403) && connectionId) await db.update(connections).set({ status: res.status === 401 ? "expired" : "error" }).where(eq(connections.id, connectionId));
        const d = data as { error?: { message?: string } | string; message?: string; errors?: unknown; error_description?: string };
        const msg = (typeof d?.error === "object" ? d.error?.message : undefined) ?? d?.error_description ?? d?.message ?? (typeof d?.error === "string" ? d.error : undefined) ?? (typeof data === "string" ? data.slice(0, 200) : JSON.stringify(d?.errors ?? data).slice(0, 200));
        if (res.status === 403) {
          const disabled = googleApiDisabled(data, msg);
          if (disabled) throw disabled;
        }
        const graph = microsoftGraphHint(url, data, msg);
        if (graph) throw new ConnectorError(graph, res.status);
        throw new ConnectorError(`${appId} API error ${res.status}: ${msg}`, res.status);
      }
      return data as T;
    }
  };
}

/** Plain explanations for Microsoft Graph answers that mean "wrong kind of account", not "broken". */
export function microsoftGraphHint(url: string, data: unknown, msg: string): string | null {
  if (!url.startsWith("https://graph.microsoft.com/")) return null;
  const code = (data as { error?: { code?: string } })?.error?.code ?? "";
  if (code === "MailboxNotEnabledForRESTAPI" || /MailboxNotEnabledForRESTAPI|mailbox is either inactive, soft-deleted, or is hosted on-premise/i.test(msg)) {
    return "This Microsoft account has no Exchange Online mailbox, so Outlook can't be reached. Connect an account with a Microsoft 365 mailbox, or an outlook.com account.";
  }
  if (/\/(me\/joinedTeams|teams\/)/.test(url) && /MSA|personal Microsoft account|not supported .*consumer/i.test(msg)) {
    return "Microsoft Teams needs a work or school account. Personal Microsoft accounts can't use Teams through Medha; connect your work account instead.";
  }
  return null;
}

const GOOGLE_API_NAMES: Record<string, string> = {
  "gmail.googleapis.com": "Gmail API",
  "drive.googleapis.com": "Google Drive API",
  "calendar-json.googleapis.com": "Google Calendar API",
  "sheets.googleapis.com": "Google Sheets API",
  "docs.googleapis.com": "Google Docs API",
  "people.googleapis.com": "People API",
  "bigquery.googleapis.com": "BigQuery API",
  "analyticsdata.googleapis.com": "Google Analytics Data API",
  "analyticsadmin.googleapis.com": "Google Analytics Admin API",
  "googleads.googleapis.com": "Google Ads API",
};

/** Recognise Google's "API not enabled for this project" answer (current and legacy formats). */
export function googleApiDisabled(data: unknown, msg: string): ApiDisabledError | null {
  const err = (data as { error?: { details?: { reason?: string; metadata?: Record<string, string>; links?: { url?: string }[] }[]; errors?: { reason?: string }[] } })?.error;
  const info = err?.details?.find((d) => d.reason === "SERVICE_DISABLED");
  const legacy = err?.errors?.some((e) => e.reason === "accessNotConfigured");
  const text = /has not been used in project (\d+) before or it is disabled/i.exec(msg);
  if (!info && !legacy && !text) return null;
  const service = info?.metadata?.service ?? /apis\/api\/([a-z0-9.-]+)/i.exec(msg)?.[1] ?? "";
  const project = info?.metadata?.consumer?.replace(/^projects\//, "") ?? text?.[1] ?? null;
  const activationUrl =
    info?.metadata?.activationUrl ??
    /https:\/\/console\.(?:developers|cloud)\.google\.com\/\S+/.exec(msg)?.[0]?.replace(/[.,)]+$/, "") ??
    `https://console.cloud.google.com/apis/library/${service}${project ? `?project=${project}` : ""}`;
  const name = GOOGLE_API_NAMES[service] ?? (service ? `${service} API` : "required Google API");
  return new ApiDisabledError(
    `The ${name} is turned off in Google Cloud project ${project ?? "(unknown)"}, which Medha's Google connectors use. An admin of that project needs to enable it at ${activationUrl} — then choose “Test again”; there's no need to reconnect.`,
    activationUrl,
    service,
    project,
  );
}
