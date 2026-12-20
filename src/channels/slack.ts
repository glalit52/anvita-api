import { and, count, eq, inArray, sql } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { config } from "../config.js";
import { hmacSha256, safeEqual } from "../lib/crypto.js";
import { makeCaller } from "../connectors/http.js";
import { db } from "../db/client.js";
import { approvals, memberships, runs } from "../db/schema.js";
import { startAgentRun } from "../modules/chat.js";
import { connectionByExternalId, ensureThread } from "./common.js";
import { decideApproval, deciderFor } from "../services/approval-alerts.js";

/** Slack request signing: v0=hex(hmac_sha256(secret, "v0:<ts>:<raw body>")), rejecting replays older than 5 minutes. */
export function verifySlackSignature(rawBody: string, ts: string | undefined, sig: string | undefined, secret: string | undefined): boolean {
  if (!secret || !ts || !sig) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  return safeEqual(sig, `v0=${hmacSha256(secret, `v0:${ts}:${rawBody}`)}`);
}

export interface SlackEventEnvelope {
  team_id: string;
  event_id: string;
  event: { type: string; channel: string; channel_type?: string; user?: string; text?: string; ts: string; thread_ts?: string; bot_id?: string; subtype?: string };
}

/** Turn an @mention or DM into an Anvita run in the matching thread. */
export async function handleSlackEvent(env: SlackEventEnvelope, log: FastifyBaseLogger) {
  const ev = env.event;
  if (ev.bot_id || ev.subtype || !ev.user || !ev.text) return;
  if (ev.type !== "app_mention" && !(ev.type === "message" && ev.channel_type === "im")) return;
  const conn = await connectionByExternalId("slack", env.team_id);
  if (!conn) return log.warn({ team: env.team_id }, "slack event for unknown team");
  const text = ev.text.replace(/<@[A-Z0-9]+>/g, "").trim();
  if (!text) return;
  const { userId, name } = await slackMember(conn, ev.user, log);
  const root = ev.thread_ts ?? ev.ts;
  const thread = await ensureThread(conn.workspaceId, `slack:${ev.channel}:${root}`, { title: text, channel: "slack", channelLabel: ev.channel_type === "im" ? "Slack DM" : "Slack" });
  await startAgentRun({ userId, userName: name, email: null, workspaceId: conn.workspaceId, role: "member" }, thread.id, { text }, { trigger: "Slack" });
}

type SlackConn = NonNullable<Awaited<ReturnType<typeof connectionByExternalId>>>;

/** Map a Slack user to a workspace member by email when possible; otherwise run as a guest. */
async function slackMember(conn: SlackConn, slackUserId: string, log: FastifyBaseLogger) {
  const call = makeCaller("slack", conn.id, conn.credentials);
  let name = "Slack user";
  let userId: string | null = null;
  try {
    const u = await call<{ ok: boolean; user?: { real_name?: string; profile?: { email?: string; real_name?: string } } }>(`https://slack.com/api/users.info?user=${encodeURIComponent(slackUserId)}`);
    name = u.user?.real_name || u.user?.profile?.real_name || name;
    const email = u.user?.profile?.email?.toLowerCase();
    if (email) {
      const [m] = await db.select().from(memberships).where(and(eq(memberships.workspaceId, conn.workspaceId), sql`lower(${memberships.email}) = ${email}`, eq(memberships.status, "active")));
      if (m) {
        userId = m.userId;
        name = m.name;
      }
    }
  } catch (err) {
    log.warn({ err }, "slack users.info failed");
  }
  return { userId, name };
}

// ─── Slash command (/anvita) ──────────────────────────────────────────────────

export interface SlackCommand {
  command: string;
  text?: string;
  team_id: string;
  channel_id: string;
  user_id: string;
  response_url?: string;
}

const ephemeral = (text: string) => ({ response_type: "ephemeral", text });

const helpText = (cmd: string) =>
  [
    `*${cmd} <request>* — ask Anvita anything; I'll answer in a thread in this conversation.`,
    `*${cmd} status* — what's running and what's waiting for approval.`,
    `*${cmd} help* — this message.`,
    "You can also @mention me in a channel or send me a DM.",
  ].join("\n");

/**
 * Answer the slash command within Slack's 3 seconds: help and status reply at once; a request
 * is queued (`slack.command`) and answered in a thread. Returns the immediate reply, and the
 * job to queue if any.
 */
