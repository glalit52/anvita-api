/**
 * Fixtures for the Anvita console's end-to-end tests: two client workspaces with members,
 * Workers, integrations and security settings, built with this service's own code where it is
 * practical (workspace creation, subscriptions and credits, sessions, the hash-chained audit log)
 * and direct inserts otherwise. Run in CI against a disposable database after `db:migrate`:
 *
 *   E2E_FIXTURES_ALLOW=1 npm run e2e:fixtures -- --out fixtures.json
 *
 * Idempotent: every run deletes the fixture workspaces (by slug or name) and the fixture users
 * (by email), then creates them again. Prints the ids as JSON to stdout, or to --out.
 */
import { writeFileSync } from "node:fs";

if (process.env.E2E_FIXTURES_ALLOW !== "1") {
  console.error("Refusing to run: set E2E_FIXTURES_ALLOW=1 (this deletes and recreates the E2E fixture workspaces).");
  process.exit(1);
}
if (process.env.NODE_ENV === "production") {
  console.error("Refusing to run with NODE_ENV=production.");
  process.exit(1);
}

// Imported only after the guards: loading config connects to DATABASE_URL.
const { eq, inArray, or, sql } = await import("drizzle-orm");
const { closeDb, db } = await import("../src/db/client.js");
const S = await import("../src/db/schema.js");
const { encrypt, hashPassword, sha256 } = await import("../src/lib/crypto.js");
const { newId, randomString } = await import("../src/lib/ids.js");
const { audit } = await import("../src/services/audit.js");
const { issueTokens } = await import("../src/services/sessions.js");
const { activatePeriod } = await import("../src/services/subscriptions.js");
const { createWorkspace } = await import("../src/services/workspace.js");

type Role = "owner" | "admin" | "builder" | "member" | "viewer";
const PASSWORD = process.env.E2E_FIXTURES_PASSWORD ?? "e2e-correct-horse-battery";

const KESAR = { name: "E2E Kesar Foods", slug: "e2e-kesar-foods", industry: "FMCG", plan: "growth" as const /* the console's "team" */ };
const NILGIRI = { name: "E2E Nilgiri Pharma", slug: "e2e-nilgiri-pharma", industry: "Pharma", plan: "business" as const };
const PEOPLE = {
  kesar: [
    { key: "owner", name: "Kesar Owner", email: "owner@e2e-kesar.test", role: "owner" as Role },
    { key: "admin", name: "Kesar Admin", email: "admin@e2e-kesar.test", role: "admin" as Role },
    { key: "builder", name: "Rakesh Builder", email: "rakesh@e2e-kesar.test", role: "builder" as Role },
    { key: "viewer", name: "Kesar Viewer", email: "viewer@e2e-kesar.test", role: "viewer" as Role },
  ],
  nilgiri: [{ key: "owner", name: "Nilgiri Owner", email: "owner@e2e-nilgiri.test", role: "owner" as Role }],
};

function outPath() {
  const i = process.argv.indexOf("--out");
  if (i === -1) return null;
  const p = process.argv[i + 1];
  if (!p) throw new Error("--out needs a file path");
  return p;
}

/** Delete a fixture workspace and every row that points at it (some tables have no foreign key). */
async function wipe(name: string, slug: string) {
  const old = await db.select({ id: S.workspaces.id }).from(S.workspaces).where(or(eq(S.workspaces.slug, slug), eq(S.workspaces.name, name)));
  if (!old.length) return;
  const ids = old.map((w) => w.id);
  const tables = (await db.execute(sql`
    select c.table_name from information_schema.columns c
    join information_schema.tables t on t.table_name = c.table_name and t.table_schema = c.table_schema and t.table_type = 'BASE TABLE'
    where c.table_schema = 'public' and c.column_name = 'workspace_id'`)) as unknown as { table_name: string }[];
  for (const id of ids) {
    for (const t of tables) await db.execute(sql`delete from ${sql.identifier(t.table_name)} where workspace_id = ${id}`);
    await db.delete(S.platformAudit).where(eq(S.platformAudit.targetWorkspaceId, id));
    await db.delete(S.workspaces).where(eq(S.workspaces.id, id));
  }
}

/** A person who has verified their email and signed in (a live session, recent activity). */
async function person(p: { name: string; email: string }) {
  const id = newId("usr");
  const now = new Date();
  await db.insert(S.users).values({ id, email: p.email, name: p.name, passwordHash: await hashPassword(PASSWORD), emailVerifiedAt: now, lastActiveAt: now });
  await issueTokens(id, "e2e-fixtures", { ip: "127.0.0.1" });
  return id;
}

