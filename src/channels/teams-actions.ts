import { decideApproval, deciderFor, type Decision } from "../services/approval-alerts.js";
import type { Endpoint } from "./endpoints.js";
import { sendTeams, teamsMemberEmail, teamsRef, type TeamsActivity } from "./teams.js";

/** Data an Anvita Adaptive Card submits (see `teamsApprovalCard`). */
export function approvalAction(a: TeamsActivity): { approvalId: string; decision: Decision } | null {
  const v = a.value as { anvita?: unknown; approvalId?: unknown; decision?: unknown } | undefined;
  if (a.type !== "message" || !v || v.anvita !== "approval" || typeof v.approvalId !== "string") return null;
  if (v.decision !== "approved" && v.decision !== "rejected") return null;
  return { approvalId: v.approvalId, decision: v.decision };
}

/**
 * Approve / Reject pressed on an approval card in Teams. The activity is already verified as
 * coming from Bot Framework; the presser is matched to a workspace member by the email Teams
 * reports for them, and the decision goes through the same checks as the web app.
 */
export async function handleTeamsApprovalAction(e: Endpoint, a: TeamsActivity, action: { approvalId: string; decision: Decision }) {
  const ref = teamsRef(e, a);
  const reply = (text: string) => sendTeams(ref, text).catch(() => false);
  const email = await teamsMemberEmail(ref, a.from.id).catch(() => null);
  const who = email ? await deciderFor(e.workspaceId, { email }) : null;
  if (!who) {
    await reply("I couldn't match your Teams account to an Anvita member (the email addresses must match).");
    return { ignored: "unknown_member" };
  }
  try {
    const row = await decideApproval(e.workspaceId, action.approvalId, who, action.decision, { via: "teams" });
    await reply(`${row.status === "approved" ? "✅ Approved" : "❌ Rejected"}: ${row.title}`);
    return { decided: row.status };
  } catch (err) {
    await reply((err as Error).message);
    return { error: (err as Error).message };
  }
}