export async function slackCommandReply(c: SlackCommand): Promise<{ reply: { response_type: string; text: string }; queue?: SlackCommand }> {
  const conn = await connectionByExternalId("slack", c.team_id);
  if (!conn) return { reply: ephemeral("This Slack workspace isn't connected to Anvita. An admin can connect it from Settings → Integrations.") };
  const text = (c.text ?? "").trim();
  if (!text || /^help$/i.test(text)) return { reply: ephemeral(helpText(c.command || "/anvita")) };
  if (/^status$/i.test(text)) {
    const [[running], [pending]] = await Promise.all([
      db.select({ n: count() }).from(runs).where(and(eq(runs.workspaceId, conn.workspaceId), inArray(runs.status, ["queued", "running", "waiting", "waiting_auth"]))),
      db.select({ n: count() }).from(approvals).where(and(eq(approvals.workspaceId, conn.workspaceId), eq(approvals.status, "pending"))),
    ]);
    const lines = [`• ${running.n} run${running.n === 1 ? "" : "s"} in progress`, `• ${pending.n} approval${pending.n === 1 ? "" : "s"} waiting`];
    if (pending.n) lines.push(`<${config.WEB_URL}/approvals|Review approvals>`);
    return { reply: ephemeral(lines.join("\n")) };
  }
  return { reply: ephemeral("On it — I'll answer in a thread here."), queue: { ...c, text } };
}

/** Job: post the request into the conversation, then run Anvita in a thread under it. */
export async function handleSlackCommand(c: SlackCommand, log: FastifyBaseLogger) {
  const conn = await connectionByExternalId("slack", c.team_id);
  const text = (c.text ?? "").trim();
  if (!conn || !text) return;
  const call = makeCaller("slack", conn.id, conn.credentials);
  const root = await call<{ ok: boolean; error?: string; channel?: string; ts?: string }>("https://slack.com/api/chat.postMessage", { body: { channel: c.channel_id, text: `<@${c.user_id}> asked: ${text}`.slice(0, 3000), unfurl_links: false } }).catch((e: Error) => ({ ok: false, error: e.message }) as { ok: false; error: string; channel?: string; ts?: string });
  if (!root.ok || !root.ts) {
    const why = root.error === "not_in_channel" || root.error === "channel_not_found" ? "I'm not in this channel yet — invite me with /invite, or send me a DM." : `Slack wouldn't let me post here (${root.error ?? "unknown error"}).`;
    return respond(c.response_url, why);
  }
  const { userId, name } = await slackMember(conn, c.user_id, log);
  const channel = root.channel ?? c.channel_id;
  const thread = await ensureThread(conn.workspaceId, `slack:${channel}:${root.ts}`, { title: text, channel: "slack", channelLabel: channel.startsWith("D") ? "Slack DM" : "Slack" });
  await startAgentRun({ userId, userName: name, email: null, workspaceId: conn.workspaceId, role: "member" }, thread.id, { text }, { trigger: `Slack ${c.command || "/anvita"}` });
}

export async function postToSlack(conn: NonNullable<Awaited<ReturnType<typeof connectionByExternalId>>>, ref: string, text: string) {
  const [, channel, threadTs] = ref.split(":");
  const call = makeCaller("slack", conn.id, conn.credentials);
  const r = await call<{ ok: boolean; error?: string }>("https://slack.com/api/chat.postMessage", { body: { channel, thread_ts: threadTs, text: text.slice(0, 39_000), unfurl_links: false } });
  if (!r.ok) throw new Error(`Slack: ${r.error}`);
}

export interface SlackInteraction {
  type: string;
  team?: { id: string };
  user?: { id: string; name?: string };
  actions?: { action_id: string; value?: string }[];
  response_url?: string;
}

async function respond(url: string | undefined, text: string) {
  if (!url || !/^https:\/\/hooks\.slack\.com\//.test(url)) return;
  await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ response_type: "ephemeral", replace_original: false, text }), signal: AbortSignal.timeout(5000) }).catch(() => {});
}

/** Approve / Reject pressed on an approval card: map the Slack user to a member by email and decide. */
export async function handleSlackInteraction(p: SlackInteraction) {
  if (p.type !== "block_actions" || !p.team?.id || !p.user?.id) return;
  const action = p.actions?.find((a) => a.action_id === "approval.approve" || a.action_id === "approval.reject");
  if (!action?.value) return;
  const conn = await connectionByExternalId("slack", p.team.id);
  if (!conn) return respond(p.response_url, "This Slack workspace isn't connected to Anvita any more.");
  const call = makeCaller("slack", conn.id, conn.credentials);
  const u = await call<{ ok: boolean; user?: { profile?: { email?: string } } }>(`https://slack.com/api/users.info?user=${encodeURIComponent(p.user.id)}`).catch(() => null);
  const email = u?.user?.profile?.email;
  const who = email ? await deciderFor(conn.workspaceId, { email }) : null;
  if (!who) return respond(p.response_url, "I couldn't match your Slack account to an Anvita member (the email addresses must match).");
  try {
    const row = await decideApproval(conn.workspaceId, action.value, who, action.action_id === "approval.approve" ? "approved" : "rejected", { via: "slack" });
    await respond(p.response_url, `${row.status === "approved" ? "✅ Approved" : "❌ Rejected"}: ${row.title}`);
  } catch (e) {
    await respond(p.response_url, (e as Error).message);
  }
}
