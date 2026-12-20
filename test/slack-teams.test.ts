import { eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher, type Dispatcher } from "undici";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deliverRun } from "../src/channels/deliver.js";
import { ensureThread } from "../src/channels/common.js";
import { db } from "../src/db/client.js";
import { approvals, messages, runs, threads } from "../src/db/schema.js";
import { hmacSha256 } from "../src/lib/crypto.js";
import { newId } from "../src/lib/ids.js";
import { client, setup, signup, type Ctx, type Session } from "./helpers.js";

let ctx: Ctx;
let mock: MockAgent;
let original: Dispatcher;
const json = { headers: { "content-type": "application/json" } };

beforeAll(async () => {
  ctx = await setup();
  original = getGlobalDispatcher();
});
afterAll(async () => {
  setGlobalDispatcher(original);
  await ctx.app.close();
});
beforeEach(() => {
  mock = new MockAgent();
  mock.disableNetConnect();
  setGlobalDispatcher(mock);
});

function signedForm(url: string, params: Record<string, string>, secret = "test-slack-secret") {
  const raw = new URLSearchParams(params).toString();
  const ts = String(Math.floor(Date.now() / 1000));
  return ctx.app.inject({ method: "POST", url, payload: raw, headers: { "content-type": "application/x-www-form-urlencoded", "x-slack-request-timestamp": ts, "x-slack-signature": `v0=${hmacSha256(secret, `v0:${ts}:${raw}`)}` } });
}

async function connectSlack(s: Session, team: string) {
  mock.get("https://slack.com").intercept({ path: "/api/auth.test", method: "POST" }).reply(200, { ok: true, team: "Kesar", team_id: team, user_id: "UBOT" }, json);
  expect((await client(ctx.app, s).post("/v1/connections", { appId: "slack", credentials: { botToken: "xoxb-1" } })).status).toBe(201);
}

/** A run in a channel thread that has paused on an approval, as the agent leaves it. */
async function pausedRun(s: Session, ref: string, channel: "slack" | "teams") {
  const thread = await ensureThread(s.workspaceId, ref, { title: "Send the report", channel, channelLabel: channel });
  const [a] = await db
    .insert(approvals)
    .values({ id: newId("apr"), workspaceId: s.workspaceId, threadId: thread.id, title: "Send the weekly report to ravi@client.in", action: "gmail.send", appId: "gmail", requestedBy: { type: "agent", name: "Anvita" }, onBehalfOf: "Test Owner", reason: "External email needs owner approval", risk: "medium", preview: { kind: "email", to: "ravi@client.in", subject: "Weekly ROAS" }, payload: {}, approverRole: "owner", expiresAt: new Date(Date.now() + 3600_000) })
    .returning();
  const [msg] = await db.insert(messages).values({ id: newId("msg"), workspaceId: s.workspaceId, threadId: thread.id, role: "assistant", author: "Anvita", blocks: [{ type: "text", text: "Drafted it — **sending needs approval**." }, { type: "approval", approvalId: a.id }] }).returning();
  const [run] = await db.insert(runs).values({ id: newId("run"), workspaceId: s.workspaceId, kind: "agent", threadId: thread.id, assistantMessageId: msg.id, status: "waiting_approval", input: { text: "send the report" } }).returning();
  return { thread, approval: a, run };
}
const statusOf = async (id: string) => (await db.select().from(approvals).where(eq(approvals.id, id)))[0];