/** Workspace through the client's own path, then: fixed slug, industry, a paid plan, support access "ask". */
async function workspace(def: { name: string; slug: string; industry: string; plan: "growth" | "business" }, owner: { userId: string; name: string; email: string }) {
  const id = await db.transaction((tx) => createWorkspace(tx, { name: def.name, owner }));
  await db
    .update(S.workspaces)
    .set({ slug: def.slug, industry: def.industry, settings: sql`${S.workspaces.settings} || ${JSON.stringify({ "support.access": "ask" })}::jsonb` })
    .where(eq(S.workspaces.id, id));
  // Active subscription (paid manual invoice) and the plan's credits.
  await activatePeriod(id, { plan: def.plan, interval: "month", provider: "manual", invoiceStatus: "paid" });
  return id;
}

async function worker(workspaceId: string, owner: { userId: string; name: string }, name: string, status: "live" | "paused") {
  const id = newId("wrk");
  const now = new Date();
  const nodes = [
    { id: "n1", kind: "trigger", title: "Run manually", x: 0, y: 0 },
    { id: "n2", kind: "agent", title: name, x: 240, y: 0 },
  ];
  const edges = [{ id: "e1", source: "n1", target: "n2" }];
  const row = {
    id,
    workspaceId,
    name,
    description: `${name} (E2E fixture)`,
    instructions: `You are ${name}. This Worker exists for end-to-end tests.`,
    // Manual, not scheduled: a job runner pointed at the same database must not start runs on its own.
    interaction: "queue" as const,
    status,
    version: 1,
    ownerId: owner.userId,
    ownerName: owner.name,
    apps: ["hubspot"],
    trigger: "Manual",
    schedule: null,
    nodes,
    edges,
    webhookSecret: `whsec_${randomString(32)}`,
    createdAt: now,
    updatedAt: now,
  };
  await db.insert(S.workers).values(row);
  await db.insert(S.workerVersions).values({ id: newId("wv"), workerId: id, workspaceId, version: 1, snapshot: { name, instructions: row.instructions, nodes, edges, apps: row.apps }, note: "E2E fixture", publishedBy: owner.name });
  await audit({ workspaceId, actor: owner.name, actorId: owner.userId, action: "worker.published", target: `${name} v1` });
  if (status === "paused") await audit({ workspaceId, actor: owner.name, actorId: owner.userId, action: "worker.paused", target: name });
  return id;
}

