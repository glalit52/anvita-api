import { and, eq, gt, isNull } from "drizzle-orm";
import { db, withoutTenant } from "../db/client.js";
import { featureFlagOverrides, featureFlags, killSwitches, workspaces } from "../db/schema.js";
import { AppError } from "../lib/errors.js";

/**
 * Console-managed controls, enforced here in the client API: kill switches (pause Workers,
 * disable a connector, show a maintenance banner) and feature flags. Both are read from tables
 * this service owns, so they hold even when the console or its API is down. Reads are cached for
 * a few seconds per instance; the console's writes go through the ops API, which clears the cache.
 */

export type KillSwitch = typeof killSwitches.$inferSelect;
const TTL_MS = 5_000;

let switchCache: { at: number; rows: KillSwitch[] } | null = null;
let flagCache: { at: number; defaults: Map<string, boolean>; overrides: Map<string, Map<string, boolean>> } | null = null;

export function forgetControls() {
  switchCache = null;
  flagCache = null;
}

/** Switches that are on right now (not lifted, not expired). */
export async function activeKillSwitches(now = new Date()): Promise<KillSwitch[]> {
  if (switchCache && Date.now() - switchCache.at < TTL_MS) return switchCache.rows.filter((k) => k.expiresAt > now);
  const rows = await withoutTenant(() => db.select().from(killSwitches).where(and(isNull(killSwitches.liftedAt), gt(killSwitches.expiresAt, now))));
  switchCache = { at: Date.now(), rows };
  return rows;
}

/** Worker runs for this workspace are held (they stay queued and resume when the switch is lifted). */
export async function workersPaused(workspaceId: string): Promise<KillSwitch | null> {
  return (await activeKillSwitches()).find((k) => k.kind === "pause_workers" && (k.target === null || k.target === workspaceId)) ?? null;
}

/** Throws when Anvita has disabled this connector platform-wide. */
export async function assertConnectorEnabled(appId: string) {
  const k = (await activeKillSwitches()).find((s) => s.kind === "disable_connector" && s.target === appId);
  if (k) throw new AppError(503, "connector_disabled", k.message ?? `This app is temporarily turned off by Anvita (${k.reason}). Try again later.`);
}

/** Tools that reach a client's connected apps: connectors, MCP servers and custom APIs. */
export const isIntegrationTool = (t: { needsConnection: boolean; appId: string }) => t.needsConnection || t.appId === "mcp" || t.appId === "custom_api";

/**
 * The workspace's own integration kill switch (Integrations → Security), stored in workspace
 * settings under keys only POST /connections/pause-all and /resume-all may change.
 */
export const INTEGRATION_PAUSE_KEYS = ["integrations.killSwitch", "integrations.killSwitchReason", "integrations.killSwitchBy"] as const;

export async function integrationsPaused(workspaceId: string): Promise<{ since: string; reason: string; by: string } | null> {
  const [w] = await withoutTenant(() => db.select({ settings: workspaces.settings }).from(workspaces).where(eq(workspaces.id, workspaceId)));
  const s = (w?.settings ?? {}) as Record<string, unknown>;
  return s["integrations.killSwitch"] ? { since: String(s["integrations.killSwitch"]), reason: String(s["integrations.killSwitchReason"] ?? ""), by: String(s["integrations.killSwitchBy"] ?? "") } : null;
}

/** Throws when Anvita turned this app off, or the workspace paused all its integrations. */
export async function assertIntegrationAllowed(workspaceId: string, tool: { needsConnection: boolean; appId: string }) {
  if (!isIntegrationTool(tool)) return;
  await assertConnectorEnabled(tool.appId);
  const p = await integrationsPaused(workspaceId);
  if (p) throw new AppError(423, "integrations_paused", `Your admins paused every connected app${p.reason ? ` (${p.reason})` : ""}. An admin can resume them in Integrations → Security.`);
}

export async function maintenanceBanners() {
  return (await activeKillSwitches()).filter((k) => k.kind === "maintenance_banner");
}

async function loadFlags() {
  if (flagCache && Date.now() - flagCache.at < TTL_MS) return flagCache;
  const [defs, ovs] = await withoutTenant(() => Promise.all([db.select().from(featureFlags), db.select().from(featureFlagOverrides)]));
  const overrides = new Map<string, Map<string, boolean>>();
  for (const o of ovs) {
    if (!overrides.has(o.workspaceId)) overrides.set(o.workspaceId, new Map());
    overrides.get(o.workspaceId)!.set(o.key, o.value);
  }
  flagCache = { at: Date.now(), defaults: new Map(defs.map((d) => [d.key, d.defaultOn])), overrides };
  return flagCache;
}

/** Every flag's effective value for a workspace (override, else the default). */
export async function flagsFor(workspaceId: string): Promise<Record<string, boolean>> {
  const f = await loadFlags();
  const out: Record<string, boolean> = {};
  for (const [k, v] of f.defaults) out[k] = f.overrides.get(workspaceId)?.get(k) ?? v;
  return out;
}

/** Unknown flags are on: a flag gates a feature only once it has been defined. */
export async function flagOn(workspaceId: string, key: string): Promise<boolean> {
  const f = await loadFlags();
  if (!f.defaults.has(key)) return true;
  return f.overrides.get(workspaceId)?.get(key) ?? f.defaults.get(key)!;
}

export async function assertFlag(workspaceId: string, key: string, what: string) {
  if (!(await flagOn(workspaceId, key))) throw new AppError(403, "feature_disabled", `${what} isn't available for this workspace. Contact support@anvita.ai.`);
}