describe("Slack slash command", () => {
  it("answers help and status at once and refuses unsigned or unknown-team calls", async () => {
    const s = await signup(ctx.app);
    await connectSlack(s, "TCMD1");
    const base = { command: "/anvita", team_id: "TCMD1", channel_id: "C1", user_id: "U1" };
    expect((await signedForm("/v1/hooks/slack/commands", { ...base, text: "help" }, "wrong")).statusCode).toBe(401);
    const help = (await signedForm("/v1/hooks/slack/commands", { ...base, text: "" })).json();
    expect(help.response_type).toBe("ephemeral");
    expect(help.text).toContain("/anvita status");

    await pausedRun(s, "slack:C1:1.0", "slack");
    const status = (await signedForm("/v1/hooks/slack/commands", { ...base, text: "status" })).json();
    expect(status.text).toContain("1 approval waiting");
    expect(status.text).toContain("/approvals|Review approvals>");

    const stranger = (await signedForm("/v1/hooks/slack/commands", { ...base, team_id: "TNOPE", text: "hi" })).json();
    expect(stranger.text).toContain("isn't connected");
  });

  it("posts the request in the channel and answers in a thread under it", async () => {
    const s = await signup(ctx.app);
    await connectSlack(s, "TCMD2");
    const slack = mock.get("https://slack.com");
    slack.intercept({ path: /^\/api\/users\.info/, method: "GET" }).reply(200, { ok: true, user: { real_name: "Priya", profile: { email: s.email } } }, json).persist();
    const posted: any[] = [];
    slack.intercept({ path: "/api/chat.postMessage", method: "POST" }).reply((o) => (posted.push(JSON.parse(String(o.body))), { statusCode: 200, data: { ok: true, channel: "C2", ts: `5.${posted.length}` }, responseOptions: json })).persist();

    const ack = (await signedForm("/v1/hooks/slack/commands", { command: "/anvita", team_id: "TCMD2", channel_id: "C2", user_id: "U9", text: "summarise yesterday's sales", response_url: "https://hooks.slack.com/commands/x" })).json();
    expect(ack).toEqual({ response_type: "ephemeral", text: "On it — I'll answer in a thread here." });
    await ctx.runner.drain();

    expect(posted[0]).toMatchObject({ channel: "C2", text: "<@U9> asked: summarise yesterday's sales" });
    expect(posted[0].thread_ts).toBeUndefined();
    const [t] = await db.select().from(threads).where(eq(threads.externalRef, "slack:C2:5.1"));
    expect(t).toMatchObject({ workspaceId: s.workspaceId, channel: "slack", title: "summarise yesterday's sales" });
    // The answer goes into the thread under the request.
    expect(posted.slice(1).every((p) => p.channel === "C2" && p.thread_ts === "5.1")).toBe(true);
    expect(posted.length).toBeGreaterThan(1);
    const [r] = await db.select().from(runs).where(eq(runs.threadId, t.id));
    expect(r.trigger).toBe("Slack /anvita");
  });

  it("tells the user to invite the bot when it isn't in the channel", async () => {
    const s = await signup(ctx.app);
    await connectSlack(s, "TCMD3");
    mock.get("https://slack.com").intercept({ path: "/api/chat.postMessage", method: "POST" }).reply(200, { ok: false, error: "not_in_channel" }, json);
    let said: any;
    mock.get("https://hooks.slack.com").intercept({ path: "/commands/y", method: "POST" }).reply((o) => ((said = JSON.parse(String(o.body))), { statusCode: 200, data: "ok" }));
    await signedForm("/v1/hooks/slack/commands", { command: "/anvita", team_id: "TCMD3", channel_id: "C3", user_id: "U9", text: "hello", response_url: "https://hooks.slack.com/commands/y" });
    await ctx.runner.drain();
    expect(said.text).toContain("/invite");
    // Nothing was started: no thread, no run.
    expect(await db.select().from(threads).where(eq(threads.workspaceId, s.workspaceId))).toHaveLength(0);
    expect(await db.select().from(runs).where(eq(runs.workspaceId, s.workspaceId))).toHaveLength(0);
  });
});