async function main() {
  await wipe(KESAR.name, KESAR.slug);
  await wipe(NILGIRI.name, NILGIRI.slug);
  const emails = [...PEOPLE.kesar, ...PEOPLE.nilgiri].map((p) => p.email);
  await db.delete(S.users).where(inArray(sql`lower(${S.users.email})`, emails));

  // ─── E2E Kesar Foods ───
  const kp = PEOPLE.kesar;
  const userIds: Record<string, string> = {};
  for (const p of kp) userIds[p.key] = await person(p);
  const owner = { userId: userIds.owner, name: kp[0].name, email: kp[0].email };
  const kesarId = await workspace(KESAR, owner);
  const members: Record<string, { id: string; email: string }> = {};
  const [ownerM] = await db.select({ id: S.memberships.id }).from(S.memberships).where(eq(S.memberships.workspaceId, kesarId));
  members.owner = { id: ownerM.id, email: owner.email };
  for (const p of kp.slice(1)) {
    const id = newId("mem");
    await db.insert(S.memberships).values({ id, workspaceId: kesarId, userId: userIds[p.key], email: p.email, name: p.name, role: p.role, status: "active", invitedBy: owner.userId, lastActiveAt: new Date() });
    await audit({ workspaceId: kesarId, actor: owner.name, actorId: owner.userId, action: "member.invited", target: `${p.email} as ${p.role}` });
    await audit({ workspaceId: kesarId, actor: p.name, actorId: userIds[p.key], action: "member.joined", target: p.email });
    members[p.key] = { id, email: p.email };
  }

  const workerLiveId = await worker(kesarId, owner, "PO reconciler", "live");
  const workerPausedId = await worker(kesarId, owner, "GST filing assistant", "paused");
  const runId = newId("run");
  await db.insert(S.runs).values({ id: runId, workspaceId: kesarId, kind: "worker", workerId: workerLiveId, workerVersion: 1, trigger: "manual", status: "queued", createdBy: owner.userId, createdByName: owner.name, input: { note: "E2E fixture run" } });
  // A finished run with a step timeline, and an approval it is waiting on, for the console's run and approval views.
  const doneRunId = newId("run");
  const started = new Date(Date.now() - 60_000);
  await db.insert(S.runs).values({ id: doneRunId, workspaceId: kesarId, kind: "worker", workerId: workerLiveId, workerVersion: 1, trigger: "manual", status: "succeeded", createdBy: owner.userId, createdByName: owner.name, creditsUsed: 14, stepsCount: 2, input: { note: "E2E fixture run" }, startedAt: started, endedAt: new Date(started.getTime() + 9_000) });
  await db.insert(S.runSteps).values([
    { id: newId("stp"), runId: doneRunId, workspaceId: kesarId, seq: 1, kind: "llm", name: "model.turn", label: "Model turn 1", status: "done", model: "claude-sonnet-5-5", tokens: { input_tokens: 1800, output_tokens: 420 }, credits: 10, input: { fixture: true }, output: { fixture: true }, startedAt: started, endedAt: new Date(started.getTime() + 6_000) },
    { id: newId("stp"), runId: doneRunId, workspaceId: kesarId, seq: 2, kind: "tool", name: "hubspot.deals.list", label: "List open deals", appId: "hubspot", status: "done", credits: 4, input: { fixture: true }, output: { fixture: true }, startedAt: new Date(started.getTime() + 6_000), endedAt: new Date(started.getTime() + 9_000) },
  ]);
  await db.insert(S.approvals).values({ id: newId("apr"), workspaceId: kesarId, runId, title: "Raise PO-7781 for ₹2,40,000", action: "erp.purchase_orders.create", appId: "kesar-erp", requestedBy: { type: "worker", name: "PO reconciler" }, onBehalfOf: owner.name, reason: "E2E fixture approval", risk: "high", preview: { fixture: true }, expiresAt: new Date(Date.now() + 2 * 86_400_000) });

  const connectionId = newId("con");
  await db.insert(S.connections).values({ id: connectionId, workspaceId: kesarId, appId: "hubspot", scope: "workspace", connectedByName: owner.name, status: "healthy", mode: "live", account: "kesarfoods.hubspot.test", statusDetail: "Verified (E2E fixture)", credentialsEnc: encrypt(JSON.stringify({ kind: "api_key", fields: { token: "e2e-fixture-not-a-real-token" } })) });
  await audit({ workspaceId: kesarId, actor: owner.name, actorId: owner.userId, action: "connection.created", target: "hubspot" });
  const mcpServerId = newId("mcp");
  await db.insert(S.mcpServers).values({ id: mcpServerId, workspaceId: kesarId, name: "Kesar inventory", url: "https://mcp.e2e-kesar.test/mcp", auth: "bearer", tokenEnc: encrypt("e2e-fixture-token"), tools: 2, toolDefs: [{ name: "stock_level", description: "Stock on hand for a SKU", inputSchema: { type: "object", properties: { sku: { type: "string" } } } }, { name: "reorder", description: "Raise a reorder", inputSchema: { type: "object" } }], enabled: true, status: "healthy", lastCheckedAt: new Date() });
  const customApiId = newId("api");
  await db.insert(S.customApis).values({ id: customApiId, workspaceId: kesarId, name: "Kesar ERP", slug: "kesar-erp", baseUrl: "https://erp.e2e-kesar.test/api", authType: "bearer", secretEnc: encrypt("e2e-fixture-secret"), operations: [{ id: "listPurchaseOrders", method: "GET", path: "/purchase-orders", summary: "List purchase orders", params: [], sideEffect: "none", enabled: true }], enabled: true, createdBy: owner.userId });
  const channelId = newId("che");
  await db.insert(S.channelEndpoints).values({ id: channelId, workspaceId: kesarId, kind: "widget", name: "Website chat", workerId: workerLiveId, key: `wk_${randomString(20)}`, enabled: true, config: { allowedOrigins: ["https://e2e-kesar.test"], title: "Kesar Foods" }, createdBy: owner.userId });

  const apiKeySecret = `anv_live_${randomString(40)}`;
  const apiKeyId = newId("key");
  await db.insert(S.apiKeys).values({ id: apiKeyId, workspaceId: kesarId, name: "ERP sync", prefix: `${apiKeySecret.slice(0, 9)}••••${apiKeySecret.slice(-4)}`, keyHash: sha256(apiKeySecret), scope: "all", createdBy: owner.userId });
  await audit({ workspaceId: kesarId, actor: owner.name, actorId: owner.userId, action: "api_key.created", target: "ERP sync (all)" });
  const webhookId = newId("whk");
  await db.insert(S.webhooks).values({ id: webhookId, workspaceId: kesarId, url: "https://hooks.e2e-kesar.test/medha", events: ["run.completed", "run.failed"], secret: `whsec_${randomString(32)}`, active: true });
  const failedDeliveryId = newId("whd");
  await db.insert(S.webhookDeliveries).values({ id: failedDeliveryId, webhookId, workspaceId: kesarId, event: "run.failed", payload: { fixture: true }, status: "failed", attempts: 8, responseCode: 503, lastError: "HTTP 503" });
  // Knowledge: one base with a document and a source that fails to sync.
  const kbId = newId("kb");
  await db.insert(S.knowledgeBases).values({ id: kbId, workspaceId: kesarId, name: "Supplier contracts", usedBy: [workerLiveId] });
  const kbSourceId = newId("kbs");
  await db.insert(S.kbSources).values({ id: kbSourceId, kbId, workspaceId: kesarId, appId: "gdrive", label: "Contracts folder", status: "error", error: "Google Drive access was revoked" });
  await db.insert(S.kbDocuments).values({ id: newId("doc"), kbId, workspaceId: kesarId, sourceId: kbSourceId, title: "Master supply agreement", bytes: 48_000, chunks: 12 });
  // createWorkspace adds the default policies; this one is an approval policy the tests can toggle.
  const policyId = newId("pol");
  await db.insert(S.policies).values({ id: policyId, workspaceId: kesarId, name: "Purchase orders above ₹1,00,000", appliesTo: "erp.purchase_orders.create", condition: "amount > 100000", effect: "approve", approvers: "Admin", enabled: true, priority: 15 });
  await audit({ workspaceId: kesarId, actor: owner.name, actorId: owner.userId, action: "policy.created", target: "Purchase orders above ₹1,00,000" });
  // SAML configured and enforced (on its own domain, so the fixture members can still use passwords), plus a SCIM token.
  const scimToken = `scim_${randomString(40)}`;
  await db.insert(S.ssoConfigs).values({ workspaceId: kesarId, enabled: true, entryPoint: "https://idp.e2e-kesar.test/saml/sso", idpIssuer: "https://idp.e2e-kesar.test", idpCert: "-----BEGIN CERTIFICATE-----\nMIIBE2UtZml4dHVyZS1ub3QtYS1yZWFsLWNlcnQ=\n-----END CERTIFICATE-----", domains: ["sso.e2e-kesar.test"], enforced: true, allowJit: true, defaultRole: "member", scimTokenHash: sha256(scimToken), scimTokenHint: scimToken.slice(-4) });
  await audit({ workspaceId: kesarId, actor: owner.name, actorId: owner.userId, action: "sso.updated", target: "SAML on (enforced)" });
  // Bring-your-own Anthropic key.
  const modelKey = `sk-ant-e2e-${randomString(32)}`;
  await db.update(S.workspaces).set({ modelKeyEnc: encrypt(modelKey), modelKeyHint: modelKey.slice(-4), modelKeyAddedAt: new Date() }).where(eq(S.workspaces.id, kesarId));
  await audit({ workspaceId: kesarId, actor: owner.name, actorId: owner.userId, action: "models.key_added", target: `Anthropic key …${modelKey.slice(-4)}` });

  // ─── E2E Nilgiri Pharma ───
  const np = PEOPLE.nilgiri[0];
  const nOwner = { userId: await person(np), name: np.name, email: np.email };
  const nilgiriId = await workspace(NILGIRI, nOwner);
  const nilgiriWorker = await worker(nilgiriId, nOwner, "Batch release checker", "live");

  const out = {
    workspaces: {
      kesar: { id: kesarId, name: KESAR.name, ownerEmail: owner.email, members, workerLiveId, workerPausedId, runId, doneRunId, connectionId, mcpServerId, customApiId, channelId, apiKeyId, webhookId, failedDeliveryId, kbId, kbSourceId, policyId },
      nilgiri: { id: nilgiriId, name: NILGIRI.name, ownerEmail: nOwner.email, workerLiveId: nilgiriWorker },
    },
  };
  const json = JSON.stringify(out, null, 2);
  const file = outPath();
  if (file) {
    writeFileSync(file, `${json}\n`);
    console.error(`E2E fixtures written to ${file}`);
  } else process.stdout.write(`${json}\n`);
}

try {
  await main();
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  await closeDb();
}