describe("approval cards in the conversation", () => {
  it("Slack: posts the card in the run's thread and updates it once decided", async () => {
    const s = await signup(ctx.app);
    await connectSlack(s, "TCARD");
    const slack = mock.get("https://slack.com");
    const posted: any[] = [];
    slack.intercept({ path: "/api/chat.postMessage", method: "POST" }).reply((o) => (posted.push(JSON.parse(String(o.body))), { statusCode: 200, data: { ok: true, channel: "C9", ts: `7.${posted.length}` }, responseOptions: json })).persist();
    const { approval, run } = await pausedRun(s, "slack:C9:1.1", "slack");
    await deliverRun(run.id);

    expect(posted).toHaveLength(2);
    expect(posted[0]).toMatchObject({ channel: "C9", thread_ts: "1.1" });
    expect(posted[0].text).toContain("*sending needs approval*");
    expect(posted[0].text).not.toContain("Waiting for approval");
    expect(posted[1]).toMatchObject({ channel: "C9", thread_ts: "1.1" });
    expect(posted[1].blocks.find((b: any) => b.type === "actions").elements.map((e: any) => e.action_id)).toEqual(["approval.approve", "approval.reject", "approval.open"]);
    expect((await statusOf(approval.id)).alerts).toEqual([{ kind: "slack", channel: "C9", ts: "7.2" }]);

    await deliverRun(run.id); // already delivered: nothing new is posted
    expect(posted).toHaveLength(2);

    const updates: any[] = [];
    slack.intercept({ path: "/api/chat.update", method: "POST" }).reply((o) => (updates.push(JSON.parse(String(o.body))), { statusCode: 200, data: { ok: true }, responseOptions: json })).persist();
    expect((await client(ctx.app, s).post(`/v1/approvals/${approval.id}/decision`, { decision: "rejected" })).status).toBe(200);
    await ctx.runner.drain();
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ channel: "C9", ts: "7.2" });
    expect(JSON.stringify(updates[0].blocks)).toContain("Rejected by Test Owner");
  });

  it("Slack: falls back to a link when the card can't be posted", async () => {
    const s = await signup(ctx.app);
    await connectSlack(s, "TFALL");
    const posted: any[] = [];
    mock.get("https://slack.com").intercept({ path: "/api/chat.postMessage", method: "POST" }).reply((o) => {
      const b = JSON.parse(String(o.body));
      posted.push(b);
      return { statusCode: 200, data: b.blocks ? { ok: false, error: "invalid_blocks" } : { ok: true, ts: "1" }, responseOptions: json };
    }).persist();
    const { approval, run } = await pausedRun(s, "slack:C8:2.2", "slack");
    await deliverRun(run.id);
    expect(posted.at(-1).text).toContain("Waiting for approval");
    expect((await statusOf(approval.id)).alerts).toEqual([]);
  });

  it("Teams: posts an Adaptive Card, decides from Approve, replies and updates the card", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "k2", use: "sig", alg: "RS256" };
    mock.get("https://login.botframework.com").intercept({ path: "/v1/.well-known/keys", method: "GET" }).reply(200, { keys: [jwk] }, json).persist();
    mock.get("https://login.microsoftonline.com").intercept({ path: "/botframework.com/oauth2/v2.0/token", method: "POST" }).reply(200, { access_token: "bot-token", expires_in: 3600 }, json).persist();
    const s = await signup(ctx.app);
    const api = client(ctx.app, s);
    const ep = (await api.post("/v1/channel-endpoints", { kind: "teams", name: "Teams bot", config: { botAppId: "app-777" }, secrets: { botPassword: "pw" } })).body;
    const serviceUrl = "https://smba.trafficmanager.net/in/";
    const conv = "a:convcards";
    const ref = `teams:${Buffer.from(JSON.stringify({ e: ep.id, s: serviceUrl, c: conv })).toString("base64url")}`;

    const smba = mock.get("https://smba.trafficmanager.net");
    const sent: any[] = [];
    const path = `/in/v3/conversations/${encodeURIComponent(conv)}`;
    smba.intercept({ path: `${path}/activities`, method: "POST" }).reply((o) => (sent.push(JSON.parse(String(o.body))), { statusCode: 201, data: { id: `act${sent.length}` }, responseOptions: json })).persist();

    const { approval, run } = await pausedRun(s, ref, "teams");
    await deliverRun(run.id);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({ type: "message", textFormat: "markdown" });
    const card = sent[1].attachments[0];
    expect(card.contentType).toBe("application/vnd.microsoft.card.adaptive");
    expect(card.content.actions.map((a: any) => a.title)).toEqual(["Approve", "Reject", "Review / edit"]);
    expect(card.content.actions[0].data).toEqual({ anvita: "approval", approvalId: approval.id, decision: "approved" });
    expect(card.content.body[2].facts).toContainEqual({ title: "To", value: "ravi@client.in" });
    expect((await statusOf(approval.id)).alerts).toEqual([{ kind: "teams", ref, activityId: "act2" }]);

    const token = () => new SignJWT({ serviceurl: serviceUrl }).setProtectedHeader({ alg: "RS256", kid: "k2" }).setIssuer("https://api.botframework.com").setAudience("app-777").setIssuedAt().setExpirationTime("5m").sign(privateKey);
    const press = async (fromId: string) =>
      ctx.app.inject({ method: "POST", url: `/v1/hooks/teams/${ep.key}`, payload: { type: "message", id: "p1", serviceUrl, from: { id: fromId, name: "Someone" }, conversation: { id: conv, conversationType: "channel" }, value: { anvita: "approval", approvalId: approval.id, decision: "approved" } }, headers: { authorization: `Bearer ${await token()}` } });

    // A Teams user whose email isn't a workspace member can't decide.
    smba.intercept({ path: `${path}/members/${encodeURIComponent("29:stranger")}`, method: "GET" }).reply(200, { id: "29:stranger", email: "someone@else.in" }, json);
    expect((await press("29:stranger")).statusCode).toBe(200);
    expect((await statusOf(approval.id)).status).toBe("pending");
    expect(sent.at(-1).text).toContain("couldn't match your Teams account");

    smba.intercept({ path: `${path}/members/${encodeURIComponent("29:owner")}`, method: "GET" }).reply(200, { id: "29:owner", userPrincipalName: s.email.toUpperCase() }, json);
    expect((await press("29:owner")).statusCode).toBe(200);
    expect(await statusOf(approval.id)).toMatchObject({ status: "approved", decidedBy: "Test Owner" });
    expect(sent.at(-1).text).toContain("✅ Approved: Send the weekly report");
    // No thread or run was started for the button press.
    expect((await api.get("/v1/threads")).body.data.filter((t: any) => t.channel === "teams")).toHaveLength(1);

    const puts: any[] = [];
    smba.intercept({ path: `${path}/activities/act2`, method: "PUT" }).reply((o) => (puts.push(JSON.parse(String(o.body))), { statusCode: 200, data: { id: "act2" }, responseOptions: json }));
    await ctx.runner.drain();
    expect(puts).toHaveLength(1);
    expect(puts[0].id).toBe("act2");
    expect(JSON.stringify(puts[0].attachments[0].content)).toContain("Approved by Test Owner");
    expect(puts[0].attachments[0].content.actions.map((a: any) => a.title)).toEqual(["Open in Anvita"]);

    const audit = (await api.get("/v1/audit")).body.data;
    expect(audit.find((e: any) => e.action === "approval.approved")).toMatchObject({ channel: "Teams" });
  });
});
